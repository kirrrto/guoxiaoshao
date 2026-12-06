'use strict';
/**
 * Second-level collection scheduler (pure: clock, fetch and persistence are
 * injected; no timers inside). The resident collector drives it with `tick()`.
 *
 * Targets are request groups: one store × the SKUs followed there, deduped
 * across users. For every group the scheduler guarantees:
 *  - at most one request in flight (no stacking while the previous one runs);
 *  - a target period of `intervalMs` between request starts;
 *  - exponential backoff after failures, reset on the first success;
 *  - a global concurrency cap;
 *  - a global circuit breaker that opens on bursts of failures or on 429/503,
 *    honours Retry-After, then half-opens with one probe before closing;
 *  - burst mode: when a batch reports a status change, that group is checked
 *    every `burstIntervalMs` until `burstQuietMs` pass without another change.
 * Per-group health counters record real request/success intervals so the UI
 * can show measured coverage instead of a countdown.
 */
const DEFAULTS = Object.freeze({
  intervalMs: 1000,
  // When true, intervalMs is an absolute per-group target period with a stable
  // phase slot; missed slots are skipped, never caught up in a burst.
  fixedCadence: false,
  burstIntervalMs: 0, // 0 disables burst mode
  burstQuietMs: 20000,
  availableIntervalMs: 0, // explicit opt-in, independently of status-change bursts
  maxConcurrency: 2,
  timeoutMs: 8000,
  backoff: { baseMs: 2000, factor: 2, maxMs: 60000 },
  breaker: { failureThreshold: 5, windowMs: 30000, cooldownMs: 60000, maxCooldownMs: 10 * 60 * 1000 },
});
const { isCtoPartNumber } = require('../rules/product-target');

const groupKeyOf = (storeNumber, partNumbers) => `${storeNumber}|${[...partNumbers].sort().join(',')}`;
const phaseOfKey = (key, intervalMs) => {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return intervalMs > 0 ? (hash >>> 0) % intervalMs : 0;
};
const ADMISSION_REASONS = new Set(['capacity_wait', 'minute_budget', 'daily_budget', 'auto_budget_reserved', 'upstream_paused']);
const DAILY_REASONS = new Set(['daily_budget', 'auto_budget_reserved']);
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Merge follows into store-level request groups; identical targets are collapsed. */
function buildGroups(follows, maxPartsPerRequest = 20) {
  const byStore = new Map();
  for (const follow of follows) {
    for (const storeNumber of follow.storeNumbers) {
      const set = byStore.get(storeNumber) || new Set();
      set.add(follow.partNumber);
      byStore.set(storeNumber, set);
    }
  }
  return [...byStore.entries()].flatMap(([storeNumber, parts]) => {
    const partNumbers = [...parts].filter(part => !isCtoPartNumber(part)).sort();
    const size = Math.max(1, Math.min(50, Math.floor(maxPartsPerRequest) || 20));
    const batches = [...parts].filter(isCtoPartNumber).sort().map(part => ({ key: groupKeyOf(storeNumber, [part]), storeNumber, partNumbers: [part] }));
    for (let i = 0; i < partNumbers.length; i += size) {
      const batch = partNumbers.slice(i, i + size);
      batches.push({ key: groupKeyOf(storeNumber, batch), storeNumber, partNumbers: batch });
    }
    return batches;
  }).sort((a, b) => a.key.localeCompare(b.key));
}

function emptyHealth() {
  return {
    requests: 0, successes: 0, failures: 0, consecutiveFailures: 0,
    lastRequestAt: null, lastSuccessAt: null, lastFailureAt: null, lastError: null,
    persistenceFailed: false, persistenceFailures: 0, lastPersistedAt: null, lastPersistedSuccessAt: null,
    requestInterval: { count: 0, sumMs: 0, maxMs: 0 },
    successInterval: { count: 0, sumMs: 0, maxMs: 0 },
    latency: { count: 0, sumMs: 0, maxMs: 0 },
  };
}

function addSample(stat, value) {
  stat.count += 1;
  stat.sumMs += value;
  if (value > stat.maxMs) stat.maxMs = value;
}

function createScheduler(options) {
  const opts = { ...DEFAULTS, ...(options || {}) };
  opts.backoff = { ...DEFAULTS.backoff, ...(options && options.backoff) };
  opts.breaker = { ...DEFAULTS.breaker, ...(options && options.breaker) };
  const { clock, fetchPickup, onBatch, log } = opts;
  if (typeof clock !== 'function' || typeof fetchPickup !== 'function' || typeof onBatch !== 'function') {
    throw new TypeError('scheduler requires clock, fetchPickup and onBatch');
  }

  const groups = new Map(); // key → { group, nextDueAt, inFlight, failures, health }
  const pending = new Set(); // includes removed/replaced target groups until their work settles
  const activeStores = new Set();
  const storeLastRequestAt = new Map();
  const breaker = { state: 'closed', openedAt: null, until: null, failures: [], trips: 0, probeInFlight: false, reason: null };
  let paused = false;
  let admissionUntil = 0;
  let admissionReason = null;

  function nextInterval(nowMs) {
    const align = opts.alignIntervalMs || 0;
    return align > 0 ? Math.floor(nowMs / align) * align + Math.ceil(opts.intervalMs / align) * align : nowMs + opts.intervalMs;
  }

  /** Absolute slot at or after afterMs for this group's stable phase. */
  function slotAfter(key, afterMs) {
    const interval = Math.max(1, opts.intervalMs);
    const phase = phaseOfKey(key, interval);
    const n = Math.ceil((afterMs - phase) / interval);
    return phase + Math.max(0, n) * interval;
  }

  /**
   * Fixed cadence: advance one period from the planned slot, skipping any
   * slots already missed while the process was down or the request was slow.
   */
  function nextFixedDue(key, plannedAt, nowMs) {
    const interval = Math.max(1, opts.intervalMs);
    let next = plannedAt + interval;
    // A completion exactly on a later phase has already consumed this turn.
    // Keep the next normal slot strictly in the future, never catch up twice.
    if (next <= nowMs) next = slotAfter(key, nowMs + 1);
    return next;
  }

  function fastInterval(entry, nowMs) {
    const intervals = [];
    if (opts.burstIntervalMs > 0 && entry.burstUntil > nowMs) intervals.push(opts.burstIntervalMs);
    if (opts.availableIntervalMs > 0 && entry.available) intervals.push(opts.availableIntervalMs);
    return intervals.length ? Math.min(...intervals) : 0;
  }

  function plannedDueAt(entry, requestedAt, nowMs) {
    const key = entry.group.key;
    const normalDue = opts.fixedCadence
      ? (Number.isFinite(entry.plannedAt) ? nextFixedDue(key, entry.plannedAt, nowMs) : slotAfter(key, Math.max(requestedAt + 1, nowMs)))
      : nextInterval(requestedAt);
    const fast = fastInterval(entry, nowMs);
    return fast ? Math.min(normalDue, requestedAt + fast) : normalDue;
  }

  function storeDueAt(entry, nowMs) {
    let previous = storeLastRequestAt.get(entry.group.storeNumber);
    if (previous !== undefined && nowMs !== undefined && previous > nowMs + MAX_FUTURE_SKEW_MS) {
      previous = nowMs;
      storeLastRequestAt.set(entry.group.storeNumber, nowMs);
    }
    const fast = [opts.burstIntervalMs, opts.availableIntervalMs].filter(value => value > 0);
    const spacing = fast.length ? Math.min(opts.intervalMs, ...fast) : 0;
    return previous === undefined ? 0 : previous + spacing;
  }

  function dueAt(entry, nowMs) {
    const earliest = Math.max(Math.min(entry.nextDueAt, confirmationDueAt(entry, nowMs)), entry.guardUntil || 0, admissionUntil, storeDueAt(entry, nowMs));
    if (!entry.available || !opts.availableIntervalMs || !Number.isFinite(entry.availableRequestAt)) return earliest;
    // A fixed phase or another SKU's shorter store spacing cannot shorten
    // this group's interval. A change burst may, if still active at dispatch.
    const requested = entry.availableRequestAt;
    const normalOrAvailable = Math.min(opts.intervalMs, opts.availableIntervalMs);
    if (opts.burstIntervalMs > 0) {
      const burstDue = Math.max(earliest, requested + Math.min(normalOrAvailable, opts.burstIntervalMs));
      if (entry.burstUntil > Math.max(nowMs, burstDue)) return burstDue;
    }
    return Math.max(earliest, requested + normalOrAvailable);
  }

  // One slot per request group. A sample for that group covers every SKU in
  // it; rereading the same durable event cannot grant another priority slot.
  function confirmationDueAt(entry, nowMs) {
    const c = entry.confirmation;
    return c && opts.confirmationMaxAgeMs > 0 && !entry.failures
      && nowMs < Math.min(c.expiresAt, c.detectedAt + opts.confirmationMaxAgeMs) ? c.dueAt : Infinity;
  }

  function scheduleConfirmation(storeNumber, partNumber, detectedAt, dueAtMs, expiresAt) {
    const nowMs = clock().getTime();
    if (!(opts.confirmationMaxAgeMs > 0 && Number.isFinite(detectedAt) && detectedAt <= nowMs
      && Number.isFinite(dueAtMs) && dueAtMs > detectedAt && Number.isFinite(expiresAt)
      && Math.max(nowMs, dueAtMs) < Math.min(expiresAt, detectedAt + opts.confirmationMaxAgeMs))) return;
    for (const entry of groups.values()) {
      if (entry.group.storeNumber !== storeNumber || !entry.group.partNumbers.includes(partNumber)) continue;
      if (entry.failures || entry.health.lastRequestAt > detectedAt || entry.confirmationAttemptedAt > detectedAt) return;
      if (confirmationDueAt(entry, nowMs) > dueAtMs) entry.confirmation = { detectedAt, dueAt: dueAtMs, expiresAt };
      return;
    }
  }

  function configure({ intervalMs, maxConcurrency, timeoutMs, burstIntervalMs, burstQuietMs, availableIntervalMs, fixedCadence, confirmationMaxAgeMs } = {}) {
    const cadenceChanged = (intervalMs !== undefined && intervalMs !== opts.intervalMs)
      || (availableIntervalMs !== undefined && availableIntervalMs !== opts.availableIntervalMs)
      || (burstIntervalMs !== undefined && burstIntervalMs !== opts.burstIntervalMs)
      || (fixedCadence !== undefined && Boolean(fixedCadence) !== Boolean(opts.fixedCadence));
    if (fixedCadence !== undefined) opts.fixedCadence = Boolean(fixedCadence);
    if (confirmationMaxAgeMs !== undefined) opts.confirmationMaxAgeMs = confirmationMaxAgeMs;
    if (availableIntervalMs !== undefined) {
      if (!Number.isSafeInteger(availableIntervalMs) || availableIntervalMs < 0 || availableIntervalMs > 60000 || (availableIntervalMs > 0 && availableIntervalMs < 1000)) throw new TypeError('invalid available interval');
      opts.availableIntervalMs = availableIntervalMs;
    }
    if (burstIntervalMs !== undefined) {
      if (!Number.isFinite(burstIntervalMs) || burstIntervalMs < 0 || burstIntervalMs > 60000) throw new TypeError('invalid burst interval');
      opts.burstIntervalMs = burstIntervalMs;
    }
    if (burstQuietMs !== undefined) {
      if (!Number.isFinite(burstQuietMs) || burstQuietMs < 0 || burstQuietMs > 600000) throw new TypeError('invalid burst quiet period');
      opts.burstQuietMs = burstQuietMs;
    }
    if (intervalMs !== undefined) {
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) throw new TypeError('invalid collector interval');
      opts.intervalMs = intervalMs;
    }
    // Periodic target refreshes reapply the same settings. Replanning then can
    // skip an overdue fixed slot just before tick() has a chance to dispatch it.
    if (cadenceChanged) {
      for (const e of groups.values()) if (!e.failures && e.health.lastRequestAt !== null) e.nextDueAt = plannedDueAt(e, e.health.lastRequestAt, clock().getTime());
    }
    if (maxConcurrency !== undefined) {
      if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 10) throw new TypeError('invalid collector concurrency');
      opts.maxConcurrency = maxConcurrency;
    }
    if (timeoutMs !== undefined) {
      if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new TypeError('invalid upstream timeout');
      opts.timeoutMs = timeoutMs;
    }
  }

  function setTargets(nextGroups) {
    const keep = new Set();
    const activeTargetStores = new Set();
    for (const group of nextGroups) {
      keep.add(group.key);
      activeTargetStores.add(group.storeNumber);
      if (!groups.has(group.key)) {
        const trackedAt = clock().getTime();
        const nextDueAt = opts.fixedCadence ? slotAfter(group.key, trackedAt) : 0;
        groups.set(group.key, { group, trackedAt, nextDueAt, plannedAt: null, scheduleDelayMs: 0, inFlight: false, failures: 0, burstUntil: 0, available: false, availableObservedAt: null, availableRequestAt: null, health: emptyHealth() });
      }
    }
    for (const key of [...groups.keys()]) if (!keep.has(key)) groups.delete(key);
    for (const store of [...storeLastRequestAt.keys()]) {
      if (!activeTargetStores.has(store) && !activeStores.has(store)) storeLastRequestAt.delete(store);
    }
  }

  function breakerAllows(nowMs) {
    if (breaker.state === 'closed') return true;
    if (breaker.state === 'open') {
      if (nowMs < breaker.until) return false;
      breaker.state = 'half_open';
      breaker.probeInFlight = false;
    }
    return !breaker.probeInFlight;
  }

  function trip(nowMs, reason, retryAfterMs) {
    breaker.trips += 1;
    const boundedRetry = retryAfterMs ? Math.min(opts.breaker.maxCooldownMs, retryAfterMs) : null;
    const cooldown = boundedRetry || Math.min(opts.breaker.maxCooldownMs, opts.breaker.cooldownMs * 2 ** Math.min(breaker.trips - 1, 6));
    breaker.state = 'open';
    breaker.openedAt = nowMs;
    breaker.until = Math.max(breaker.until || 0, nowMs + cooldown);
    breaker.reason = reason;
    breaker.failures = [];
    breaker.probeInFlight = false;
    if (log) log.warn(`[scheduler] breaker open for ${cooldown}ms: ${reason}`);
  }

  function noteFailure(nowMs, record) {
    const status = record.httpStatus;
    const retryAfterSec = record.retryAfter ? Number(record.retryAfter) : NaN;
    const retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000
      : record.retryAfter && Number.isFinite(Date.parse(record.retryAfter)) ? Math.max(0, Date.parse(record.retryAfter) - nowMs) : null;
    if (status === 429 || status === 503 || status === 541) {
      trip(nowMs, `http_${status}`, retryAfterMs);
      return;
    }
    if (breaker.state === 'half_open') {
      trip(nowMs, 'probe_failed', null);
      return;
    }
    breaker.failures = breaker.failures.filter(ts => nowMs - ts <= opts.breaker.windowMs);
    breaker.failures.push(nowMs);
    if (breaker.failures.length >= opts.breaker.failureThreshold) trip(nowMs, 'failure_burst', null);
  }

  function noteSuccess(wasProbe, generation) {
    // Only a probe dispatched after cooldown may close this breaker generation.
    if (breaker.state === 'half_open' && wasProbe && generation === breaker.trips) {
      breaker.state = 'closed';
      breaker.until = null;
      breaker.reason = null;
      breaker.trips = 0;
    }
    if (breaker.state === 'closed') breaker.failures = [];
    if (wasProbe && generation === breaker.trips) breaker.probeInFlight = false;
  }

  function backoffMs(failures) {
    return Math.min(opts.backoff.maxMs, opts.backoff.baseMs * opts.backoff.factor ** Math.max(0, failures - 1));
  }

  async function dispatch(entry, nowMs) {
    const { group, health } = entry;
    entry.inFlight = true;
    const confirmationDue = confirmationDueAt(entry, nowMs);
    const extraCheck = confirmationDue <= nowMs && entry.nextDueAt > nowMs;
    const normalDueAt = entry.nextDueAt;
    if (entry.confirmation && nowMs > entry.confirmation.detectedAt) {
      entry.confirmationAttemptedAt = nowMs;
      entry.confirmation = null;
    }
    // Until the transport reports its start, the tick is our best estimate.
    entry.plannedAt = Math.min(Number.isFinite(entry.nextDueAt) ? entry.nextDueAt : nowMs, confirmationDue);
    entry.scheduleDelayMs = Math.max(0, nowMs - entry.plannedAt);
    const wasProbe = breaker.state === 'half_open';
    const generation = breaker.trips;
    if (wasProbe) breaker.probeInFlight = true;
    let result;
    try {
      // A scheduled confirmation, availability recheck or recovery probe needs
      // independent evidence even when a recent city sample is still cached.
      const requireFresh = wasProbe || confirmationDue <= nowMs || fastInterval(entry, nowMs) > 0;
      result = await fetchPickup({ storeNumber: group.storeNumber, partNumbers: group.partNumbers, timeoutMs: opts.timeoutMs, requireFresh });
    } catch (error) {
      result = { record: { httpStatus: null, error: { message: error.message }, elapsedMs: 0 }, observations: [] };
    }
    const finishedMs = clock().getTime();
    const { record, observations } = result;
    if (record.budgetDenied) {
      const retryAt = record.retryAt || finishedMs + 60000;
      const reason = record.error && record.error.message || null;
      // Cancellation happens before HTTP starts. Keep the unserved slot and
      // its queue priority; the guard alone prevents an immediate retry.
      if (reason !== 'request_cancelled' && !extraCheck) entry.nextDueAt = retryAt;
      entry.guardUntil = retryAt;
      entry.guardReason = reason;
      // The automatic lane is shared by every store. Once it is exhausted,
      // polling other groups only repeats the same database admission check.
      if (ADMISSION_REASONS.has(entry.guardReason) && entry.guardUntil >= admissionUntil) {
        admissionUntil = entry.guardUntil;
        admissionReason = entry.guardReason;
      }
      entry.inFlight = false;
      if (wasProbe && generation === breaker.trips) breaker.probeInFlight = false;
      return;
    }
    entry.guardUntil = 0;
    entry.guardReason = null;
    // A request outcome invalidates the earlier scheduling evidence. Only a
    // complete known batch explicitly confirmed as persisted may restore it.
    entry.available = false;
    entry.availableObservedAt = null;
    entry.availableRequestAt = null;
    // Admission can delay HTTP after tick(). Keep a conservative checkpoint
    // while persistence is pending or the transport has no usable start time.
    const previousStoreAt = storeLastRequestAt.get(group.storeNumber);
    const trustedStoreAt = previousStoreAt !== undefined && previousStoreAt <= finishedMs + MAX_FUTURE_SKEW_MS ? previousStoreAt : -Infinity;
    storeLastRequestAt.set(group.storeNumber, Math.max(trustedStoreAt, finishedMs));
    // The transport stamps its own HTTP call after budget/lease admission.
    const startedMs = typeof record.startedAt === 'string' ? Date.parse(record.startedAt) : NaN;
    const hasStart = startedMs >= nowMs && startedMs <= finishedMs && new Date(startedMs).toISOString() === record.startedAt;
    const requestAt = hasStart ? startedMs : nowMs;
    entry.scheduleDelayMs = Math.max(0, requestAt - entry.plannedAt);
    if (health.lastRequestAt !== null && requestAt >= health.lastRequestAt) addSample(health.requestInterval, requestAt - health.lastRequestAt);
    health.lastRequestAt = requestAt;
    health.requests += 1;
    addSample(health.latency, Number.isFinite(record.elapsedMs) ? record.elapsedMs : finishedMs - nowMs);
    const succeeded = observations.length > 0 && observations.every(o => o.status !== 'unknown');
    // A cached city result can be delivered seconds after capture. A group
    // pruned by current watch eligibility also covers only part of the plan.
    const sampledMs = record.sampledAt ? Date.parse(record.sampledAt) : finishedMs;
    const completeGroup = !Array.isArray(record.partNumbers) || group.partNumbers.every(part => record.partNumbers.includes(part));
    if (succeeded) {
      if (completeGroup && (health.lastSuccessAt === null || sampledMs > health.lastSuccessAt)) {
        if (health.lastSuccessAt !== null) addSample(health.successInterval, sampledMs - health.lastSuccessAt);
        health.lastSuccessAt = sampledMs;
        health.successes += 1;
      }
      health.consecutiveFailures = 0;
      entry.failures = 0;
      entry.nextDueAt = opts.fixedCadence
        ? nextFixedDue(group.key, entry.plannedAt || nowMs, finishedMs)
        : nextInterval(nowMs);
      if (!record.shared) noteSuccess(wasProbe, generation);
      else if (wasProbe && generation === breaker.trips) breaker.probeInFlight = false;
    } else {
      health.failures += 1;
      health.consecutiveFailures += 1;
      health.lastFailureAt = finishedMs;
      health.lastError = record.error ? record.error.message : (observations[0] && observations[0].reason ? observations[0].reason.code : `http_${record.httpStatus}`);
      entry.failures += 1;
      entry.nextDueAt = finishedMs + backoffMs(entry.failures);
      noteFailure(finishedMs, record);
    }
    try {
      const outcome = await onBatch({ group, record, observations, succeeded, finishedAt: new Date(finishedMs).toISOString() });
      health.persistenceFailed = false;
      // A superseded/duplicate sample can return normally without any write.
      // Only applied observations advance durable-observation freshness.
      if (!outcome || outcome.persisted !== false) {
        health.lastPersistedAt = clock().getTime();
        if (succeeded && completeGroup) {
          health.lastPersistedSuccessAt = Math.max(health.lastPersistedSuccessAt ?? -Infinity, sampledMs);
        }
      }
      if (succeeded && completeGroup && outcome && outcome.persisted === true && observations.some(observation => observation.status === 'available')) {
        entry.available = true;
        entry.availableObservedAt = sampledMs;
        entry.availableRequestAt = hasStart ? requestAt : finishedMs;
        if (opts.availableIntervalMs > 0 && hasStart) storeLastRequestAt.set(group.storeNumber, requestAt);
      }
      // A status change keeps this store on the fast cadence until it stays quiet.
      if (outcome && outcome.changed && opts.burstIntervalMs > 0) entry.burstUntil = finishedMs + opts.burstQuietMs;
      // Burst mode only ever brings the next check forward, never later than the normal cadence.
      const fast = fastInterval(entry, finishedMs);
      if (succeeded && fast > 0) entry.nextDueAt = Math.min(entry.nextDueAt, Math.max(requestAt + fast, finishedMs));
    } catch (error) {
      health.persistenceFailed = true;
      health.persistenceFailures += 1;
      health.lastError = 'observation_persistence_failed';
      entry.failures += 1;
      entry.nextDueAt = clock().getTime() + backoffMs(entry.failures);
      if (log) log.error('[scheduler] onBatch failed', error && error.message);
    } finally {
      if (extraCheck && entry.failures) entry.nextDueAt = Math.max(normalDueAt, entry.nextDueAt);
      entry.inFlight = false;
    }
  }

  /** Check a store's groups now and keep them fast for a while (e.g. a restock seen by a manual query). */
  function hurry(storeNumber, changedAt = clock().getTime()) {
    if (!(opts.burstIntervalMs > 0)) return 0;
    const nowMs = clock().getTime();
    const burstUntil = changedAt + opts.burstQuietMs;
    // Durable events can be read repeatedly while confirmation is pending.
    // Their original change time, not each read, starts the quiet window.
    if (!Number.isFinite(burstUntil) || burstUntil <= nowMs) return 0;
    let count = 0;
    for (const entry of groups.values()) {
      if (entry.group.storeNumber !== storeNumber) continue;
      entry.burstUntil = Math.max(entry.burstUntil || 0, burstUntil);
      // Never closer than the burst interval to this store's previous request.
      const earliest = entry.health.lastRequestAt === null ? nowMs : entry.health.lastRequestAt + opts.burstIntervalMs;
      if (!entry.failures) entry.nextDueAt = Math.min(entry.nextDueAt, Math.max(nowMs, earliest));
      count += 1;
    }
    return count;
  }

  /** True while any group is still on the fast cadence. */
  function bursting() {
    const nowMs = clock().getTime();
    return [...groups.values()].some(e => fastInterval(e, nowMs) > 0);
  }

  /** Dispatch every due group within the concurrency cap. Returns the in-flight promises started by this tick. */
  function tick({ confirmationsOnly = false } = {}) {
    const nowMs = clock().getTime();
    if (paused || admissionUntil > nowMs) return [];
    admissionUntil = 0;
    admissionReason = null;
    const inFlight = pending.size;
    let slots = Math.max(0, opts.maxConcurrency - inFlight);
    const started = [];
    const priorityAt = e => confirmationDueAt(e, nowMs) <= nowMs ? e.confirmation.expiresAt : Infinity;
    const due = [...groups.values()].filter(e => !e.inFlight && dueAt(e, nowMs) <= nowMs && (!confirmationsOnly || confirmationDueAt(e, nowMs) <= nowMs))
      .sort((a, b) => priorityAt(a) - priorityAt(b) || a.nextDueAt - b.nextDueAt || a.group.key.localeCompare(b.group.key));
    for (const entry of due) {
      if (slots <= 0) break;
      // A store may have multiple SKU batches or a changed group key after a
      // follow refresh. They share one request cadence and never overlap.
      const storeNumber = entry.group.storeNumber;
      if (activeStores.has(storeNumber) || dueAt(entry, nowMs) > nowMs) continue;
      if (!breakerAllows(nowMs)) break;
      slots -= 1;
      activeStores.add(storeNumber);
      storeLastRequestAt.set(storeNumber, nowMs);
      const work = dispatch(entry, nowMs);
      pending.add(work);
      work.finally(() => { pending.delete(work); activeStores.delete(storeNumber); }).catch(error => { if (log) log.error('[scheduler] dispatch failed', error.message); });
      started.push(work);
      if (breaker.state === 'half_open') break; // one probe at a time
    }
    return started;
  }

  function snapshot() {
    const nowMs = clock().getTime();
    const targets = [...groups.values()].map(e => {
      const storeDelayed = admissionUntil <= nowMs && e.nextDueAt <= nowMs && (e.guardUntil || 0) <= nowMs && storeDueAt(e) > nowMs;
      return {
        key: e.group.key, storeNumber: e.group.storeNumber, partNumbers: e.group.partNumbers, trackedAt: e.trackedAt,
        inFlight: e.inFlight, dueInMs: Math.max(0, dueAt(e, nowMs) - nowMs), storeDelayed,
        storeDelayReason: storeDelayed ? 'store_serial_or_spacing' : null,
        plannedAt: Number.isFinite(e.plannedAt) ? e.plannedAt : null,
        scheduleDelayMs: Number.isFinite(e.scheduleDelayMs) ? e.scheduleDelayMs : 0,
        failures: e.failures, bursting: fastInterval(e, nowMs) > 0, available: e.available, health: e.health,
      };
    });
    const state = paused ? 'paused' : breaker.state === 'open' ? 'throttled' : admissionUntil > nowMs ? (admissionReason === 'upstream_paused' ? 'throttled' : 'budget_limited') : breaker.state === 'half_open' ? 'probing' : targets.some(t => t.health.persistenceFailed) ? 'error' : targets.length ? 'running' : 'idle';
    return { state, breaker: { ...breaker, failures: breaker.failures.length }, admissionUntil, admissionReason, groupCount: targets.length, inFlight: pending.size,
      intervalMs: opts.intervalMs, fixedCadence: Boolean(opts.fixedCadence),
      burstIntervalMs: opts.burstIntervalMs, availableIntervalMs: opts.availableIntervalMs, maxConcurrency: opts.maxConcurrency, targets };
  }

  // Persist due times and the global breaker across scheduled function cold
  // starts. Otherwise each minute would bypass Retry-After and start again at
  // the first target, starving later stores when a scan reaches its deadline.
  function checkpoint() {
    const targets = [...groups.values()].map(e => ({
      key: e.group.key, trackedAt: e.trackedAt, nextDueAt: e.nextDueAt,
      guardUntil: e.guardUntil || 0, guardReason: e.guardReason || null, failures: e.failures,
      burstUntil: e.burstUntil || 0, available: e.available, availableObservedAt: e.availableObservedAt,
      availableRequestAt: e.availableRequestAt, health: e.health,
      ...(e.confirmation ? { confirmation: e.confirmation } : {}),
      ...(e.confirmationAttemptedAt ? { confirmationAttemptedAt: e.confirmationAttemptedAt } : {}),
    }));
    return { version: 1, intervalMs: opts.intervalMs, breaker: { ...breaker, failures: [...breaker.failures], probeInFlight: false },
      admissionUntil, admissionReason, storeLastRequestAt: [...storeLastRequestAt], targets };
  }

  function restore(saved, previousIntervalMs) {
    if (!saved || saved.version !== 1) return;
    const savedIntervalMs = Number.isFinite(saved.intervalMs) ? saved.intervalMs : previousIntervalMs;
    const cadenceChanged = Number.isSafeInteger(savedIntervalMs) && savedIntervalMs >= 1000 && savedIntervalMs !== opts.intervalMs;
    const restoredAt = clock().getTime();
    const pastTimestamp = (value, fallback = null) => Number.isFinite(value) && value <= restoredAt + 30000 ? value : fallback;
    admissionUntil = Number.isFinite(saved.admissionUntil) ? saved.admissionUntil : 0;
    admissionReason = ADMISSION_REASONS.has(saved.admissionReason) ? saved.admissionReason : null;
    for (const item of Array.isArray(saved.storeLastRequestAt) ? saved.storeLastRequestAt : []) {
      if (Array.isArray(item) && typeof item[0] === 'string' && Number.isFinite(item[1])) storeLastRequestAt.set(item[0], pastTimestamp(item[1], restoredAt));
    }
    for (const item of Array.isArray(saved.targets) ? saved.targets : []) {
      // Older checkpoints lack the store-level field; group health still
      // proves the last request, including a group no longer followed.
      if (typeof item.key === 'string' && item.health && Number.isFinite(item.health.lastRequestAt)) {
        const storeNumber = item.key.split('|')[0];
        storeLastRequestAt.set(storeNumber, Math.max(storeLastRequestAt.get(storeNumber) ?? -Infinity, pastTimestamp(item.health.lastRequestAt, restoredAt)));
      }
      const entry = groups.get(item.key);
      if (!entry || !Number.isFinite(item.nextDueAt)) continue;
      // A clock correction must not leave health in warming_up forever. Save
      // the first trustworthy recovery time across cold starts, while keeping
      // actual due times and Retry-After protection intact below.
      entry.trackedAt = pastTimestamp(item.trackedAt)
        ?? pastTimestamp(item.health && item.health.lastRequestAt, entry.trackedAt);
      entry.nextDueAt = item.nextDueAt;
      entry.confirmationAttemptedAt = pastTimestamp(item.confirmationAttemptedAt);
      const c = item.confirmation;
      if (opts.confirmationMaxAgeMs > 0 && c && Number.isFinite(c.detectedAt) && c.detectedAt <= restoredAt
        && Number.isFinite(c.dueAt) && c.dueAt > c.detectedAt && Number.isFinite(c.expiresAt)
        && Math.max(restoredAt, c.dueAt) < Math.min(c.expiresAt, c.detectedAt + opts.confirmationMaxAgeMs)
        && !(entry.confirmationAttemptedAt > c.detectedAt)) entry.confirmation = c;
      entry.plannedAt = Number.isFinite(item.plannedAt) ? item.plannedAt : null;
      entry.guardUntil = Number.isFinite(item.guardUntil) ? item.guardUntil : 0;
      entry.guardReason = typeof item.guardReason === 'string' ? item.guardReason : null;
      entry.failures = Math.max(0, Number(item.failures) || 0);
      entry.burstUntil = Number.isFinite(item.burstUntil) ? item.burstUntil : 0;
      if (item.health && typeof item.health === 'object') {
        entry.health = { ...emptyHealth(), ...item.health };
        if (Number.isFinite(entry.health.lastRequestAt)) entry.health.lastRequestAt = pastTimestamp(entry.health.lastRequestAt, restoredAt);
        // Discard future success evidence; rewriting it to now would invent a
        // successful observation that was never confirmed by this clock.
        for (const key of ['lastSuccessAt', 'lastPersistedAt', 'lastPersistedSuccessAt']) entry.health[key] = pastTimestamp(entry.health[key]);
        if (!Object.hasOwn(item.health, 'lastPersistedSuccessAt') && !entry.health.persistenceFailed
          && entry.health.lastSuccessAt !== null && entry.health.lastPersistedAt !== null && entry.health.lastPersistedAt >= entry.health.lastSuccessAt) {
          entry.health.lastPersistedSuccessAt = entry.health.lastSuccessAt;
        }
      }
      // Legacy/future/failed checkpoints cannot prove a successful available
      // observation. Guard/backoff fields remain authoritative across toggles.
      entry.available = item.available === true && Number.isFinite(item.availableObservedAt) && item.availableObservedAt <= restoredAt
        && entry.health.lastPersistedSuccessAt === item.availableObservedAt && !entry.health.persistenceFailed
        && (entry.health.lastFailureAt === null || entry.health.lastFailureAt <= item.availableObservedAt);
      entry.availableObservedAt = entry.available ? item.availableObservedAt : null;
      // Old checkpoints only prove when the available response completed.
      if (entry.available) {
        const start = item.availableRequestAt;
        entry.availableRequestAt = Number.isFinite(start) && start >= entry.health.lastRequestAt && start <= item.availableObservedAt
          ? start : item.availableObservedAt;
      } else {
        entry.availableRequestAt = null;
      }
      // Current target count/runtime settings may shorten a capacity-scaled
      // cadence. Restoring the old normal due time used to postpone healthy
      // no-stock targets by several extra minutes after capacity was freed.
      // Only recalculate a proven configuration change; persisted admission,
      // backoff and Retry-After remain authoritative.
      const previousNormalDue = opts.fixedCadence || opts.alignIntervalMs > 0
        ? (opts.fixedCadence
          ? nextFixedDue(entry.group.key, entry.plannedAt || entry.health.lastRequestAt, restoredAt)
          : Math.floor(entry.health.lastRequestAt / opts.alignIntervalMs) * opts.alignIntervalMs + Math.ceil(savedIntervalMs / opts.alignIntervalMs) * opts.alignIntervalMs)
        : entry.health.lastRequestAt + savedIntervalMs;
      const normalCadenceChanged = cadenceChanged && item.nextDueAt === previousNormalDue;
      if ((entry.available || normalCadenceChanged) && !entry.failures && !entry.guardUntil && entry.health.lastRequestAt !== null) {
        const recalculatedDueAt = plannedDueAt(entry, entry.health.lastRequestAt, restoredAt);
        // An available result is retained even when its fast cadence is off.
        // With fixed phases, slotAfter(now) would otherwise move overdue work
        // into the next scan window on every cold start, starving late phases.
        // Dispatch it once; the ordinary completion path skips missed slots.
        entry.nextDueAt = opts.fixedCadence && !cadenceChanged && item.nextDueAt <= restoredAt
          ? Math.min(item.nextDueAt, recalculatedDueAt) : recalculatedDueAt;
      }
    }
    if (saved.breaker && ['closed', 'open', 'half_open'].includes(saved.breaker.state)) {
      Object.assign(breaker, saved.breaker, { failures: Array.isArray(saved.breaker.failures) ? saved.breaker.failures : [], probeInFlight: false });
    }
  }

  /** Remove a retired calendar-day admission stop without clearing source protection. */
  function resetDailyAdmission(retryAt) {
    const nowMs = clock().getTime();
    const dailyDeferral = (reason, until) => DAILY_REASONS.has(reason)
      || (!reason && Number.isFinite(retryAt) && until === retryAt);
    if (dailyDeferral(admissionReason, admissionUntil)) {
      admissionUntil = 0;
      admissionReason = null;
    }
    for (const entry of groups.values()) {
      if (!dailyDeferral(entry.guardReason, entry.guardUntil || entry.nextDueAt)) continue;
      entry.guardUntil = 0;
      entry.guardReason = null;
      // Old checkpoints have only nextDueAt. A daily denial replaced that
      // value, so recover any real failure backoff from its health timestamp.
      const lastFailureAt = Math.max(entry.health.lastFailureAt || 0,
        entry.health.persistenceFailed ? entry.health.lastRequestAt || 0 : 0);
      entry.nextDueAt = Math.max(nowMs, entry.failures ? lastFailureAt + backoffMs(entry.failures) : 0);
    }
  }

  return {
    setTargets,
    configure,
    drain: () => Promise.allSettled([...pending]),
    tick,
    hurry,
    scheduleConfirmation,
    bursting,
    snapshot,
    checkpoint,
    restore,
    resetDailyAdmission,
    pause: () => { paused = true; },
    resume: () => { paused = false; },
    nextDueInMs: () => {
      const nowMs = clock().getTime();
      const pending = [...groups.values()].filter(e => !e.inFlight && !activeStores.has(e.group.storeNumber)).map(entry => dueAt(entry, nowMs));
      const nextTargetAt = pending.length ? Math.min(...pending) : nowMs + opts.intervalMs;
      return Math.max(0, Math.max(nextTargetAt, admissionUntil, breaker.state === 'open' ? breaker.until || 0 : 0) - nowMs);
    },
  };
}

module.exports = { DEFAULTS, buildGroups, groupKeyOf, createScheduler };

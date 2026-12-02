'use strict';
const { randomUUID } = require('node:crypto');
const { guardedPickup } = require('./guarded-pickup');
const { recordObservations } = require('./observations');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function deferredBatch(ctx, storeNumber, partNumber, reason, retryAt) {
  return { record: { budgetDenied: true, httpStatus: null, elapsedMs: 0, retryAt, error: { message: reason } },
    observations: [{ storeNumber, partNumber, status: 'unknown', observedAt: ctx.clock().toISOString(), quote: null,
      reason: { code: reason, message: '暂缓更新，请稍后重试' } }], recorded: [] };
}

function sharedBatch(latest) {
  const observation = { storeNumber: latest.storeNumber, partNumber: latest.partNumber, status: latest.status,
    storeName: latest.storeName, productTitle: latest.productTitle, quote: latest.quote, observedAt: latest.observedAt, reason: null };
  return { record: { httpStatus: null, elapsedMs: 0, shared: true }, observations: [observation],
    recorded: [{ observation, latest, events: [], outcome: 'shared', reused: true }] };
}

/** Cross-instance manual-query coalescing. A reused sample is never persisted again. */
async function sharedQueryPickup(ctx, storeNumber, partNumber, deadline, product = null, market = null, previewUser = null, regionalQuery = null) {
  const freshnessMs = (ctx.config.query.sharedFreshnessSeconds || 0) * 1000;
  const ownerId = randomUUID();
  let claim;
  if (freshnessMs > 0 && !previewUser) {
    // A valid upstream response may take the configured eight seconds. The
    // former 1.4-second window rejected almost all simultaneous followers even
    // when the owner completed normally. Wait within the existing request
    // deadline, with at most nine admission reads and no extra HTTP request.
    for (let attempt = 0; attempt < 9 && Date.now() < deadline; attempt++) {
      claim = await ctx.repo.claimQueryTarget({ storeNumber, partNumber, market, regionalQuery, ownerId, nowIso: ctx.clock().toISOString(), maxAgeMs: freshnessMs,
        budgetMode: market ? 'daily' : ctx.config.collector.budgetMode });
      if (claim.latest) return sharedBatch(claim.latest);
      if (claim.deferred) return deferredBatch(ctx, storeNumber, partNumber, claim.reason, claim.retryAt);
      if (claim.acquired) break;
      if (attempt < 8) await sleep(Math.min(500 * (attempt + 1), 1500, Math.max(0, deadline - Date.now())));
    }
    if (!claim || !claim.acquired) return deferredBatch(ctx, storeNumber, partNumber, 'query_refresh_pending', ctx.clock().getTime() + 1000);
  }
  let blockedReason = null, retryAt = 0;
  try {
    const attemptPickup = () => {
      const remaining = Math.max(1, deadline - Date.now());
      const timeoutMs = Math.max(1, Math.min(remaining, Number(ctx.config.query.upstreamTimeoutMs) || 8000, 12000));
      return guardedPickup({ repo: ctx.repo, config: ctx.config, clock: ctx.clock, fetchImpl: ctx.fetchImpl,
        storeNumber, partNumbers: [partNumber], products: product ? [product] : null, market, previewUser, regionalQuery, timeoutMs, remainingMs: () => Math.max(0, deadline - Date.now()),
        beforeRequest: async () => Date.now() < deadline });
    };
    let batch = await attemptPickup();
    // In a multi-store manual query when an old breaker just entered half-open,
    // the first store claims the recovery probe (setting probeUntil = +30s)
    // while sibling stores arrive milliseconds later. Wait briefly for that
    // in-flight probe to finish instead of failing sibling stores for 30s.
    for (let probeWait = 0; probeWait < 6 && batch.record.budgetDenied && batch.record.probeInFlight && Date.now() + 1200 < deadline; probeWait++) {
      await sleep(Math.min(250, Math.max(0, deadline - Date.now() - 1000)));
      batch = await attemptPickup();
    }
    if (batch.record.budgetDenied) {
      const reason = batch.record.error.message;
      if (!['market_disabled', 'query_cost_changed', 'new_product_restricted'].includes(reason)) blockedReason = reason;
      retryAt = batch.record.probeInFlight
        ? Math.min(batch.record.retryAt || 0, ctx.clock().getTime() + 2000)
        : batch.record.retryAt;
      return { ...batch, recorded: [] };
    }
    // Preview samples belong only to the caller’s receipt. They cannot update shared stock or trigger alerts.
    if (previewUser) return { ...batch, recorded: batch.observations.map(observation => ({ observation, latest: null, events: [] })) };
    if (batch.observations.every(o => o.status === 'unknown')) {
      blockedReason = batch.record.retryAt ? 'upstream_paused' : 'upstream_unavailable';
      retryAt = batch.record.retryAt;
    }
    const recordingContext = claim && claim.acquired ? { ...ctx, queryTargetLease: { id: claim.id, ownerId } } : ctx;
    // Publish the observation before releasing the lease, so another instance
    // cannot acquire a duplicate refresh between HTTP completion and persistence.
    const recorded = await recordObservations(recordingContext, batch.observations, 'manual');
    // A sibling store can read a cached city response before its own first
    // database sample. Persist its real capture time, and refund that lookup.
    if (batch.record.shared) {
      for (const result of recorded) result.reused = true;
    }
    return { ...batch, recorded };
  } finally {
    if (claim && claim.acquired) {
      try {
        await ctx.repo.releaseQueryTarget({ id: claim.id, ownerId, nowIso: ctx.clock().toISOString(), reason: blockedReason, retryAt });
      } catch {
        // A persisted observation or the real guard result must survive a
        // cleanup outage. Ownership still expires at the original lease TTL;
        // fresh samples remain reusable without acquiring that lease.
        if (ctx.log && typeof ctx.log.warn === 'function') ctx.log.warn('[query] target lease cleanup deferred to expiry');
      }
    }
  }
}

module.exports = { sharedQueryPickup };

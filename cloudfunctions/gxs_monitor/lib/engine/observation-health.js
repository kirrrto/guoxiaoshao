'use strict';

// Worker liveness and useful, durably saved observations are different signals.
// Two planned coverage cycles plus scheduler/HTTP jitter allow capacity-scaled
// scans to finish without making a fresh heartbeat conceal a stuck target.
function observationStaleAfterMs(intervalMs, mode, timeoutMs = 8000) {
  const cadence = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 60000;
  return Math.max(150000, cadence * 2 + (mode === 'scheduled' ? 60000 : 0) + timeoutMs);
}

function observationHealth({ targets, intervalMs, mode, nowMs, timeoutMs }) {
  const staleAfterMs = observationStaleAfterMs(intervalMs, mode, timeoutMs);
  let freshGroups = 0, staleGroups = 0, pendingGroups = 0;
  // Separately disclose the actual user-facing 120s freshness threshold.
  // Preserve cadence-aware worker readiness and notification contracts.
  const customerFreshnessMs = 120000;
  let customerFreshGroups = 0, customerStaleGroups = 0, customerUnknownGroups = 0;
  let oldestSuccessAt = null, lastSuccessAt = null;
  const timestamp = value => typeof value === 'number' && Number.isFinite(value) && value <= nowMs + 30000 ? value : null;
  for (const target of targets || []) {
    const health = target.health || {};
    const success = timestamp(health.lastPersistedSuccessAt)
      ?? (!Object.hasOwn(health, 'lastPersistedSuccessAt') && !health.persistenceFailed && timestamp(health.lastSuccessAt) !== null
        && timestamp(health.lastPersistedAt) !== null && health.lastPersistedAt >= health.lastSuccessAt
        ? timestamp(health.lastSuccessAt) : null);
    if (success !== null) {
      if (health.persistenceFailed || (timestamp(health.lastFailureAt) !== null && health.lastFailureAt >= success)) customerUnknownGroups += 1;
      else if (nowMs - success >= 0 && nowMs - success <= customerFreshnessMs) customerFreshGroups += 1;
      else if (nowMs - success > customerFreshnessMs) customerStaleGroups += 1;
      else customerUnknownGroups += 1;
      oldestSuccessAt = oldestSuccessAt === null ? success : Math.min(oldestSuccessAt, success);
      lastSuccessAt = lastSuccessAt === null ? success : Math.max(lastSuccessAt, success);
      if (nowMs - success > staleAfterMs) staleGroups += 1;
      else freshGroups += 1;
    } else {
      customerUnknownGroups += 1;
      const trackedAt = timestamp(target.trackedAt) ?? timestamp(health.lastRequestAt);
      if (trackedAt !== null && nowMs - trackedAt > staleAfterMs) staleGroups += 1;
      else pendingGroups += 1;
    }
  }
  const groupCount = (targets || []).length;
  return { state: !groupCount ? 'idle' : staleGroups === groupCount ? 'stalled' : staleGroups ? 'degraded'
    : pendingGroups ? 'warming_up' : 'healthy', groupCount, freshGroups, staleGroups, pendingGroups, staleAfterMs,
  customerFreshness: { thresholdMs: customerFreshnessMs, freshGroups: customerFreshGroups, staleGroups: customerStaleGroups, unknownGroups: customerUnknownGroups },
  oldestSuccessAt: oldestSuccessAt === null ? null : new Date(oldestSuccessAt).toISOString(),
  lastSuccessAt: lastSuccessAt === null ? null : new Date(lastSuccessAt).toISOString(), evaluatedAt: new Date(nowMs).toISOString() };
}

module.exports = { observationHealth, observationStaleAfterMs };

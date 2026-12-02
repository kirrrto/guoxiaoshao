import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFixture, fakeFetch, userKeyOf } from './helpers/fixture.mjs';

const require = createRequire(import.meta.url);
const { monitoringSnapshot } = require('../cloudfunctions/gxs_api/lib/monitor-readiness');
const { mergeConfig } = require('../cloudfunctions/gxs_api/lib/config');
const { runScheduled } = require('../cloudfunctions/gxs_api/lib/engine/scheduled');
const { createScheduler } = require('../cloudfunctions/gxs_api/lib/engine/scheduler');
const { observationHealth } = require('../cloudfunctions/gxs_api/lib/engine/observation-health');
const config = mergeConfig({ collector: { enabled: true }, notifications: { enabled: true, templateIds: { restock: 'TPL' } } });
const now = new Date('2026-10-01T13:58:04.585Z');
const target = (key, successAt, more = {}) => ({ key, nextDueAt: now.getTime() + 10000,
  trackedAt: now.getTime() - 3600000,
  health: { lastSuccessAt: successAt, lastPersistedAt: successAt, persistenceFailed: false }, ...more });
const heartbeat = targets => ({ mode: 'scheduled', state: 'running', groupCount: targets.length, intervalMs: 194400,
  updatedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 150000).toISOString(),
  scheduler: { version: 1, targets }, stats: { lastBatchAt: '2026-10-01T04:08:11.855Z' },
  notifications: { enabled: true, authReady: true, authState: 'ready', validUntil: new Date(now.getTime() + 3600000).toISOString() } });

test('fresh timer heartbeats cannot declare delivery ready when all 17 real observations stopped hours ago', () => {
  const targets = Array.from({ length: 17 }, (_, i) => target(`R${i}|SKU`, Date.parse('2026-10-01T04:08:11.855Z')));
  const result = monitoringSnapshot(config, heartbeat(targets), now);
  assert.equal(result.collector.stale, false, 'the worker heartbeat is genuinely fresh');
  assert.equal(result.collector.state, 'running', 'preserve the existing worker-state contract');
  assert.equal(result.collector.observationHealth.state, 'stalled');
  assert.equal(result.collector.observationHealth.staleGroups, 17);
  assert.equal(result.notifications.deliveryReady, false);
  assert.equal(result.notifications.reason, 'collector_observation_stale');
  assert.equal(result.notifications.senderReady, true, 'stock freshness does not invalidate current sender authentication');
  assert.equal(result.notifications.senderReason, null);
});

test('sender authentication failures remain visible when stock observations are also delayed', () => {
  for (const successAt of [now.getTime() - 1000, now.getTime() - 3600000]) {
    const status = heartbeat([target('R577|SKU', successAt)]);
    status.notifications = { ...status.notifications, authReady: false, authState: 'failed', reason: 'consumer_auth_failed' };
    const result = monitoringSnapshot(config, status, now);
    assert.equal(result.notifications.senderReady, false);
    assert.equal(result.notifications.senderReason, 'consumer_auth_failed');
    assert.equal(result.notifications.deliveryReady, false);
    assert.equal(result.notifications.reason, successAt === now.getTime() - 1000 ? 'consumer_auth_failed' : 'collector_observation_stale');
    assert.doesNotMatch(JSON.stringify(result.notifications), /validUntil|authState|credentials|token|secret/);
  }
});

test('an old or stopped heartbeat cannot prove the sender remains ready even with unexpired authentication', () => {
  const status = heartbeat([target('R577|SKU', now.getTime() - 1000)]);
  const cases = [
    [config, status, new Date(now.getTime() + 150001), 'collector_stale'],
    [config, { ...status, state: 'stopped' }, now, 'collector_stopped'],
    [{ ...config, collector: { ...config.collector, enabled: false } }, status, now, 'collector_stopped'],
    [{ ...config, notifications: { ...config.notifications, enabled: false } }, status, now, 'notifications_disabled'],
    [config, null, now, 'collector_not_deployed'],
  ];
  for (const [settings, worker, checkedAt, reason] of cases) {
    const result = monitoringSnapshot(settings, worker, checkedAt);
    assert.equal(result.notifications.senderReady, false, reason);
    assert.equal(result.notifications.senderReason, reason);
    assert.equal(result.notifications.deliveryReady, false);
  }
});

test('a healthy target cannot hide another stalled target or unpersisted success', () => {
  const targets = [target('fresh', now.getTime() - 1000), target('stalled', now.getTime() - 3600000),
    target('not-persisted', now.getTime() - 1000, { health: { lastSuccessAt: now.getTime() - 1000, lastPersistedAt: now.getTime() - 3600000, persistenceFailed: true } })];
  const result = monitoringSnapshot(config, heartbeat(targets), now);
  assert.equal(result.collector.observationHealth.state, 'degraded');
  assert.equal(result.collector.observationHealth.freshGroups, 1);
  assert.equal(result.collector.observationHealth.staleGroups, 2);
  assert.equal(result.notifications.deliveryReady, false);
});

test('business freshness follows sustainable coverage cadence, not a fixed heartbeat timeout', () => {
  const targets = [target('slow', now.getTime() - 70 * 60000)];
  const result = monitoringSnapshot(config, { ...heartbeat(targets), intervalMs: 72 * 60000 }, now);
  assert.equal(result.collector.observationHealth.state, 'healthy');
  assert.equal(result.collector.observationStale, false);
  assert.equal(result.notifications.deliveryReady, true);
  const idle = monitoringSnapshot(config, { ...heartbeat([]), state: 'idle' }, now);
  assert.equal(idle.collector.observationHealth.state, 'idle');
  assert.equal(idle.notifications.deliveryReady, true);
});

test('unobserved targets receive bounded startup grace and cannot reset it at each cold start', async () => {
  const f = createFixture({ config: { collector: { enabled: true }, notifications: { enabled: false } } });
  await f.call('user.bootstrap');
  await f.repo.updateUser(userKeyOf(), { membership: { expiresAt: '2026-10-15T00:00:00Z' } });
  await f.repo.saveFollow({ _id: 'F', userKey: userKeyOf(), status: 'active', partNumber: 'MJYH4CH/A', storeNumbers: ['R577'] });
  const original = f.state.now.getTime();
  const warnings = [];
  const log = { info: value => warnings.push(value), warn: value => warnings.push(value), error: value => warnings.push(value) };
  const run = () => runScheduled({ repo: f.repo, clock: () => new Date(f.state.now), maxRunMs: 0, log, fetchImpl: fakeFetch({}) });
  await run();
  let status = await f.repo.getCollectorStatus();
  assert.equal(status.scheduler.targets[0].trackedAt, original);
  assert.equal(status.observationHealth.state, 'warming_up');
  f.advance(10 * 60000);
  await run();
  status = await f.repo.getCollectorStatus();
  assert.equal(status.scheduler.targets[0].trackedAt, original);
  assert.equal(status.observationHealth.state, 'stalled');
  assert.equal(status.observationHealth.staleGroups, 1);
  const alert = warnings.map(value => { try { return JSON.parse(value); } catch { return null; } }).find(value => value && value.event === 'collector_observation_health');
  assert.equal(alert.severity, 'error');
  assert.equal(alert.staleGroups, 1);
});

test('unknown observations and a failed write do not refresh the last durably successful observation', async () => {
  let time = now.getTime();
  let status = 'available';
  let failWrite = false;
  const scheduler = createScheduler({ clock: () => new Date(time), intervalMs: 60000,
    fetchPickup: async () => ({ record: { httpStatus: 200 }, observations: [{ status }] }),
    onBatch: async () => { if (failWrite) throw new Error('write unavailable'); } });
  scheduler.setTargets([{ key: 'R577|SKU', storeNumber: 'R577', partNumbers: ['SKU'] }]);
  await Promise.all(scheduler.tick());
  const firstSuccess = time;
  time += 60000; status = 'unknown';
  await Promise.all(scheduler.tick());
  assert.equal(scheduler.snapshot().targets[0].health.lastPersistedSuccessAt, firstSuccess);
  time += 60000; status = 'available'; failWrite = true;
  await Promise.all(scheduler.tick());
  assert.equal(scheduler.snapshot().targets[0].health.lastPersistedSuccessAt, firstSuccess);
  time += 60000;
  assert.equal(observationHealth({ ...scheduler.snapshot(), mode: 'resident', nowMs: time }).state, 'stalled');
  failWrite = false;
  await Promise.all(scheduler.tick());
  assert.equal(observationHealth({ ...scheduler.snapshot(), mode: 'resident', nowMs: time }).state, 'healthy');
});

test('customer freshness remains truthful when cadence-aware worker health is healthy', () => {
  const targets = [target('fresh', now.getTime() - 120000), target('stale', now.getTime() - 120001), target('future', now.getTime() + 1000)];
  const result = observationHealth({ targets, intervalMs: 100000, mode: 'resident', nowMs: now.getTime() });
  assert.equal(result.state, 'healthy');
  assert.deepEqual(result.customerFreshness, { thresholdMs: 120000, freshGroups: 1, staleGroups: 1, unknownGroups: 1 });
});

test('recent failed or unpersisted observation is unknown even after successful prior sample', () => {
  const time = now.getTime();
  const targets = [target('failed', time-30000, {health: {lastPersistedSuccessAt: time-30000, lastFailureAt: time-10000}}), target('write-failed', time-30000, {health: {lastPersistedSuccessAt:time-30000,persistenceFailed:true}})];
  const h = observationHealth({targets,intervalMs:100000,mode:'resident',nowMs:time});
  assert.deepEqual(h.customerFreshness,{thresholdMs:120000,freshGroups:0,staleGroups:0,unknownGroups:2});
});


test('scheduler freshness follows complete, persisted samples, including the original capture time on cache hits', async () => {
  const start = now.getTime();
  let time = start, sampledMs = start - 8000, parts = ['A'], persisted = true;
  const scheduler = createScheduler({ clock: () => new Date(time), intervalMs: 60000,
    fetchPickup: async () => ({
      record: { partNumbers: parts, sampledAt: new Date(sampledMs).toISOString(), shared: true },
      observations: parts.map(partNumber => ({ status: 'available', partNumber })),
    }),
    onBatch: async () => ({ persisted }),
  });
  scheduler.setTargets([{ key: 'R577|A,B', storeNumber: 'R577', partNumbers: ['A', 'B'] }]);
  const health = () => scheduler.snapshot().targets[0].health;
  await Promise.all(scheduler.tick());
  assert.equal(health().lastPersistedSuccessAt, null, 'a pruned batch cannot refresh the full group');
  parts = ['A', 'B']; persisted = false;
  time += 60000;
  await Promise.all(scheduler.tick());
  assert.equal(observationHealth({ ...scheduler.snapshot(), mode: 'resident', nowMs: time }).pendingGroups, 1,
    'a discarded cached batch cannot inherit an earlier write timestamp');
  persisted = true;
  time += 60000;
  await Promise.all(scheduler.tick());
  assert.equal(health().lastPersistedSuccessAt, sampledMs);
  assert.equal(health().lastSuccessAt, sampledMs);
  assert.equal(health().successes, 1, 're-reading a capture is not an additional success sample');
  assert.equal(observationHealth({ ...scheduler.snapshot(), mode: 'resident', nowMs: time }).customerFreshness.staleGroups, 1);
});

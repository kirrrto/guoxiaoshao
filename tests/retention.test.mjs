import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createMemoryRepo } from './helpers/memory-repo.mjs';
import { createFixture, fakeFetch, userKeyOf } from './helpers/fixture.mjs';

const require = createRequire(import.meta.url);
const { COLLECTIONS: C } = require('../cloudfunctions/gxs_api/lib/collections.js');
const { RETENTION_DAYS, retentionStart, runRetentionIfDue } = require('../cloudfunctions/gxs_api/lib/engine/retention.js');
const { runScheduled } = require('../cloudfunctions/gxs_api/lib/engine/scheduled.js');
const log = { info() {}, warn() {}, error() {} };
// 04:30 on 2026-09-24 in Beijing: the window keeps 2026-09-15 through 2026-09-24.
const now = new Date('2026-09-23T20:30:00.000Z');
const old = '2026-09-14T15:59:59.000Z', kept = '2026-09-14T16:00:00.000Z';

function seeded() {
  const repo = createMemoryRepo();
  const put = (collection, doc) => repo.tables.get(collection).set(doc._id, doc);
  put(C.events, { _id: 'old-event', detectedAt: old, dayKey: '2026-09-14' }); put(C.events, { _id: 'kept-event', detectedAt: kept, dayKey: '2026-09-15' });
  put(C.observationDays, { _id: 'old-day', dayKey: '2026-09-14' }); put(C.observationDays, { _id: 'kept-day', dayKey: '2026-09-15' });
  put(C.queries, { _id: 'old-query', createdAt: old, status: 'success' }); put(C.queries, { _id: 'old-pending', createdAt: old, status: 'pending' }); put(C.queries, { _id: 'kept-query', createdAt: kept, status: 'success' });
  put(C.notifications, { _id: 'old-sent', createdAt: old, status: 'accepted' }); put(C.notifications, { _id: 'old-sending', createdAt: old, status: 'sending' }); put(C.notifications, { _id: 'kept-sent', createdAt: kept, status: 'accepted' });
  put(C.health, { _id: 'old-health', recordedAt: old });
  for (const doc of [{ _id: 'old-grant', kind: 'subscription_grant', createdAt: old }, { _id: 'kept-grant', kind: 'subscription_grant', createdAt: kept },
    { _id: 'market_JP_collector_budget_2026-09-14', kind: 'market_budget', updatedAt: old },
    { _id: 'old-guard', kind: 'query_guard', updatedAt: old }, { _id: 'old-shared-target', kind: 'query_target', updatedAt: old }, { _id: 'collector_budget_2026-09-10', dayCount: 3 }, { _id: 'collector_budget_2026-09-15', dayCount: 3 },
    { _id: 'pay_order_old', kind: 'order_lease', renewedAt: old }, { _id: 'pay_order_kept', kind: 'order_lease', renewedAt: kept },
    { _id: 'deadline_authorization_old', kind: 'deadline_authorization', createdAt: old },
    { _id: 'member_redemption_attempts_old', kind: 'member_redemption_attempts', updatedAt: old },
    { _id: 'runtime', updatedAt: old }, { _id: 'collector_status', updatedAt: old, expiresAt: old }, { _id: 'collector_lease', expiresAt: old },
    { _id: 'payment_receipt-x', kind: 'payment_receipt', createdAt: old }, { _id: 'member_redemption_claims_launch_30d_v1', claimed: 3, updatedAt: old }]) put(C.config, doc);
  put(C.deadlines, { _id: 'old-removed-deadline', status: 'removed', removedAt: old });
  put(C.deadlines, { _id: 'kept-active-deadline', status: 'active', createdAt: old });
  put(C.ledger, { _id: 'old-ledger', createdAt: old }); put(C.orders, { _id: 'old-order', createdAt: old });
  put(C.users, { _id: 'user' }); put(C.follows, { _id: 'follow', createdAt: old }); put(C.latest, { _id: 'latest', observedAt: old });
  return repo;
}
const ids = (repo, collection) => [...repo.tables.get(collection).keys()].sort();

test('retention keeps the latest 10 Beijing days and never touches accounts, money or live state', async () => {
  assert.equal(RETENTION_DAYS, 10);
  assert.equal(retentionStart(now), '2026-09-15');
  const repo = seeded();
  const status = await runRetentionIfDue({ repo, now, log });
  assert.equal(status.lastRunDay, '2026-09-24'); assert.equal(status.firstDay, '2026-09-15');
  assert.deepEqual(ids(repo, C.events), ['kept-event']);
  assert.deepEqual(ids(repo, C.observationDays), ['kept-day', 'old-day'], 'daily summaries are the long-term record');
  assert.deepEqual(ids(repo, C.queries), ['kept-query', 'old-pending'], 'a pending query may still owe a refund');
  assert.deepEqual(ids(repo, C.notifications), ['kept-sent', 'old-sending'], 'in-flight reminders stay');
  assert.deepEqual(ids(repo, C.health), []);
  assert.deepEqual(ids(repo, C.config), ['collector_budget_2026-09-15', 'collector_lease', 'collector_status', 'kept-grant', 'member_redemption_claims_launch_30d_v1', 'pay_order_kept', 'payment_receipt-x', 'retention_status', 'runtime']);
  assert.deepEqual(ids(repo, C.deadlines), ['kept-active-deadline']);
  for (const collection of [C.ledger, C.orders, C.users, C.follows, C.latest]) assert.equal(repo.tables.get(collection).size, 1, collection);
  assert.deepEqual(status.removed, { events: 1, queries: 1, notifications: 1, targetHealth: 1, subscriptionGrants: 1, queryGuards: 1, queryTargets: 1, marketBudgets: 1, orderLeases: 1, deadlineAuthorizations: 1, redemptionAttempts: 1, removedDeadlines: 1, budgets: 1 });
});

test('retention compares instants on both sides of the Beijing cutoff and preserves store-local day keys', async () => {
  const repo = createMemoryRepo();
  const { observationDayKey } = require('../cloudfunctions/gxs_api/lib/engine/observation-day');
  const events = repo.tables.get(C.events);
  for (const [id, market, storeNumber, detectedAt] of [['expired-tokyo', 'JP', 'R128', old], ['kept-hawaii', 'US', 'R073', kept]]) {
    events.set(id, { _id: id, market, storeNumber, detectedAt, dayKey: observationDayKey(detectedAt, market, storeNumber) });
  }
  assert.equal(events.get('expired-tokyo').dayKey, '2026-09-15');
  assert.equal(events.get('kept-hawaii').dayKey, '2026-09-14');
  await runRetentionIfDue({ repo, now, log });
  assert.deepEqual([...events.keys()], ['kept-hawaii']);
  assert.equal(events.get('kept-hawaii').dayKey, '2026-09-14');
});

test('retention runs once per Beijing day, only after 04:00, and never fails the monitor', async () => {
  const repo = seeded();
  assert.equal(await runRetentionIfDue({ repo, now: new Date('2026-09-23T19:59:00.000Z'), log }), null, '03:59 Beijing is too early');
  assert.equal(repo.tables.get(C.events).size, 2);
  assert.equal(await runRetentionIfDue({ repo, now, log, remainingMs: () => 5000 }), null, 'not enough time left in this run');
  assert.ok(await runRetentionIfDue({ repo, now, log }));
  let purges = 0; const purge = repo.purgeExpiredData; repo.purgeExpiredData = async args => { purges += 1; return purge(args); };
  assert.equal(await runRetentionIfDue({ repo, now: new Date(now.getTime() + 3600000), log }), null, 'already ran today');
  assert.equal(purges, 0);
  repo.purgeExpiredData = async () => { throw new Error('database unavailable'); };
  assert.equal(await runRetentionIfDue({ repo, now: new Date(now.getTime() + 86400000), log }), null, 'a failure is logged, not thrown');
});

test('the scheduled monitor purges expired history after its scan', async () => {
  const f = createFixture({ start: now.toISOString(), config: { collector: { enabled: true, intervalSeconds: 60, statusStaleAfterSeconds: 150 } }, fetchImpl: fakeFetch(() => ({ display: 'unavailable' })) });
  await f.call('user.bootstrap');
  await f.repo.updateUser(userKeyOf(), { membership: { expiresAt: '2026-10-30T00:00:00Z' } });
  await f.repo.saveFollow({ _id: 'F', userKey: userKeyOf(), partNumber: 'MJYH4CH/A', storeNumbers: ['R577'], status: 'active' });
  f.repo.tables.get(C.events).set('old-event', { _id: 'old-event', dayKey: '2026-09-14', detectedAt: old, type: 'status_changed', notificationPlannedAt: old });
  const result = await runScheduled({ repo: f.repo, fetchImpl: fakeFetch(() => ({ display: 'unavailable' })), clock: () => new Date(f.state.now), log });
  assert.equal(result.scanned, 1);
  assert.equal(f.repo.tables.get(C.events).has('old-event'), false);
  assert.equal(f.repo.tables.get(C.config).get('retention_status').lastRunDay, '2026-09-24');
});

test('history refuses purged days before charging and hides expired recent views', async () => {
  const f = createFixture({ start: now.toISOString() });
  const ok = result => { assert.equal(result.ok, true, JSON.stringify(result.error)); return result.data; };
  ok(await f.call('quota.signin'));
  const expired = await f.call('history.list', { historyQueryId: 'expired-day-01', partNumber: 'MJYH4CH/A', storeNumbers: [], dayKey: '2026-09-14' });
  assert.equal(expired.error.code, 'history_day_expired');
  assert.equal([...f.repo.tables.get(C.ledger).values()].filter(entry => entry.type === 'history_debit').length, 0);
  f.repo.tables.get(C.queries).set(`${userKeyOf()}|history|old-view`, { _id: `${userKeyOf()}|history|old-view`, userKey: userKeyOf(), kind: 'history', status: 'success', partNumber: 'MJYH4CH/A', dayKey: '2026-09-14', storeNumbers: [], createdAt: kept, finishedAt: kept });
  assert.deepEqual(ok(await f.call('history.browse')).recentViews, []);
});

test('daily summaries count events, the first availability and how long stock stayed available', () => {
  const { appendObservationDay } = require('../cloudfunctions/gxs_api/lib/engine/observation-day.js');
  const sample = at => ({ storeNumber: 'R577', partNumber: 'MJYH4CH/A', observedAt: at, status: 'available', source: 'auto' });
  let day = appendObservationDay(null, sample('2026-09-15T02:00:00.000Z'), [{ type: 'first_seen_available', detectedAt: '2026-09-15T02:00:00.000Z' }]);
  day = appendObservationDay(day, sample('2026-09-15T02:02:00.000Z'), [{ type: 'became_unavailable', detectedAt: '2026-09-15T02:02:00.000Z', availableDurationMs: 120000 }]);
  day = appendObservationDay(day, sample('2026-09-15T03:00:00.000Z'), [{ type: 'restock_confirmed', detectedAt: '2026-09-15T03:00:00.000Z' }]);
  day = appendObservationDay(day, sample('2026-09-15T03:00:30.000Z'), [{ type: 'became_unavailable', detectedAt: '2026-09-15T03:00:30.000Z', availableDurationMs: 30000 }]);
  day = appendObservationDay(day, sample('2026-09-15T03:01:00.000Z'));
  assert.deepEqual(day.eventCounts, { first_seen_available: 1, became_unavailable: 2, restock_confirmed: 1 });
  assert.equal(day.firstAvailableAt, '2026-09-15T02:00:00.000Z');
  assert.deepEqual(day.availableWindows, { count: 2, totalMs: 150000, maxMs: 120000, minMs: 30000 });
  assert.equal(day.sampleCount, 5);
});

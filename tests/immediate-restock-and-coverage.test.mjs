import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFixture, fakeFetch, operatorContext, userKeyOf, CONSUMER_APPID } from './helpers/fixture.mjs';

const require = createRequire(import.meta.url);
const { mergeConfig, validateConfig } = require('../cloudfunctions/gxs_api/lib/config');
const { createCollector } = require('../cloudfunctions/gxs_api/lib/engine/collector');
const { COLLECTIONS: C } = require('../cloudfunctions/gxs_api/lib/collections');
const { sharedQueryPickup } = require('../cloudfunctions/gxs_api/lib/engine/shared-query');

function makeSender() {
  const sent = [];
  const fn = async payload => {
    sent.push(payload);
    return { ok: true, errcode: 0, msgid: `msg-${sent.length}` };
  };
  fn.enabled = true;
  fn.appid = CONSUMER_APPID;
  fn.getHealth = () => ({ credentialsConfigured: true, authState: 'ready', authReady: true, checkedAt: '2026-09-15T02:00:00.000Z', validUntil: '2026-09-15T03:00:00.000Z', reason: null, lastErrorCode: null });
  fn.probe = async () => fn.getHealth();
  fn.sent = sent;
  return fn;
}

test('config validates notifications.restockConfirmation modes', () => {
  assert.equal(mergeConfig({}).notifications.restockConfirmation, 'confirm');
  const immediate = mergeConfig({ notifications: { restockConfirmation: 'immediate' } });
  assert.equal(immediate.notifications.restockConfirmation, 'immediate');
  assert.doesNotThrow(() => validateConfig(immediate));
  assert.throws(
    () => validateConfig({ ...immediate, notifications: { ...immediate.notifications, restockConfirmation: 'turbo' } }),
    /notifications\.restockConfirmation/,
  );
});

test('immediate restock mode alerts on the first available sample, suppresses 1-sample blips, and alerts again after confirmed sellout', async () => {
  let display = 'unavailable';
  const fetchImpl = fakeFetch(() => ({ display }));
  const f = createFixture({
    fetchImpl,
    config: {
      collector: { enabled: true, intervalSeconds: 85, burstIntervalSeconds: 10, maxPartsPerRequest: 8 },
      notifications: {
        enabled: true,
        consumerAppId: CONSUMER_APPID,
        restockConfirmation: 'immediate',
        maxEventAgeSeconds: 180,
        templateIds: { restock: 'TPL_RESTOCK_001', soldout: 'TPL_SOLDOUT_001' },
      },
    },
  });

  await f.call('user.bootstrap');
  await f.repo.updateUser(userKeyOf(), {
    membership: { plan: 'monthly', expiresAt: '2026-10-15T00:00:00.000Z' },
    settings: { notifyEnabled: true, notifySoldOut: true },
    subscriptions: {
      TPL_RESTOCK_001: { credits: 5, sequence: 1 },
      TPL_SOLDOUT_001: { credits: 5, sequence: 1 },
    },
  });
  await f.repo.saveFollow({
    _id: 'F-IMM-1',
    userKey: userKeyOf(),
    status: 'active',
    partNumber: 'MJYH4CH/A',
    storeNumbers: ['R577'],
    createdAt: '2026-09-15T01:50:00.000Z',
  });

  const sender = makeSender();
  const collector = createCollector({
    repo: f.repo,
    fetchImpl: (...args) => f.state.fetchImpl(...args),
    sendImpl: sender,
    clock: () => new Date(f.state.now),
    ownerId: 'collector-imm',
    mode: 'resident',
  });

  const stepAndSettle = async () => {
    const res = await collector.step();
    await Promise.all(res.started);
    await collector.step();
  };

  // Baseline: 2 consecutive unavailable samples.
  display = 'unavailable';
  await stepAndSettle();
  f.advance(90000);
  await stepAndSettle();
  assert.equal(sender.sent.length, 0);

  // First available sample -> immediate restock alert without waiting for a second sample!
  f.advance(90000);
  display = 'available';
  await stepAndSettle();
  assert.equal(sender.sent.length, 1, 'sends immediately on 1st available sample');
  assert.equal(sender.sent[0].templateId, 'TPL_RESTOCK_001');

  // Second consecutive available sample -> confirms episode, no duplicate alert.
  f.advance(12000);
  display = 'available';
  await stepAndSettle();
  assert.equal(sender.sent.length, 1);

  // Single-sample unavailable blip -> soldout requires 2 samples, so nothing sent yet.
  f.advance(90000);
  display = 'unavailable';
  await stepAndSettle();
  assert.equal(sender.sent.length, 1, '1-sample unavailable blip must not trigger soldout');

  // Bounces right back to available -> suppressed as blip recovery noise, zero duplicate spam!
  f.advance(12000);
  display = 'available';
  await stepAndSettle();
  assert.equal(sender.sent.length, 1, 'bounce-back after 1-sample blip must not duplicate restock alert');

  // Now confirm a real 2-sample sellout, then restock again -> sends soldout + new restock!
  f.advance(90000);
  display = 'unavailable';
  await stepAndSettle();
  f.advance(12000);
  display = 'unavailable';
  await stepAndSettle();
  assert.equal(sender.sent.length, 2, '2-sample sellout sends soldout alert');
  assert.equal(sender.sent[1].templateId, 'TPL_SOLDOUT_001');

  f.advance(31 * 60000);
  display = 'available';
  await stepAndSettle();
  assert.equal(sender.sent.length, 3, 'restock after confirmed sellout and cooldown sends a fresh immediate restock alert');
  assert.equal(sender.sent[2].templateId, 'TPL_RESTOCK_001');
});

test('collector coverage funnel and admin.capacity report sanitized freshness, coverage and observation counts', async () => {
  const fetchImpl = fakeFetch(() => ({ display: 'unavailable' }));
  const f = createFixture({
    fetchImpl,
    config: {
      collector: { budgetMode: 'continuous', enabled: true, intervalSeconds: 85, maxPartsPerRequest: 8 },
    },
  });

  // Active paid member with 2 stores on 1 SKU -> 2 CN groups / 2 CN unique targets.
  const activeKey = userKeyOf('oACTIVE0000000000000000001');
  f.repo.tables.get(C.users).set(activeKey, {
    _id: activeKey,
    appid: CONSUMER_APPID,
    openid: 'oACTIVE0000000000000000001',
    membership: { plan: 'monthly', expiresAt: '2026-10-15T00:00:00.000Z' },
  });
  await f.repo.saveFollow({
    _id: 'F-ACT-1',
    userKey: activeKey,
    status: 'active',
    partNumber: 'MJYH4CH/A',
    storeNumbers: ['R577', 'R639'],
    createdAt: '2026-09-15T01:00:00.000Z',
  });

  // Two expired-member watches preserved in active status for future renewal.
  const expiredKey = userKeyOf('oEXPIRED000000000000000002');
  f.repo.tables.get(C.users).set(expiredKey, {
    _id: expiredKey,
    appid: CONSUMER_APPID,
    openid: 'oEXPIRED000000000000000002',
    membership: { plan: 'weekly', expiresAt: '2026-09-01T00:00:00.000Z' },
  });
  await f.repo.saveFollow({
    _id: 'F-EXP-1',
    userKey: expiredKey,
    status: 'active',
    partNumber: 'MXXX1CH/A',
    storeNumbers: ['R320'],
    createdAt: '2026-09-01T00:00:00.000Z',
  });
  await f.repo.saveFollow({
    _id: 'F-EXP-2',
    userKey: expiredKey,
    status: 'active',
    partNumber: 'MYYY2CH/A',
    storeNumbers: ['R448'],
    createdAt: '2026-09-01T00:00:00.000Z',
  });

  const collector = createCollector({
    repo: f.repo,
    fetchImpl: (...args) => f.state.fetchImpl(...args),
    clock: () => new Date(f.state.now),
    ownerId: 'private-collector-owner',
    mode: 'resident',
  });

  const stepRes = await collector.step();
  await Promise.all(stepRes.started);
  await collector.publishStatus();

  const status = await f.repo.getCollectorStatus();
  assert.deepEqual(status.coverage, {
    activeFollows: 3,
    retiredFollows: 0,
    memberEligibleFollows: 1,
    inactiveOrExpiredFollows: 2,
    cnGroups: 2,
    cnUniqueTargets: 2,
    regionalTargets: 0,
  });
  assert.equal(status.stats.knownObservations, 2);
  assert.equal(status.stats.unknownObservations, 0);
  assert.deepEqual(status.observationHealth.customerFreshness, {
    thresholdMs: 120000,
    freshGroups: 2,
    staleGroups: 0,
    unknownGroups: 0,
  });

  const capRes = await f.call('admin.capacity', {}, operatorContext());
  assert.equal(capRes.ok, true);
  assert.deepEqual(capRes.data.customerFreshness, {
    thresholdMs: 120000,
    freshGroups: 2,
    staleGroups: 0,
    unknownGroups: 0,
  });
  assert.deepEqual(capRes.data.followCoverage, status.coverage);
  assert.deepEqual(capRes.data.observationCounts, {
    total: 2,
    known: 2,
    unknown: 0,
  });
  assert.equal(JSON.stringify(capRes.data).includes('private-collector-owner'), false);
  assert.equal(JSON.stringify(capRes.data).includes('oACTIVE'), false);
  assert.equal(JSON.stringify(capRes.data).includes('oEXPIRED'), false);
});

test('sharedQueryPickup reuses recent known observations truthfully without fabricating timestamps or duplicate writes', async () => {
  const fetchImpl = fakeFetch(() => ({ display: 'available' }));
  const f = createFixture({
    fetchImpl,
    config: {
      collector: { budgetMode: 'continuous' },
      query: { sharedFreshnessSeconds: 30, upstreamTimeoutMs: 5000 },
    },
  });
  const cfg = mergeConfig(await f.repo.getConfig());

  // Seed fresh observation via manual query at t0.
  const t0 = new Date(f.state.now).toISOString();
  const makeCtx = () => ({
    repo: f.repo,
    config: cfg,
    now: new Date(f.state.now),
    nowIso: new Date(f.state.now).toISOString(),
    clock: () => new Date(f.state.now),
    fetchImpl,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const first = await sharedQueryPickup(makeCtx(), 'R577', 'MJYH4CH/A', Date.now() + 5000);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(first.recorded[0].reused, undefined);
  assert.equal(first.observations[0].observedAt, t0);
  const dayDocBefore = structuredClone([...f.repo.tables.get(C.observationDays)]);
  const eventCountAfterFirst = f.repo.tables.get(C.events).size;

  // Advance 15s (within 30s sharedFreshnessSeconds) -> reuses stored observation with original t0!
  f.advance(15000);
  const second = await sharedQueryPickup(makeCtx(), 'R577', 'MJYH4CH/A', Date.now() + 5000);
  assert.equal(fetchImpl.calls.length, 1, 'no extra upstream request within sharedFreshnessSeconds');
  assert.equal(second.record.shared, true);
  assert.equal(second.recorded[0].reused, true);
  assert.equal(second.observations[0].observedAt, t0, 'preserves genuine observation timestamp instead of faking current time');
  assert.deepEqual([...f.repo.tables.get(C.observationDays)], dayDocBefore);
  assert.equal(f.repo.tables.get(C.events).size, eventCountAfterFirst);
});

test('multi-store manual query across a half-open breaker waits for sibling probe and clears stale 30s target deferrals', async () => {
  const { queryTargetId } = require('../cloudfunctions/gxs_api/lib/repo/query-target');
  const slowFetch = async url => {
    const href = url.href || String(url);
    const storeNumber = new URL(href).searchParams.get('store');
    const part = new URL(href).searchParams.get('parts.0');
    await new Promise(resolve => setTimeout(resolve, 80));
    const body = Buffer.from(JSON.stringify({
      head: { status: '200', data: {} },
      body: {
        stores: [{
          storeNumber,
          storeName: storeNumber === 'R639' ? '珠江新城' : '天环广场',
          partsAvailability: {
            [part]: {
              partNumber: part,
              pickupDisplay: 'available',
              pickupSearchQuote: '今天可取货',
              messageTypes: { regular: { storePickupProductTitle: `商品 ${part}`, storePickupQuote: '今天可取货' } },
            },
          },
        }],
      },
    }));
    return { status: 200, headers: { get: () => null }, body: (async function* () { yield body; })() };
  };

  const f = createFixture({
    fetchImpl: slowFetch,
    config: {
      collector: { budgetMode: 'continuous', enabled: true },
      query: { sharedFreshnessSeconds: 25, maxConcurrentPerUser: 2, maxRequestsPerUserMinute: 20 },
    },
  });
  await f.call('user.bootstrap');
  await f.repo.updateUser(userKeyOf(), {
    membership: { plan: 'annual', expiresAt: '2027-09-15T00:00:00.000Z' },
  });

  // 1) Seed an expired breaker (half-open): multi-store query ['R639', 'R577'] must succeed on BOTH stores in one click!
  f.repo.tables.get(C.config).set('upstream_breaker', {
    _id: 'upstream_breaker',
    generation: 10,
    trips: 1,
    until: f.state.now.getTime() - 60000,
    reason: 'http_541',
    probeId: null,
    probeUntil: null,
  });

  const multiRes = await f.call('query.pickup', {
    queryId: 'q-multistore-halfopen-1',
    partNumber: 'MJYH4CH/A',
    storeNumbers: ['R639', 'R577'],
  });
  assert.equal(multiRes.ok, true);
  assert.equal(multiRes.data.ok, true, 'both stores succeed on first click without 30s upstream_paused');
  assert.deepEqual(multiRes.data.results.map(r => r.status), ['available', 'available']);
  assert.equal(f.repo.tables.get(C.config).get('upstream_breaker').until, null);

  // 2) A leftover 30s upstream_paused target deferral is immediately retired once upstream_breaker is closed.
  const targetId = queryTargetId('R320', 'MXXX1CH/A');
  f.repo.tables.get(C.config).set(targetId, {
    _id: targetId,
    kind: 'query_target',
    ownerId: null,
    leaseUntil: 0,
    reason: 'upstream_paused',
    deferUntil: f.state.now.getTime() + 30000,
  });
  const retiredRes = await f.call('query.pickup', {
    queryId: 'q-stale-deferral-retired-1',
    partNumber: 'MXXX1CH/A',
    storeNumbers: ['R320'],
  });
  assert.equal(retiredRes.ok, true);
  assert.equal(retiredRes.data.ok, true, 'stale 30s target deferral must not block after breaker reopens');
  assert.equal(retiredRes.data.results[0].status, 'available');
});

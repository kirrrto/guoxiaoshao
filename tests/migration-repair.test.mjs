import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runtime } from './helpers/miniprogram-runtime.mjs';
import { createFixture, fakeFetch, userKeyOf, CONSUMER_APPID } from './helpers/fixture.mjs';

const require = createRequire(import.meta.url);
const { createPaymentEntry, TRIGGER_NAME } = require('../cloudfunctions/gxs_api/lib/payment/entry');
const { classifyPaymentError } = require('../cloudfunctions/gxs_api/lib/payment/errors');
const { createVirtualPaymentProvider } = require('../cloudfunctions/gxs_api/lib/payment/virtual-payment');
const { orderKey } = require('../cloudfunctions/gxs_api/lib/payment/service');
const { PROMOTION_ENDS_AT, QUOTE_TTL_MS } = require('../cloudfunctions/gxs_api/lib/payment/plans');
const { COLLECTIONS } = require('../cloudfunctions/gxs_api/lib/collections');

const BASE_TIME = Date.parse('2026-09-15T10:00:00.000Z');
const isoAt = offset => new Date(BASE_TIME + offset).toISOString();
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('unknown stock reason normalization eliminates [object Object] across format, pages, and query service', async t => {
  t.mock.method(Date, 'now', () => BASE_TIME);

  const rtFmt = runtime();
  const fmt = rtFmt.load('utils/format.js');
  assert.equal(fmt.reasonCode({ code: 'upstream_paused', message: 'pause' }), 'upstream_paused');
  assert.equal(fmt.reasonCode({ reason: 'http_error' }), 'http_error');
  assert.equal(fmt.reasonCode({ code: '   ' }), 'upstream_unavailable');
  assert.equal(fmt.reasonCode({}), 'upstream_unavailable');
  assert.equal(fmt.reasonCode('[object Object]'), 'upstream_unavailable');
  assert.equal(fmt.reasonCode(null), null);
  assert.equal(fmt.reasonText({ code: 'upstream_paused' }), '取货数据源暂时限流，查询已暂停，本次未扣次，请稍后重试');
  assert.equal(fmt.reasonText({ reason: 'http_error' }), 'http_error');
  assert.equal(fmt.reasonText({}), '苹果接口暂时不可用，本次未扣次');
  assert.equal(fmt.reasonText('[object Object]'), '苹果接口暂时不可用，本次未扣次');

  // Query page: row.reason objects, empty objects, literal '[object Object]', and top-level reason objects
  let mode = 'rows';
  const rtQuery = runtime(async (action, payload) => {
    if (action === 'user.bootstrap') {
      return {
        identity: { userKey: 'repair:alice' },
        membership: { active: true },
        quota: { balance: 5, queryCost: 1, historyCost: 1, signedInToday: true },
        limits: { queryMaxStores: 3, alternativeMaxColors: 3 },
        followCount: 0,
        collector: { state: 'running' },
        newProductWindows: [],
        features: {},
        serverTime: isoAt(0),
      };
    }
    if (action === 'query.pickup') {
      if (mode === 'denied') return { ok: false, reason: { code: 'upstream_paused', message: 'limit' }, balance: 5, quotaRevision: 1 };
      return {
        ok: true,
        queryId: payload.queryId,
        product: { partNumber: product.partNumber, title: product.title },
        queriedAt: isoAt(0),
        balance: 5,
        quotaRevision: 1,
        results: [
          { storeNumber: stores[0].storeNumber, status: 'unknown', observedAt: isoAt(0), reason: { code: 'upstream_paused', message: 'pause' } },
          { storeNumber: stores[1].storeNumber, status: 'unknown', observedAt: isoAt(0), reason: { reason: 'http_error' } },
          { storeNumber: stores[2].storeNumber, status: 'unknown', observedAt: isoAt(0), reason: {} },
          { storeNumber: stores[3].storeNumber, status: 'unknown', observedAt: isoAt(0), reason: '[object Object]' },
        ],
      };
    }
    return {};
  });
  const catalog = rtQuery.load('utils/store.js').currentCatalog();
  const product = catalog.products.find(p => p.supported && !p.comingSoon && p.targetType !== 'apple_cto');
  const stores = catalog.stores.slice(0, 4);
  const queryPage = rtQuery.instance('pages/query/index.js');
  queryPage.catalog = catalog;
  queryPage.data.ready = true;
  queryPage.selection = { partNumber: product.partNumber, product, storeNumbers: stores.slice(0, 3).map(s => s.storeNumber), stores: stores.slice(0, 3) };
  queryPage.applyBoot(await rtQuery.load('utils/store.js').getBootstrap());
  await queryPage.onQuery();
  assert.deepEqual(
    queryPage.data.result.results.map(r => r.reason),
    ['upstream_paused', 'http_error', 'upstream_unavailable', 'upstream_unavailable'],
  );
  assert.doesNotMatch(JSON.stringify(queryPage.data), /\[object Object\]/);
  mode = 'denied';
  await queryPage.onQuery();
  assert.match(queryPage.data.queryFailureMessage, /取货数据源暂时限流/);
  assert.doesNotMatch(JSON.stringify(queryPage.data), /\[object Object\]/);
  queryPage.onUnload();

  // Markets page & presentation
  const mf = createFixture({ config: { internationalMarkets: { US: true } } });
  const mCatRes = await mf.call('market.catalog', { format: 'compact-v1' });
  const rtMarkets = runtime(async (action, payload) => {
    if (action === 'user.bootstrap') {
      return {
        identity: { userKey: 'repair:mkt' },
        membership: { active: true, planId: 'member_30d', expiresAt: isoAt(30 * 86400000), enhancedExpiresAt: isoAt(30 * 86400000) },
        quota: { balance: 2, queryCost: 1, signedInToday: true, dayKey: '2026-09-15' },
        limits: { maxFollows: 3 },
        serverTime: isoAt(0),
      };
    }
    if (action === 'market.catalog') return mCatRes.data;
    if (action === 'market.pickup') {
      return {
        ok: false,
        market: payload.market,
        queryId: payload.queryId,
        reason: null,
        balance: 2,
        quotaRevision: 1,
        charged: 1,
        refunded: 1,
        results: [{
          market: payload.market,
          partNumber: payload.partNumber,
          storeNumber: payload.storeNumbers[0],
          status: 'unknown',
          reason: { code: 'upstream_paused', message: 'breaker' },
        }],
      };
    }
    return { watches: [], follows: [], notifications: [], items: [] };
  });
  const pres = rtMarkets.load('pages/markets/presentation.js');
  assert.equal(pres.messageKey({ code: 'upstream_paused', message: 'breaker' }), 'busy');
  assert.equal(pres.messageKey({ reason: 'query_refresh_pending' }), 'busy');
  assert.equal(pres.messageKey({}), 'unavailableService');
  const mPage = rtMarkets.instance('pages/markets/index.js');
  await mPage.onLoad({});
  await mPage.onShow();
  await mPage.onQuery();
  assert.equal(mPage.data.queryError, '查询较多，请稍后重试。');
  assert.doesNotMatch(JSON.stringify(mPage.data), /\[object Object\]/);
  mPage.onUnload();

  // History page: object reasons on query and pagination
  let historyStep = 0;
  const rtHistory = runtime(async (action) => {
    if (action === 'user.bootstrap') {
      return {
        identity: { userKey: 'repair:hist' },
        membership: { active: true },
        quota: { balance: 3, queryCost: 1, historyCost: 1, signedInToday: true, tasksDoneToday: [] },
        limits: { queryMaxStores: 3 },
        collector: { state: 'running' },
        serverTime: isoAt(0),
      };
    }
    if (action === 'history.list') {
      historyStep += 1;
      if (historyStep === 1) return { ok: false, reason: { code: 'upstream_paused', message: 'busy' }, balance: 3, quotaRevision: 1 };
      return {
        ok: true,
        dayKey: '2026-09-15',
        product: { partNumber: product.partNumber, title: product.title },
        summary: { available: 0, restocks: 0, recoveries: 0, ended: 0 },
        events: [],
        latest: [{ storeNumber: stores[0].storeNumber, status: 'unavailable', observedAt: isoAt(0), statusSince: isoAt(0) }],
        pagination: { hasMore: true, nextCursor: 'cursor-1', total: 2 },
        balance: 3,
        quotaRevision: 2,
      };
    }
    if (action === 'history.page') {
      return { ok: false, reason: { code: 'upstream_unavailable' } };
    }
    return { recentViews: [] };
  });
  const hCatalog = rtHistory.load('utils/store.js').currentCatalog();
  const hPage = rtHistory.instance('pages/history/index.js');
  hPage.catalog = hCatalog;
  hPage.data.ready = true;
  hPage.selection = { partNumber: product.partNumber, product, storeNumbers: [stores[0].storeNumber], stores: [stores[0]] };
  hPage.applyBoot(await rtHistory.load('utils/store.js').getBootstrap());
  await hPage.onQuery();
  assert.match(hPage.data.queryFailureMessage, /取货数据源暂时限流/);
  assert.doesNotMatch(JSON.stringify(hPage.data), /\[object Object\]/);
  await hPage.onQuery();
  await hPage.onLoadMore();
  assert.match(hPage.data.moreError, /苹果接口暂时不可用/);
  assert.doesNotMatch(JSON.stringify(hPage.data), /\[object Object\]/);
  hPage.onUnload();

  // Backend query service: normalize malformed object/string reasons while retaining { code, message } contract
  const f = createFixture({
    config: { collector: { budgetMode: 'daily' }, query: { sharedFreshnessSeconds: 120 } },
    fetchImpl: fakeFetch({ R577: { error: 'timeout' } }),
    start: '2026-09-15T10:00:00.000Z',
  });
  await f.call('quota.signin');
  await f.call('user.bootstrap');
  const picked = await f.call('query.pickup', { queryId: 'q-backend-norm-1', partNumber: 'MJYH4CH/A', storeNumbers: ['R577'] });
  assert.equal(picked.ok, true);
  assert.equal(picked.data.results[0].status, 'unknown');
  assert.equal(picked.data.results[0].reason.code, 'transport_error');
});

test('server vs client clock skew: slow bootstrap RTT tightening, 5-min fast phone clock, and Beijing day boundary', async t => {
  // Scenario A: phone clock is 10s slow, bootstrap RTT is 4500ms, followed by fast 100ms query.pickup & query.alternatives
  let localNow = BASE_TIME - 10000;
  t.mock.method(Date, 'now', () => localNow);

  const serverBootstrapSample = BASE_TIME;
  const serverQueryTime = BASE_TIME + 4550; // strictly within [S0, S0 + 4500ms] after 4500ms bootstrap + 100ms query
  let chosenProduct;
  let altProduct;
  let stores;
  const rtSlow = runtime(async (action, payload) => {
    if (action === 'user.bootstrap') {
      localNow += 4500;
      return {
        identity: { userKey: 'clock:alice' },
        membership: { active: true },
        quota: { balance: 4, queryCost: 1, signedInToday: true },
        limits: { queryMaxStores: 3, alternativeMaxColors: 3 },
        followCount: 0,
        collector: { state: 'running' },
        newProductWindows: [],
        features: { resultNextAction: true, targetEvidence: true },
        serverTime: new Date(serverBootstrapSample).toISOString(),
      };
    }
    if (action === 'query.pickup') {
      localNow += 100;
      return {
        ok: true,
        queryId: payload.queryId,
        charged: 0,
        member: true,
        product: { partNumber: chosenProduct.partNumber, title: chosenProduct.title },
        queriedAt: new Date(serverQueryTime).toISOString(),
        finishedAt: new Date(serverQueryTime).toISOString(),
        alternativesExpiresAt: new Date(serverQueryTime + 120000).toISOString(),
        balance: 4,
        quotaRevision: 1,
        results: [
          { storeNumber: stores[0].storeNumber, status: 'available', observedAt: new Date(serverQueryTime).toISOString(), statusSince: new Date(serverQueryTime).toISOString() },
        ],
      };
    }
    if (action === 'query.alternatives') {
      return {
        queryId: payload.queryId,
        basePartNumber: chosenProduct.partNumber,
        partNumbers: [altProduct.partNumber],
        storeNumbers: [stores[0].storeNumber],
        readAt: new Date(serverQueryTime).toISOString(),
        expiresAt: new Date(serverQueryTime + 120000).toISOString(),
        results: [
          { partNumber: altProduct.partNumber, storeNumber: stores[0].storeNumber, status: 'available', observedAt: new Date(serverQueryTime).toISOString(), expiresAt: new Date(serverQueryTime + 120000).toISOString() },
        ],
      };
    }
    return {};
  });
  const catalog = rtSlow.load('utils/store.js').currentCatalog();
  const { sameVariant } = rtSlow.load('utils/alternative-rules.js');
  stores = catalog.stores.slice(0, 2);
  for (const base of catalog.products.filter(p => p.supported && !p.comingSoon && p.targetType !== 'apple_cto')) {
    const sibling = catalog.products.find(other => other.partNumber !== base.partNumber && other.supported && sameVariant(base, other));
    if (sibling) {
      chosenProduct = base;
      altProduct = sibling;
      break;
    }
  }
  assert.ok(chosenProduct && altProduct, 'catalog seed must contain at least one same-variant color pair');

  const storeModule = rtSlow.load('utils/store.js');
  const boot = await storeModule.getBootstrap();
  const qPage = rtSlow.instance('pages/query/index.js');
  qPage.catalog = catalog;
  qPage.data.ready = true;
  qPage.visible = true;
  qPage.selection = { partNumber: chosenProduct.partNumber, product: chosenProduct, storeNumbers: [stores[0].storeNumber], stores: [stores[0]] };
  qPage.applyBoot(boot);
  await qPage.onQuery();
  assert.equal(qPage.data.result.results[0].observationState, 'fresh', 'tightened server clock accepts same-server observation despite slow bootstrap RTT');
  assert.equal(qPage.data.result.results[0].pickupReady, true);
  assert.equal(qPage.data.nextAction.action, 'guide');
  assert.match(qPage.data.evidenceCard.time, /最近记录/);
  assert.equal(qPage.data.alternativeCanRead, true);
  qPage.onToggleAlternative({ currentTarget: { dataset: { kind: 'part', value: altProduct.partNumber } } });
  await qPage.onReadAlternatives();
  assert.equal(qPage.data.alternativeMatches.length, 1);
  qPage.onUnload();

  // Scenario B: phone clock is 5 minutes FAST across Midnight Beijing Time (server 23:58, phone 00:03 next day)
  const preMidnight = Date.parse('2026-09-15T15:58:00.000Z');
  const fastNow = preMidnight + 5 * 60 * 1000;
  t.mock.method(Date, 'now', () => fastNow);

  const rtFast = runtime(async action => {
    if (action === 'follow.list') {
      return {
        follows: [{
          followId: 'f-clock-01',
          partNumber: chosenProduct.partNumber,
          productTitle: chosenProduct.title,
          status: 'active',
          stores: [
            // +90s is FUTURE relative to server time (preMidnight), though PAST relative to 5-min-fast phone clock!
            { storeNumber: stores[0].storeNumber, storeName: stores[0].name, city: stores[0].city, status: 'available', observedAt: new Date(preMidnight + 90000).toISOString(), statusSince: new Date(preMidnight + 90000).toISOString() },
          ],
        }],
        limits: { maxFollows: 3, maxStoresPerFollow: 3 },
      };
    }
    if (action === 'history.list') {
      return {
        ok: true,
        dayKey: '2026-09-15',
        product: { partNumber: chosenProduct.partNumber, title: chosenProduct.title },
        summary: { available: 0, restocks: 1, recoveries: 0, ended: 0 },
        events: [{ id: 'ev-1', type: 'restock_confirmed', detectedAt: new Date(preMidnight - 10000).toISOString(), storeNumber: stores[0].storeNumber }],
        latest: [
          { storeNumber: stores[0].storeNumber, status: 'available', observedAt: new Date(preMidnight + 90000).toISOString(), statusSince: new Date(preMidnight + 90000).toISOString() },
          { storeNumber: stores[1].storeNumber, status: 'available', observedAt: new Date(preMidnight - 5000).toISOString(), statusSince: new Date(preMidnight - 5000).toISOString() },
        ],
        pagination: { hasMore: false, nextCursor: null, total: 1 },
        balance: 3,
        quotaRevision: 1,
      };
    }
    return { items: [], recentViews: [] };
  });
  const bootMidnight = {
    identity: { userKey: 'clock:midnight' },
    membership: { active: true },
    quota: { balance: 3, queryCost: 1, historyCost: 1, signedInToday: true, tasksDoneToday: [] },
    limits: { maxFollows: 3, maxStoresPerFollow: 3, queryMaxStores: 3 },
    followCount: 1,
    collector: { state: 'running' },
    newProductWindows: [],
    features: {},
    serverTime: new Date(preMidnight).toISOString(),
  };
  const hPage = rtFast.instance('pages/history/index.js');
  hPage.catalog = catalog;
  hPage.data.ready = true;
  hPage.selection = { partNumber: chosenProduct.partNumber, product: chosenProduct, storeNumbers: [stores[0].storeNumber, stores[1].storeNumber], stores };
  hPage.applyBoot(bootMidnight);
  assert.equal(hPage.data.today, '2026-09-15', 'history page uses calibrated Beijing server date despite 5-min fast phone clock across midnight');
  await hPage.onQuery();
  assert.equal(hPage.data.result.lastHour, 1, 'today matches server Beijing day');
  assert.equal(hPage.data.result.latest[0].timeUncertain, true, 'observation ahead of server time is rejected even when behind phone clock');
  assert.equal(hPage.data.result.latest[0].statusLabel, '观测时间待核对');
  assert.equal(hPage.data.result.latest[1].observationState, 'fresh', 'valid recent server observation stays fresh despite 5-min fast phone clock');
  hPage.onUnload();

  const fPage = rtFast.instance('pages/follow/index.js');
  fPage.catalog = catalog;
  fPage.data.ready = true;
  fPage.visible = true;
  fPage.applyBoot(bootMidnight);
  await fPage.loadFollows();
  assert.equal(fPage.data.follows[0].stores[0].timeUncertain, true, 'follow page honors calibrated server clock');
  assert.equal(fPage.data.follows[0].hasAvailable, false);
  fPage.onUnload();
});

test('expired stock observations (both available and unavailable) downgrade locally at 120001ms with zero extra queries', async t => {
  let localNow = BASE_TIME;
  t.mock.method(Date, 'now', () => localNow);

  let failFollowReads = false;
  const rt = runtime(async (action, payload) => {
    if (action === 'user.bootstrap') {
      if (failFollowReads) throw new Error('offline');
      return {
        identity: { userKey: 'expiry:alice' },
        membership: { active: true },
        quota: { balance: 5, queryCost: 1, signedInToday: true },
        limits: { queryMaxStores: 3, alternativeMaxColors: 3 },
        followCount: 1,
        collector: { state: 'running' },
        newProductWindows: [],
        features: { resultNextAction: true },
        serverTime: isoAt(0),
      };
    }
    if (action === 'query.pickup') {
      return {
        ok: true,
        queryId: payload.queryId,
        product: { partNumber: product.partNumber, title: product.title },
        queriedAt: isoAt(0),
        finishedAt: isoAt(0),
        alternativesExpiresAt: isoAt(120000),
        balance: 5,
        quotaRevision: 1,
        results: [
          { storeNumber: stores[0].storeNumber, status: 'unavailable', observedAt: isoAt(0), statusSince: isoAt(0) },
          { storeNumber: stores[1].storeNumber, status: 'pending', observedAt: isoAt(0), statusSince: isoAt(0) },
        ],
      };
    }
    if (action === 'follow.list') {
      if (failFollowReads) throw new Error('offline');
      return {
        follows: [{
          followId: 'f-expiry-01',
          partNumber: product.partNumber,
          productTitle: product.title,
          status: 'active',
          stores: [
            { storeNumber: stores[0].storeNumber, storeName: stores[0].name, city: stores[0].city, status: 'unavailable', observedAt: isoAt(0), statusSince: isoAt(0) },
          ],
        }],
        limits: { maxFollows: 3, maxStoresPerFollow: 3 },
      };
    }
    return {};
  });
  const catalog = rt.load('utils/store.js').currentCatalog();
  const product = catalog.products.find(p => p.supported && !p.comingSoon && p.targetType !== 'apple_cto');
  const stores = catalog.stores.slice(0, 2);

  const qPage = rt.instance('pages/query/index.js');
  qPage.catalog = catalog;
  qPage.data.ready = true;
  qPage.visible = true;
  qPage.selection = { partNumber: product.partNumber, product, storeNumbers: stores.map(s => s.storeNumber), stores };
  qPage.applyBoot(await rt.load('utils/store.js').getBootstrap());
  await qPage.onQuery();
  assert.deepEqual(qPage.data.result.results.map(r => r.observationState), ['fresh', 'fresh']);
  assert.ok(qPage.pickupExpiryTimer, 'query page must schedule expiry even when rows are unavailable/pending');
  localNow += 120001;
  await rt.nextTimer();
  assert.deepEqual(qPage.data.result.results.map(r => [r.observationState, r.statusLabel]), [['stale', '待更新'], ['stale', '待更新']]);
  assert.match(qPage.data.result.results[0].lastKnownText, /上次有效结果：暂无供应/);
  assert.equal(rt.calls.filter(c => c.action === 'query.pickup').length, 1, 'expiry downgrade makes zero network calls');
  qPage.onUnload();

  localNow = BASE_TIME;
  const fPage = rt.instance('pages/follow/index.js');
  fPage.catalog = catalog;
  fPage.data.ready = true;
  fPage.visible = true;
  fPage.applyBoot({
    identity: { userKey: 'expiry:bob' },
    membership: { active: true },
    quota: { balance: 5, queryCost: 1 },
    limits: { maxFollows: 3, maxStoresPerFollow: 3 },
    collector: { state: 'running' },
    serverTime: isoAt(0),
  });
  await fPage.loadFollows();
  failFollowReads = true;
  assert.equal(fPage.data.follows[0].stores[0].observationState, 'fresh');
  assert.equal(fPage.data.follows[0].stores[0].statusLabel, '暂无供应');
  for (let step = 0; step < 5; step++) {
    localNow += 30000;
    const dueIds = [...rt.timers.keys()];
    for (const id of dueIds) {
      const entry = rt.timers.get(id);
      if (entry) {
        rt.timers.delete(id);
        await entry.fn();
      }
    }
  }
  assert.equal(fPage.data.follows[0].stores[0].observationState, 'stale');
  assert.equal(fPage.data.follows[0].stores[0].statusLabel, '待更新');
  fPage.onUnload();
});

test('payment reconciliation produces sanitized diagnostics without secret leakage and preserves 36 synthetic created orders across full rotation', async () => {
  const f = createFixture({
    start: '2026-09-15T02:00:00.000Z',
    config: {
      notifications: { consumerAppId: CONSUMER_APPID },
      virtualPayment: { enabled: false, offerId: '1450655203', productId: 'vip-week-7', iosEnabled: false },
    },
  });

  const existingExpiry = '2026-10-20T00:00:00.000Z';
  const syntheticSpecs = [
    { planId: 'member_7d', days: 7, amountFen: 700, version: 1, productId: 'vip-week-7', outcome: { errcode: 42001 } },
    { planId: 'member_30d', days: 30, amountFen: 1990, version: 2, productId: 'vip-month-30', outcome: { status: 0 } },
    { planId: 'member_30d', days: 30, amountFen: 1499, version: 3, productId: 'vip-month-30', outcome: { httpStatus: 503 } },
    { planId: 'member_365d', days: 365, amountFen: 12900, version: 4, productId: 'vip-year-365', outcome: { errcode: -1 } },
    { planId: 'member_7d', days: 7, amountFen: 700, version: 1, productId: 'vip-week-7', outcome: { transportError: true } },
    { planId: 'member_365d', days: 365, amountFen: 20000, version: 2, productId: 'vip-year-365', outcome: { status: 1 } },
    { planId: 'member_30d', days: 30, amountFen: 1499, version: 4, productId: 'vip-month-30', outcome: { amountMismatch: true } },
    { planId: 'member_365d', days: 365, amountFen: 12900, version: 3, productId: 'vip-year-365', outcome: { tokenInvalidate: true } },
    { planId: 'member_7d', days: 7, amountFen: 700, version: 1, productId: 'vip-week-7', outcome: { status: 0 } },
    { planId: 'member_30d', days: 30, amountFen: 1499, version: 4, productId: 'vip-month-30', outcome: { rawSecretError: true } },
  ];

  const createdOrders = [];
  const createdAt = '2026-09-14T10:00:00.000Z';
  const quoteExpiresAt = new Date(Date.parse(createdAt) + QUOTE_TTL_MS).toISOString();
  for (let i = 0; i < 36; i++) {
    const spec = syntheticSpecs[i % syntheticSpecs.length];
    const openid = `oSYNTHETIC${String(i).padStart(4, '0')}`;
    const userKey = userKeyOf(openid);
    await f.repo.createUser({
      _id: userKey,
      appid: CONSUMER_APPID,
      openid,
      quota: { balance: 2, revision: 1 },
      membership: { expiresAt: existingExpiry, enhancedExpiresAt: existingExpiry, grantHistory: [{ grantId: `pre-${i}`, days: 30 }] },
    });
    const clientOrderId = `syn-created-${String(i).padStart(2, '0')}`;
    const outTradeNo = orderKey(userKey, clientOrderId);
    const snapshot = spec.version === 1
      ? { version: 1, provider: 'wechat_virtual_payment', appid: CONSUMER_APPID, offerId: '1450655203', productId: spec.productId, priceFen: spec.amountFen, days: spec.days, currency: 'CNY', env: 0, buyQuantity: 1 }
      : spec.version === 2
        ? { version: 2, planId: spec.planId, provider: 'wechat_virtual_payment', appid: CONSUMER_APPID, offerId: '1450655203', productId: spec.productId, priceFen: spec.amountFen, days: spec.days, currency: 'CNY', env: 0, buyQuantity: 1 }
        : spec.version === 3
          ? { version: 3, planId: spec.planId, provider: 'wechat_virtual_payment', appid: CONSUMER_APPID, offerId: '1450655203', productId: spec.productId, priceFen: spec.amountFen, goodsPrice: spec.planId === 'member_30d' ? 3000 : 36000, activitySellingPrice: spec.amountFen, promotionEndsAt: PROMOTION_ENDS_AT, days: spec.days, currency: 'CNY', env: 0, buyQuantity: 1 }
          : { version: 4, planId: spec.planId, provider: 'wechat_virtual_payment', appid: CONSUMER_APPID, offerId: '1450655203', productId: spec.productId, priceFen: spec.amountFen, goodsPrice: spec.amountFen, activitySellingPrice: null, promotionEndsAt: null, days: spec.days, currency: 'CNY', env: 0, buyQuantity: 1 };
    const order = {
      _id: outTradeNo,
      outTradeNo,
      orderId: clientOrderId,
      userKey,
      appid: CONSUMER_APPID,
      openid,
      productId: spec.productId,
      ...(spec.version === 1 ? {} : { planId: spec.planId }),
      type: 'membership_order',
      provider: 'wechat_virtual_payment',
      source: 'virtual_payment',
      amountFen: spec.amountFen,
      days: spec.days,
      paymentSnapshot: snapshot,
      status: 'created',
      createdAt,
      quoteExpiresAt,
      paymentPreparedAt: '2026-09-14T10:01:00.000Z',
      paidAt: null,
      fulfilledAt: null,
      providerStatus: null,
      lastReconciledAt: `1970-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
      providerAcknowledgedAt: null,
    };
    await f.repo.saveOrder(order);
    createdOrders.push({ order, spec, userKey });
  }

  // 37th real paid order queued slightly behind the 36 backlog orders
  const paidOpenid = 'oSYNTHETIC_PAID_37';
  const paidUserKey = userKeyOf(paidOpenid);
  await f.repo.createUser({ _id: paidUserKey, appid: CONSUMER_APPID, openid: paidOpenid, quota: { balance: 0, revision: 0 }, membership: { expiresAt: null } });
  const paidOut = orderKey(paidUserKey, 'syn-paid-37');
  await f.repo.saveOrder({
    _id: paidOut,
    outTradeNo: paidOut,
    orderId: 'syn-paid-37',
    userKey: paidUserKey,
    appid: CONSUMER_APPID,
    openid: paidOpenid,
    productId: 'vip-month-30',
    planId: 'member_30d',
    type: 'membership_order',
    provider: 'wechat_virtual_payment',
    source: 'virtual_payment',
    amountFen: 1499,
    days: 30,
    paymentSnapshot: { version: 4, planId: 'member_30d', provider: 'wechat_virtual_payment', appid: CONSUMER_APPID, offerId: '1450655203', productId: 'vip-month-30', priceFen: 1499, goodsPrice: 1499, activitySellingPrice: null, promotionEndsAt: null, days: 30, currency: 'CNY', env: 0, buyQuantity: 1 },
    status: 'created',
    createdAt,
    quoteExpiresAt,
    paymentPreparedAt: '2026-09-14T10:01:00.000Z',
    paidAt: null,
    fulfilledAt: null,
    providerStatus: null,
    lastReconciledAt: '2026-09-14T00:00:00.000Z',
    providerAcknowledgedAt: null,
  });

  const outcomeByOut = new Map(createdOrders.map(({ order, spec }) => [order.outTradeNo, { outcome: spec.outcome, amountFen: spec.amountFen }]));
  const env = {
    GXS_CONSUMER_APPID: CONSUMER_APPID,
    GXS_CONSUMER_APPSECRET: 'TOP_SECRET_CONSUMER_VALUE',
    GXS_VIRTUAL_PAYMENT_APPKEY: 'TOP_SECRET_APPKEY_VALUE',
    GXS_PAYMENT_CALLBACK_TOKEN: 'CallbackTokenVal',
    GXS_PAYMENT_CALLBACK_AES_KEY: Buffer.alloc(32, 17).toString('base64').slice(0, -1),
    GXS_ENABLE_PAYMENT_RECONCILE: 'true',
  };

  let ackCount = 0;
  let tokenOk = true;
  const logs = [];
  const entry = createPaymentEntry({
    repo: f.repo,
    clock: () => new Date(f.state.now),
    env,
    log: { warn: (...args) => logs.push(args) },
    fetchImpl: async (url, init = {}) => {
      const href = String(url);
      if (href.includes('/cgi-bin/stable_token')) {
        if (!tokenOk) {
          tokenOk = true;
          return jsonResponse({ errcode: 40164, errmsg: 'invalid ip TOP_SECRET_CONSUMER_VALUE' });
        }
        return jsonResponse({ access_token: 'SECRET_ACCESS_TOKEN_DO_NOT_LOG', expires_in: 7200 });
      }
      if (href.includes('/xpay/notify_provide_goods')) {
        ackCount++;
        return new Response('', { status: 200 });
      }
      const body = JSON.parse(init.body);
      if (body.order_id === paidOut) {
        return jsonResponse({
          errcode: 0,
          order: { order_id: paidOut, wx_order_id: 'wx-tx-37', status: 2, order_type: 0, env_type: 1, order_fee: 1499, paid_fee: 1499, left_fee: 1499 },
        });
      }
      const info = outcomeByOut.get(body.order_id);
      const o = info.outcome;
      if (o.tokenInvalidate) {
        tokenOk = false;
        return jsonResponse({ errcode: 42001, errmsg: 'access_token expired TOP_SECRET_APPKEY_VALUE' });
      }
      if (o.errcode !== undefined) return jsonResponse({ errcode: o.errcode, errmsg: `err ${body.order_id} ${body.openid}` });
      if (o.httpStatus) return new Response('bad gateway TOP_SECRET_CONSUMER_VALUE', { status: o.httpStatus });
      if (o.transportError) throw new TypeError(`connect ECONNRESET https://api.weixin.qq.com?access_token=SECRET_NET&appkey=TOP_SECRET_APPKEY_VALUE`);
      if (o.rawSecretError) {
        // Trigger raw Error inside fetch/provider path to test unexpected/transport fallback redaction
        const rawErr = new Error(`https://api.weixin.qq.com?access_token=SECRET_URL_TOKEN&openid=${body.openid}&outTradeNo=${body.order_id}`);
        throw rawErr;
      }
      if (o.amountMismatch) {
        return jsonResponse({
          errcode: 0,
          order: { order_id: body.order_id, wx_order_id: 'wx-tx-bad', status: 2, order_type: 0, env_type: 1, order_fee: 1, paid_fee: 1, left_fee: 1 },
        });
      }
      return jsonResponse({
        errcode: 0,
        order: { order_id: body.order_id, status: o.status, order_type: 0, env_type: 1, order_fee: info.amountFen, paid_fee: 0, left_fee: 0 },
      });
    },
    handleAction: async () => ({ ok: true }),
  });

  // 1) Missing-appkey run verifies configuration diagnostics cleanly before hitting network
  const missingKeyEntry = createPaymentEntry({
    repo: f.repo,
    clock: () => new Date(f.state.now),
    env: { ...env, GXS_VIRTUAL_PAYMENT_APPKEY: '' },
    log: { warn: (...args) => logs.push(args) },
    fetchImpl: async () => { throw new Error('must not hit network when appkey missing'); },
    handleAction: async () => ({}),
  });
  const missingKeyRun = await missingKeyEntry({ Type: 'Timer', TriggerName: TRIGGER_NAME }, {}, { SOURCE: 'wx_trigger' });
  assert.equal(missingKeyRun.scanned, 10);
  assert.equal(missingKeyRun.failed, 10);
  assert.equal(missingKeyRun.diagnostics.byCode.payment_appkey_missing, 10);
  assert.equal(missingKeyRun.diagnostics.byCategory.configuration, 10);

  // Restore initial timestamps for clean 4-round rotation test
  for (let i = 0; i < 36; i++) {
    await f.repo.updateOrder(createdOrders[i].order._id, { lastReconciledAt: `1970-01-01T00:00:${String(i).padStart(2, '0')}.000Z` });
  }
  logs.length = 0;

  const rounds = [];
  for (let round = 0; round < 4; round++) {
    f.advance(5 * 60 * 1000);
    rounds.push(await entry({ Type: 'Timer', TriggerName: TRIGGER_NAME }, {}, { SOURCE: 'wx_trigger' }));
  }
  assert.deepEqual(rounds.map(r => r.scanned), [10, 10, 10, 10]);
  assert.equal((await f.repo.getOrder(paidOut)).status, 'fulfilled', '37th paid order must be reached and fulfilled on 4th rotation');
  assert.equal(ackCount, 1);
  const paidUser = await f.repo.getUser(paidUserKey);
  const paidExpiryAfterFourth = paidUser.membership.expiresAt;
  assert.equal(paidExpiryAfterFourth, new Date(f.state.now.getTime() + 30 * 86400000).toISOString());

  // Repeated 5th timer run must be strictly idempotent (never double-grants 37th order, never promotes any of the 36 created orders)
  await f.repo.updateOrder(paidOut, { lastReconciledAt: '1970-01-01T00:00:00.000Z' });
  f.advance(5 * 60 * 1000);
  const fifth = await entry({ Type: 'Timer', TriggerName: TRIGGER_NAME }, {}, { SOURCE: 'wx_trigger' });
  assert.equal((await f.repo.getUser(paidUserKey)).membership.expiresAt, paidExpiryAfterFourth);
  assert.equal(ackCount, 1, 'already acknowledged order must not call notify_provide_goods again');

  // Verify every single one of the 36 created orders, amounts, snapshots, and existing memberships/history are 100% intact
  for (const item of createdOrders) {
    const saved = await f.repo.getOrder(item.order._id);
    assert.equal(saved.status, 'created');
    assert.equal(saved.amountFen, item.order.amountFen);
    assert.equal(saved.days, item.order.days);
    assert.equal(saved.paymentSnapshot.version, item.order.paymentSnapshot.version);
    assert.equal(saved.fulfilledAt, null);
    assert.equal(saved.paidAt, null);
    assert.notEqual(saved.lastReconciledAt.slice(0, 4), '1970', 'each created order must have rotated its lastReconciledAt');
    const u = await f.repo.getUser(item.userKey);
    assert.equal(u.membership.expiresAt, existingExpiry);
    assert.equal(u.membership.grantHistory.length, 1);
  }

  // Verify rich redacted diagnostics & ZERO secret/URL/PII leakage across all logs + round summaries
  const combinedSerialized = JSON.stringify({ rounds, fifth, logs });
  assert.doesNotMatch(combinedSerialized, /TOP_SECRET|SECRET_ACCESS_TOKEN|SECRET_URL_TOKEN|SECRET_NET|oSYNTHETIC|syn-created|CallbackTokenVal|https:\/\/|err oSYNTHETIC|access_token=/);
  const allDiagnostics = logs.map(args => args[1]).filter(d => d && d.stage === 'scheduled_order');
  assert.ok(allDiagnostics.some(d => d.category === 'upstream_wechat' && d.code === 'payment_wechat_error' && d.wechatCode === 42001 && d.operation === 'query_order'));
  assert.ok(allDiagnostics.some(d => d.category === 'upstream_wechat' && d.code === 'payment_wechat_error' && d.wechatCode === 40164 && d.operation === 'stable_token'));
  assert.ok(allDiagnostics.some(d => d.category === 'upstream_http' && d.code === 'payment_http_error' && d.httpStatus === 503 && d.operation === 'query_order'));
  assert.ok(allDiagnostics.some(d => d.category === 'evidence_conflict' && d.code === 'payment_evidence_mismatch'));
  assert.ok(allDiagnostics.some(d => d.category === 'upstream_network' && d.code === 'payment_transport_error' && d.operation === 'query_order'));
  assert.ok(allDiagnostics.every(d => ['stage', 'category', 'code', 'operation', 'wechatCode', 'httpStatus'].every(k => Object.hasOwn(d, k)) && Object.keys(d).length === 6));

  // Verify direct timeout + raw-unexpected-error classification on real provider
  const timeoutProvider = createVirtualPaymentProvider({
    config: { enabled: true, offerId: '1450655203', productId: 'vip-week-7', priceFen: 700, days: 7 },
    expectedAppid: CONSUMER_APPID,
    env,
    timeoutMs: 15,
    fetchImpl: async url => String(url).includes('stable_token') ? jsonResponse({ access_token: 'tok', expires_in: 7200 }) : new Promise(() => {}),
  });
  await assert.rejects(
    timeoutProvider.queryOrder({ openid: 'oTIMEOUT001', outTradeNo: 'G1234567890123456' }),
    error => {
      assert.deepEqual(classifyPaymentError(error, 'scheduled_order'), {
        stage: 'scheduled_order', category: 'upstream_timeout', code: 'payment_timeout', operation: 'query_order', wechatCode: null, httpStatus: null,
      });
      return true;
    },
  );
  assert.deepEqual(
    classifyPaymentError(new Error('raw-secret-https://wx?access_token=abc&openid=xyz'), 'scheduled_scan'),
    { stage: 'scheduled_scan', category: 'internal', code: 'unexpected_error', operation: null, wechatCode: null, httpStatus: null },
  );
  assert.equal((await f.repo.listOrders(paidUserKey)).length, 1);
  assert.equal(await f.repo.tables.get(COLLECTIONS.users).size, 37);
});

test('prepareSession refreshes near-expiry Bearer token before buy wxApi.login so member.createOrder never overwrites session_key', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { createPreviewTransport, STORAGE_KEY_PREFIX } = req('../miniprogram/utils/preview-server.js');
  const { createPaymentController } = req('../miniprogram/utils/member-payment.js');

  const origin = 'https://flowermean.com';
  const clockMs = 1_760_000_000_000;
  const storage = new Map([[STORAGE_KEY_PREFIX + origin, { token: 'tok-expiring', expiresAt: clockMs + 30_000 }]]);
  const events = [];
  let loginSeq = 0;

  const wx = {
    getDeviceInfo: () => ({ platform: 'android' }),
    canIUse: () => true,
    getStorageSync: k => storage.get(k),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: k => storage.delete(k),
    login(o) {
      loginSeq++;
      const code = loginSeq === 1 ? 'code-gateway-refresh' : 'code-create-order';
      events.push(`wx.login:${loginSeq}:${code}`);
      queueMicrotask(() => o.success({ code }));
    },
    request(o) {
      if (o.url.endsWith('/login')) {
        events.push(`http:/login:${o.data.code}`);
        queueMicrotask(() => o.success({
          statusCode: 200,
          data: { accessToken: 'tok-fresh-900s', tokenType: 'Bearer', expiresIn: 900 },
        }));
      } else {
        events.push(`http:/action:${o.data.action}:${o.header.Authorization}`);
        const data = o.data.action === 'member.createOrder'
          ? { ok: true, order: { orderId: o.data.payload.orderId, status: 'fulfilled', fulfilledAt: '2026-11-28T00:00:00.000Z' }, payment: null, membership: { active: true, remainingMs: 604800000, expiresAt: '2026-12-05T00:00:00.000Z' } }
          : { order: { orderId: o.data.payload.orderId, status: 'fulfilled', fulfilledAt: '2026-11-28T00:00:00.000Z' }, membership: { active: true, remainingMs: 604800000, expiresAt: '2026-12-05T00:00:00.000Z' } };
        queueMicrotask(() => o.success({ statusCode: 200, data: { ok: true, data } }));
      }
      return { abort() {} };
    },
    requestVirtualPayment: () => { throw new Error('cashier unnecessary when createOrder returns fulfilled order'); },
  };

  const transport = createPreviewTransport(wx, origin, () => clockMs);
  const resolved = [];
  const controller = createPaymentController({
    wx,
    prepareSession: () => transport.ensureSession({ minTtlMs: 60000 }),
    call: async (action, payload) => {
      const r = await transport.callPreviewAction({ action, payload }, 12000, action === 'member.checkOrder');
      return r.result.data;
    },
    onUpdate: () => {},
    onResolved: r => resolved.push(r),
  });

  controller.sync({ userKey: 'u-session-test' }, { planId: 'member_7d', productId: 'vip666', priceFen: 700, days: 7, enabled: true, paymentReady: true, iosEnabled: true });
  await controller.show();
  await controller.buy();

  assert.equal(loginSeq, 2);
  assert.deepEqual(events, [
    'wx.login:1:code-gateway-refresh',
    'http:/login:code-gateway-refresh',
    'wx.login:2:code-create-order',
    'http:/action:member.createOrder:Bearer tok-fresh-900s',
    'http:/action:member.checkOrder:Bearer tok-fresh-900s',
  ]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].activated, true);
});

test('POST /payment/callback returns 200 success for encrypted multi-List non-xpay push while rejecting duplicate fields in xpay delivery events', async () => {
  const { createRequire } = await import('node:module');
  const { createCipheriv, createHash } = await import('node:crypto');
  const req = createRequire(import.meta.url);
  const { createPaymentEntry } = req('../cloudfunctions/gxs_api/lib/payment/entry');
  const { createVirtualPaymentProvider } = req('../cloudfunctions/gxs_api/lib/payment/virtual-payment');

  const f = createFixture();
  await f.call('user.bootstrap');
  const token = 'PushCallbackToken01';
  const aes = Buffer.alloc(32, 31).toString('base64').slice(0, -1);
  const env = {
    GXS_CONSUMER_APPID: CONSUMER_APPID,
    GXS_CONSUMER_APPSECRET: 'offline-test-secret',
    GXS_VIRTUAL_PAYMENT_APPKEY: 'offline-app-key',
    GXS_PAYMENT_CALLBACK_TOKEN: token,
    GXS_PAYMENT_CALLBACK_AES_KEY: aes,
    GXS_ENABLE_PAYMENT_RECONCILE: 'true',
  };
  const sha1 = parts => createHash('sha1').update(parts.sort().join('')).digest('hex');
  const encrypt = xml => {
    const key = Buffer.from(`${aes}=`, 'base64');
    const payload = Buffer.from(xml);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(payload.length);
    const raw = Buffer.concat([Buffer.alloc(16, 17), len, payload, Buffer.from(CONSUMER_APPID)]);
    const pad = 32 - raw.length % 32;
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    const enc = Buffer.concat([cipher.update(Buffer.concat([raw, Buffer.alloc(pad, pad)])), cipher.final()]).toString('base64');
    return {
      path: '/payment/callback',
      httpMethod: 'POST',
      queryStringParameters: {
        timestamp: '1790000100',
        nonce: 'n12345',
        encrypt_type: 'aes',
        msg_signature: sha1([token, '1790000100', 'n12345', enc]),
      },
      body: `<xml><Encrypt><![CDATA[${enc}]]></Encrypt></xml>`,
    };
  };

  const logs = [];
  const provider = createVirtualPaymentProvider({
    config: { enabled: false, offerId: '1450655203', productId: 'vip666', priceFen: 700, days: 7 },
    expectedAppid: CONSUMER_APPID,
    env,
    fetchImpl: async () => { throw new Error('unexpected network'); },
  });
  const entry = createPaymentEntry({
    repo: f.repo,
    clock: () => new Date(f.state.now),
    env,
    paymentProvider: provider,
    log: { warn: (...args) => logs.push(args) },
    handleAction: async () => ({ normal: true }),
  });

  const subscribeRes = await entry(encrypt(
    '<xml><ToUserName><![CDATA[gh_test]]></ToUserName><FromUserName><![CDATA[oUSER]]></FromUserName><CreateTime>1790000100</CreateTime><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[subscribe_msg_popup_event]]></Event><SubscribeMsgPopupEvent><List><TemplateId><![CDATA[tpl-1]]></TemplateId><SubscribeStatusString><![CDATA[accept]]></SubscribeStatusString></List><List><TemplateId><![CDATA[tpl-2]]></TemplateId><SubscribeStatusString><![CDATA[reject]]></SubscribeStatusString></List></SubscribeMsgPopupEvent></xml>'
  ));
  assert.equal(subscribeRes.statusCode, 200);
  assert.equal(subscribeRes.body, 'success');

  const dupXpayRes = await entry(encrypt(
    '<xml><ToUserName><![CDATA[gh_test]]></ToUserName><MsgType>event</MsgType><Event>xpay_goods_deliver_notify</Event><OpenId>oTEST_DUP_0001</OpenId><OutTradeNo>G1234567890</OutTradeNo><OutTradeNo>G1234567890</OutTradeNo></xml>'
  ));
  assert.equal(dupXpayRes.statusCode, 403);
  assert.equal(dupXpayRes.body, 'forbidden');
  assert.equal(logs.at(-1)[1].code, 'payment_callback_duplicate_field');
});

test('payment entry exposes native runScheduledReconcile without requiring CloudBase timer headers', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { createPaymentEntry } = req('../cloudfunctions/gxs_api/lib/payment/entry');
  const { createVirtualPaymentProvider } = req('../cloudfunctions/gxs_api/lib/payment/virtual-payment');

  const f = createFixture();
  await f.call('user.bootstrap');
  const provider = createVirtualPaymentProvider({
    config: { enabled: false, offerId: '1450655203', productId: 'vip666', priceFen: 700, days: 7 },
    expectedAppid: CONSUMER_APPID,
    env: { GXS_CONSUMER_APPID: CONSUMER_APPID },
    fetchImpl: async () => { throw new Error('unexpected network'); },
  });
  const entry = createPaymentEntry({
    repo: f.repo,
    clock: () => new Date(f.state.now),
    env: { GXS_CONSUMER_APPID: CONSUMER_APPID, GXS_CONSUMER_APPSECRET: 's', GXS_VIRTUAL_PAYMENT_APPKEY: 'k', GXS_PAYMENT_CALLBACK_TOKEN: 'Tok123', GXS_ENABLE_PAYMENT_RECONCILE: 'true' },
    paymentProvider: provider,
    handleAction: async () => ({ normal: true }),
  });

  const spoofingBlocked = await entry({ Type: 'Timer', TriggerName: 'gxs-payment-reconcile-five-minutes' });
  assert.deepEqual(spoofingBlocked, { ok: false, reason: 'timer_only' });

  const nativeResult = await entry.runScheduledReconcile();
  assert.equal(nativeResult.ok, true);
  assert.equal(nativeResult.state, 'completed');
});

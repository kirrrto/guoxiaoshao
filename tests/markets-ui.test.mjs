import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { runtime } from './helpers/miniprogram-runtime.mjs';
import { createFixture, userKeyOf } from './helpers/fixture.mjs';
import { marketMembership } from './helpers/market-membership.mjs';
const require = createRequire(import.meta.url);
const { MARKETS } = require('../cloudfunctions/gxs_api/lib/markets');
const { localTime } = require('../miniprogram/pages/markets/presentation');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tap = dataset => ({ currentTarget: { dataset } });
async function setup(extra = {}, options = {}, seed = {}) {
  const state = { owner: 'Alice', member: true, rows: [], enabled: true, ...seed };
  const handlers = {
    'user.bootstrap': () => ({ identity: { userKey: state.owner }, membership: { active: state.member, planId: state.planId || 'member_30d' }, quota: { balance: state.balance ?? 3, queryCost: 1, revision: 1 },
      notifications: { enabled: true, senderReady: true, templateIds: { restock: 'chinese' } }, subscriptions: {}, settings: {} }),
    'market.catalog': () => ({ markets: MARKETS.map(m => ({ ...m, enabled: state.enabled, monitorEnabled: state.enabled,
      memberQueryAvailable: state.memberQueryAvailable,
      notificationsEnabled: state.enabled, notificationsEnabledEn: false })) }),
    'market.follows': () => ({ follows: state.rows, watchRegistrationOpen: true, monitoring: { JP: true, TW: true, HK: true, US: true }, notifications: { JP: true, TW: true, HK: true, US: true } }),
    'market.pickup': p => receipt(p),
    ...extra,
  };
  const rt = runtime((action, payload) => { assert.ok(handlers[action], action); return handlers[action](payload, state); });
  const page = rt.instance('pages/markets/index.js');
  page.onLoad(options);
  await page.onShow();
  return { rt, page, state, handlers };
}
function receipt(p, overrides = {}) {
  return { ok: true, market: p.market, queryId: p.queryId, charged: 0, refunded: 0, balance: 3, quotaRevision: 1,
    results: [{ market: p.market, partNumber: p.partNumber, storeNumber: p.storeNumbers[0], status: 'available', observedAt: new Date().toISOString() }], ...overrides };
}

test('regional page loads directory on demand and maps model/finish/storage/store to exact local SKU', async () => {
  const { page, rt } = await setup();
  assert.deepEqual(Array.from(page.data.sites, s => s.code), ['US','HK','TW','JP']);
  assert.equal(page.data.market, 'US');
  assert.ok(page.data.models.includes('iPhone 18 Pro') && page.data.models.includes('iPhone 18 Pro Max'));
  assert.equal(rt.calls.find(call => call.action === 'market.catalog').payload.format, 'compact-v1');
  page.onMarket(tap({ market: 'TW' }));
  page.onChoice({ ...tap({ field: 'model' }), detail: { value: page.data.models.indexOf('iPhone 18 Pro Max') } });
  page.onChoice({ ...tap({ field: 'color' }), detail: { value: '2' } });
  const chosen = page.data.capacities.at(-1);
  page.onCapacity(tap({ id: chosen.id }));
  page.onChoice({ ...tap({ field: 'store' }), detail: { value: '1' } });
  const { model, capacity, color } = page.data.product;
  assert.ok(MARKETS[1].products.some(p => p.partNumber === chosen.id && p.model === model && p.color === color && p.capacity === capacity));
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 0);
  await page.onQuery();
  const call = rt.calls.find(c => c.action === 'market.pickup');
  assert.equal(call.payload.partNumber, chosen.id);
  assert.equal(call.payload.market, 'TW');
  assert.equal(call.payload.storeNumbers[0], MARKETS[1].stores[1].storeNumber);
  assert.equal(call.payload.expectedUserKey, 'Alice'); assert.equal(call.payload.maxCost, 0);
  assert.equal(page.data.receipt.status, '可自提');
  rt.load('utils/language.js').setLanguage('en'); assert.equal(page.data.receipt.status, 'Available for pickup');
  assert.equal(rt.storage.get('gxs_markets_region_v1'), 'TW');
  assert.equal(rt.storage.get('gxs_ui_language_v1'), 'en');
  page.onUnload();
  const returning = rt.instance('pages/markets/index.js');
  returning.onLoad(); await returning.onShow();
  assert.equal(returning.data.market, 'TW');
  assert.deepEqual(Array.from(returning.data.sites, s => s.label), ['US','Hong Kong','Taiwan','Japan']);
  returning.onUnload();
  const linkedSite = MARKETS.find(s => s.code === 'JP');
  const linked = rt.instance('pages/markets/index.js');
  linked.onLoad({ market: 'JP', partNumber: linkedSite.products[0].partNumber, storeNumber: linkedSite.stores.at(-1).storeNumber });
  await linked.onShow();
  assert.equal(linked.data.market, 'JP');
  assert.equal(linked.store, linkedSite.stores.at(-1).storeNumber);
  assert.equal(rt.storage.get('gxs_markets_region_v1'), 'TW');
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 1);
  linked.onUnload();
});

test('public selection works before the account returns; an earlier link cannot replace the user’s choice', async () => {
  const boot = deferred(), rt = runtime(async (action, payload) => {
    if (action === 'user.bootstrap') return boot.promise;
    if (action === 'market.catalog') return { markets: MARKETS.map(site => ({ ...site, enabled: true })) };
    if (action === 'market.follows') return { follows: [] };
    assert.fail(action + ' should not run while selecting');
  });
  const page = rt.instance('pages/markets/index.js');
  const jp = MARKETS.find(site => site.code === 'JP');
  page.onLoad({ market: 'JP', partNumber: jp.products[0].partNumber, storeNumber: jp.stores[0].storeNumber, eid: 'old-alert' });
  assert.equal(page.launchTarget.eid, 'old-alert');
  const loaded = page.onShow();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.loading, false);
  assert.ok(page.data.product && page.data.store);
  assert.equal(page.data.accountReady, false);
  assert.equal(page.data.canQuery, false);
  assert.equal(page.data.watchEnabled, false);
  assert.equal(page.data.showSignin, false);
  page.onMarket(tap({ market: 'TW' }));
  page.onCapacity(tap({ id: page.data.capacities.at(-1).id }));
  const selected = page.targetKey();
  await Promise.all([page.onQuery(), page.onWatch(), page.onSignin()]);
  assert.deepEqual(rt.calls.map(call => call.action).sort(), ['market.catalog', 'user.bootstrap']);
  boot.resolve({ identity: {userKey:'Alice'}, membership:{active:true,planId:'member_30d'}, quota:{balance:2,revision:1} });
  await loaded;
  assert.equal(page.targetKey(), selected);
  assert.equal(page.data.market, 'TW');
  assert.equal(page.data.canQuery, true);
  assert.equal(rt.calls.some(call => call.action === 'notify.detail'), false);
  page.onUnload();
});

test('a slow local region preference neither blocks selectors nor overrides an edit in the default region', async () => {
  const boot = deferred();
  let readPreference;
  const rt = runtime(async action => {
    if (action === 'user.bootstrap') return boot.promise;
    if (action === 'market.catalog') return { markets: MARKETS.map(site => ({ ...site, enabled: true })) };
    if (action === 'market.follows') return { follows: [] };
    assert.fail(action);
  });
  rt.wx.getStorage = options => {
    if (options.key === 'gxs_markets_region_v1') readPreference = options;
    else options.fail();
  };
  const page = rt.instance('pages/markets/index.js');
  page.onLoad(); const loaded = page.onShow();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(readPreference && !page.data.loading && page.data.product);
  const part = page.data.capacities.at(-1).id;
  page.onCapacity(tap({ id: part }));
  readPreference.success({ data: 'JP' });
  boot.resolve({ identity:{userKey:'Alice'}, membership:{active:true}, quota:{balance:2,revision:1} });
  await loaded;
  assert.equal(page.data.market, 'US');
  assert.equal(page.data.product.id, part);
  page.onUnload();
});

test('a failed region refresh preserves only a verified owner’s historical receipt; recovery never upgrades the observation', async () => {
  const { page, handlers, rt, state } = await setup();
  await page.onQuery();
  const time = page.data.receipt.time, selected = page.targetKey(), serve = handlers['market.catalog'];
  handlers['market.catalog'] = () => { throw Error('network unavailable'); };
  await page.onPullDownRefresh();
  assert.ok(page.data.catalogError && page.data.product && page.data.store);
  assert.equal(page.targetKey(), selected);
  assert.equal(page.data.receipt.time, time);
  assert.equal(page.data.receipt.previous, true);
  assert.equal(page.data.receipt.tone, 'muted');
  assert.equal(page.data.canQuery, false);
  assert.equal(page.data.watchEnabled, false);
  assert.equal(page.data.showSignin, false);
  const requests = rt.calls.length;
  await Promise.all([page.onQuery(), page.onSignin(), page.onWatch(), page.loadWatches()]);
  assert.equal(rt.calls.length, requests);
  handlers['market.catalog'] = serve;
  await page.onNetworkRestored();
  assert.ok(!page.data.catalogError && page.data.canQuery);
  assert.equal(page.data.receipt.previous, true);
  assert.equal(page.data.receipt.time, time);
  state.owner = 'Bob';
  rt.load('utils/store.js').resetSession();
  handlers['market.catalog'] = () => { throw Error('network unavailable'); };
  await page.onPullDownRefresh();
  assert.equal(page.data.receipt, null);
  assert.equal(page.data.billingText, '');
  assert.equal(page.targetKey(), selected);
  page.onUnload();
});

test('a pickup already in flight across a failed catalog refresh stays historical even after recovery', async () => {
  const pending = deferred();
  const { page, handlers } = await setup({ 'market.pickup': async payload => {
    const response = receipt(payload);
    await pending.promise;
    return response;
  } });
  const lookup = page.onQuery();
  const serve = handlers['market.catalog'];
  handlers['market.catalog'] = () => { throw Error('network unavailable'); };
  await page.onPullDownRefresh();
  handlers['market.catalog'] = serve;
  await page.onNetworkRestored();
  pending.resolve();
  await lookup;
  assert.equal(page.data.receipt.previous, true);
  assert.equal(page.data.receipt.tone, 'muted');
  page.onUnload();
});

test('changing region and returning while waiting suppresses older receipts; does not spend twice', async () => {
  const q = deferred(), { page, rt } = await setup({ 'market.pickup': async p => { await q.promise; return receipt(p); } });
  const original = page.data.market;
  const call = page.onQuery(); await page.onQuery();
  page.onMarket(tap({ market: 'HK' }));
  assert.equal(page.data.canQuery, false);
  assert.equal(page.data.queryLabel, '上一笔查询中…');
  await page.onQuery();
  page.onMarket(tap({ market: original }));
  q.resolve(); await call;
  assert.equal(page.data.canQuery, true);
  assert.equal(page.data.receipt, null);
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 1);
});
test('the editor, receipt and saved watch share exact local artwork; a late image failure stays with that finish', async () => {
  const { page, rt } = await setup({
    'market.watch': (p,s) => { const follow = { ...p, followId: 'image-watch', status: 'active' }; s.rows.push(follow); return { follow }; },
  });
  function selectModelFinish(model, finish) {
    page.onChoice({ ...tap({field:'model'}), detail:{value:page.data.models.indexOf(model)} });
    page.onChoice({ ...tap({field:'color'}), detail:{value:page.data.colors.findIndex(row=>row.id===finish)} });
  }
  selectModelFinish('iPhone 18 Pro','黑色');
  const { imageDisplayUrl: black } = page.data.product;
  assert.match(black, /^\/images\/products\/.+-card\.png$/);
  await page.onWatch(); assert.equal(page.data.watchRows[0].imageDisplayUrl, black);
  page.onCapacity(tap({ id: page.data.capacities[1].id }));
  assert.equal(page.data.product.imageDisplayUrl, black);
  selectModelFinish('iPhone 18 Pro','银色');
  const otherFinish = page.data.product.imageDisplayUrl;
  assert.ok(otherFinish && otherFinish !== black);
  page.onProductImageError(tap({ src: black }));
  assert.equal(page.data.product.imageDisplayUrl, otherFinish);
  assert.equal(page.data.watchRows[0].imageDisplayUrl, '');
  rt.load('utils/language.js').setLanguage('en'); page.onMarket(tap({ market: 'TW' })); selectModelFinish('iPhone 18 Pro','黑色');
  assert.equal(page.data.product.imageDisplayUrl, '');
  assert.ok(page.data.product.label && page.data.canQuery);
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 0);
  await page.onQuery(); assert.equal(page.data.receipt.status, 'Available for pickup');
  selectModelFinish('iPhone 18 Pro Max','黑色');
  assert.ok(page.data.product.imageDisplayUrl && page.data.product.imageDisplayUrl !== black);
});
test('uncertain request retains its ID across markets and can settle after rollout closes', async () => {
  let first = true;
  const { page, rt, state } = await setup({ 'market.pickup': p => {
    if (first) { first = false; throw Object.assign(Error(), { code: 'call_failed' }); }
    return receipt(p, { charged: 1, refunded: 1, replayed: true });
  } }, {}, { member: false, memberQueryAvailable: true });
  const original = page.data.market;
  await page.onQuery();
  assert.equal(page.data.queryLabel, '核对上次查询');
  page.onMarket(tap({ market: 'TW' })); page.onMarket(tap({ market: original }));
  state.enabled = false; await page.onPullDownRefresh();
  assert.equal(page.data.enabled, false); assert.ok(page.data.canQuery);
  assert.equal(page.data.queryPassRequired, false, 'a pending receipt can be recovered even after public access closes');
  await page.onQuery();
  const attempts = rt.calls.filter(c => c.action === 'market.pickup');
  assert.equal(attempts[0].payload.queryId, attempts[1].payload.queryId);
  assert.equal(page.data.billingText, '本次未扣次');
  assert.equal(page.data.receipt.previous, true);
  assert.equal(page.data.canQuery, false);
});
test('unknown, old and invalid observations never become a fresh availability claim', async () => {
  let sequence = 0;
  const { page } = await setup({ 'market.pickup': p => {
    const result = receipt(p); sequence++;
    if (sequence === 1) result.results[0].observedAt = new Date(Date.now() - 600000).toISOString();
    if (sequence === 2) { result.ok = false; result.reason = 'upstream_unavailable'; result.results[0].status = 'unknown'; }
    if (sequence === 3) result.results[0].market = 'TW';
    if (sequence === 4) result.results[0].observedAt = new Date(Date.now() + 600000).toISOString();
    return result;
  } });
  for (let i = 1; i <= 4; i++) { await page.onQuery(); assert.equal(page.data.receipt.previous, true); if (i > 1) assert.ok(page.data.queryError); }
  assert.equal(localTime('2026-11-23T15:10:00Z', 'Asia/Tokyo'), '2026-11-24 00:10:00 UTC+9');
  assert.equal(localTime('2026-11-23T15:10:00Z', 'Asia/Taipei'), '2026-11-23 23:10:00 UTC+8');
});
test('member can watch before querying and independently pause, resume or remove with confirmation', async () => {
  const { page, rt } = await setup({
    'market.watch': (p,s) => { const follow = { ...p, followId: 'f1', status:'active', savedStatus:'active' }; s.rows.push(follow); return {follow}; },
    'market.watchStatus': (p,s) => { const f = s.rows[0]; f.savedStatus = f.status = p.status; return {follow:f}; },
  });
  rt.load('utils/language.js').setLanguage('en'); await page.onWatch();
  assert.equal(page.data.watchRows.length,1); assert.equal(page.data.targetLanguage,'English');
  assert.equal(page.data.watchService,'English WeChat alerts are not yet available.');
  assert.equal(page.data.alertTemplate,'');
  await page.onWatchStatus(tap({ id:'f1', status:'paused' })); assert.equal(page.data.watchRows[0].status, 'Paused');
  await page.onWatchStatus(tap({ id:'f1', status:'active' })); assert.equal(page.data.watchRows[0].status, 'Watch enabled');
  page.onWatchStatus(tap({ id:'f1', status:'removed' }));
  assert.equal(rt.messages.at(-1).title,'Remove this watch?');
  rt.messages.at(-1).success({confirm:false}); assert.equal(page.data.watchRows.length,1);
  assert.equal(rt.calls.filter(c => c.action==='market.pickup').length,0);
});
test('an older API without account-level permissions cannot enable new checks in a closed region', async () => {
  const { page, rt, state } = await setup({}, {}, {enabled:false});
  assert.equal(page.data.canQuery,false); await page.onQuery(); assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length,0);
  state.enabled = true; await page.onPullDownRefresh(); await page.onQuery();
  assert.ok(page.data.receipt);
  page.onHide(); state.owner='Bob'; rt.load('utils/store.js').resetSession(); await page.onShow();
  assert.equal(page.data.receipt,null); assert.equal(page.owner,'Bob');
});

test('free and weekly customers can inspect the regional query requirement in either language without spending or searching', async () => {
  for (const [lang, member] of [['zh-CN', false], ['en', true]]) {
    const { page, rt } = await setup({}, {}, { enabled: false, memberQueryAvailable: true, member, planId: 'member_7d', balance: 4 });
    rt.load('utils/language.js').setLanguage(lang);
    const destinations = [];
    rt.wx.switchTab = options => { destinations.push(options.url); options.success({}); options.complete({}); };
    const reads = rt.calls.length;
    for (const site of MARKETS) {
      page.onMarket(tap({ market: site.code }));
      assert.equal(page.data.queryPassRequired, true);
      assert.equal(page.data.canQuery, false);
      await page.onQuery();
      page.onQueryPassInfo();
      const modal = rt.messages.at(-1);
      assert.match(modal.content, lang === 'en' ? /monthly.*annual/i : /月卡.*年卡/);
      modal.success({ confirm: false, cancel: true });
      modal.complete?.({});
    }
    assert.deepEqual(destinations, []);
    page.onQueryPassInfo();
    const accepted = rt.messages.at(-1);
    accepted.success({ confirm: true });
    accepted.complete?.({});
    assert.deepEqual(destinations, ['/pages/mine/index']);
    assert.equal(rt.app.globalData.pendingMineSection, 'membership-card');
    assert.equal(rt.calls.length, reads);
    assert.equal(rt.app.globalData.bootstrap.quota.balance, 4);
    page.onUnload();
  }
});

test('only a supported product in a verified members-only region shows the query membership prompt', async () => {
  const { page, rt, state, handlers } = await setup({}, {}, { enabled: false, member: false });
  const noPrompt = () => {
    assert.equal(page.data.queryPassRequired, false);
    const messages = rt.messages.length;
    page.onQueryPassInfo();
    assert.equal(rt.messages.length, messages);
  };
  noPrompt();
  state.memberQueryAvailable = false;
  await page.onPullDownRefresh();
  noPrompt();
  state.memberQueryAvailable = true;
  await page.onPullDownRefresh();
  assert.equal(page.data.queryPassRequired, true);
  page.onQueryPassInfo();
  const modal = rt.messages.at(-1);
  state.enabled = true;
  await page.onPullDownRefresh();
  noPrompt();
  modal.success({ confirm: true });
  modal.complete?.({});
  assert.notEqual(rt.app.globalData.pendingMineSection, 'membership-card');
  state.enabled = false;
  await page.onPullDownRefresh();
  page.setData({ networkOffline: true });
  page.paint();
  noPrompt();
  page.setData({ networkOffline: false });
  page.paint();
  assert.equal(page.data.categories.some(row => ['watch', 'vision'].includes(row.id)), false);
  const bootstrap = handlers['user.bootstrap'];
  const expiry = new Date(Date.now() + 86400000).toISOString();
  handlers['user.bootstrap'] = (payload, account) => ({
    ...bootstrap(payload, account),
    membership: { active: true, planId: 'member_30d', expiresAt: expiry, enhancedExpiresAt: expiry },
  });
  await page.onPullDownRefresh();
  assert.equal(page.data.canQuery, false, 'a directory capability never authorizes a customer');
  noPrompt(); // The customer already holds a pass; missing account permissions need a retry.
  handlers['user.bootstrap'] = () => { throw Error('account unavailable'); };
  await page.onPullDownRefresh();
  assert.equal(page.data.accountError, true);
  noPrompt();
  assert.equal(rt.calls.some(call => call.action === 'market.pickup'), false);
  page.onUnload();
});

test('a private Taiwan preview stays scoped to the verified tester account', async () => {
  const { page, rt, state } = await setup({
    'user.bootstrap': (_, s) => ({
      identity: { userKey: s.owner }, membership: { active: true, isTester: s.owner === 'Alice' },
      ...(s.owner === 'Alice' ? { regionalQueryPreview: ['JP', 'TW', 'HK', 'US'] } : {}),
      quota: { balance: 0, revision: 1 }, notifications: {}, subscriptions: {}, settings: {},
    }),
  }, { market: 'TW', partNumber: 'MJY04ZP/A', storeNumber: 'R694' }, { enabled: false });
  assert.equal(page.data.enabled, true);
  assert.equal(page.data.canQuery, true);
  assert.equal(page.data.watchEnabled, true);
  assert.equal(page.data.alertTemplate, '');
  await page.onQuery();
  const { market, partNumber, storeNumbers, maxCost } = rt.calls.find(x => x.action === 'market.pickup').payload;
  assert.deepEqual([market, partNumber, ...storeNumbers, maxCost], ['TW', 'MJY04ZP/A', 'R694', 0]);
  assert.ok(page.data.receipt);
  page.onHide(); state.owner = 'Bob'; rt.load('utils/store.js').resetSession(); await page.onShow();
  assert.equal(page.data.receipt, null);
  assert.equal(page.data.enabled, false);
  assert.equal(page.data.watchEnabled, false);
  await page.onQuery();
  assert.equal(rt.calls.filter(x => x.action === 'market.pickup').length, 1);
});
test('monthly and annual customers manually check all three regions through the page while public checks and monitoring are closed', async () => {
  for (const planId of ['member_30d', 'member_365d']) {
    const expiry = new Date(Date.now() + 86400000).toISOString();
    const { page, rt } = await setup({ 'user.bootstrap': () => ({
      identity: { userKey: 'Alice' }, serverTime: new Date().toISOString(),
      membership: { active: true, planId, expiresAt: expiry, enhancedExpiresAt: expiry, annualExpiresAt: planId === 'member_365d' ? expiry : null },
      regionalMemberQueryMarkets: ['JP', 'TW', 'HK', 'US'], quota: { balance: 0, revision: 1 }, notifications: {}, subscriptions: {},
    }) }, {}, { enabled: false, memberQueryAvailable: true });
    const calls = () => rt.calls.filter(row => row.action === 'market.pickup');
    for (const [index, site] of MARKETS.entries()) {
      page.onMarket(tap({ market: site.code }));
      assert.equal(calls().length, index);
      assert.equal(page.data.enabled, true);
      assert.equal(page.data.canQuery, true);
      assert.equal(page.data.queryPassRequired, false);
      assert.equal(page.data.costText, '会员查询不扣次');
      assert.equal(page.data.watchEnabled, true);
      assert.equal(page.data.alertTemplate, '');
      await page.onQuery();
      assert.equal(calls().length, index + 1);
      assert.deepEqual(calls().at(-1).payload.storeNumbers, [page.data.store.id]);
      assert.equal(calls().at(-1).payload.market, site.code);
      assert.equal(calls().at(-1).payload.maxCost, 0);
      assert.equal(page.data.receipt.status, '可自提');
    }
    assert.equal(rt.calls.some(row => ['market.watch', 'notify.recordSubscription', 'quota.signin'].includes(row.action)), false);
    page.onUnload();
  }
});

test('a slow bootstrap cannot hide a charged regional receipt or its notification', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-20T00:00:00Z') });
  const site = MARKETS[1], product = site.products[0], store = site.stores[0];
  let offset = 0;
  const observedAt = () => new Date(Date.now() + offset).toISOString();
  const { page, rt } = await setup({
    'user.bootstrap': () => {
      const serverTime = new Date().toISOString();
      t.mock.timers.tick(7000);
      return { identity: { userKey: 'Alice' }, serverTime, membership: { active: false },
        quota: { balance: 1, revision: 1 }, notifications: {}, subscriptions: {} };
    },
    'market.pickup': p => receipt(p, { charged: 1, balance: 0, quotaRevision: 2, results: [{
      market: p.market, partNumber: p.partNumber, storeNumber: p.storeNumbers[0], status: 'available', observedAt: observedAt(),
    }] }),
    'notify.detail': () => ({ notification: { market: site.code, storeNumber: store.storeNumber, partNumber: product.partNumber,
      detectedAt: observedAt(), eventId: 'alert1' } }),
    'notify.open': () => ({}),
  }, { eid: 'alert1', market: site.code, partNumber: product.partNumber, storeNumber: store.storeNumber });
  const openedAlert = Boolean(page.data.alertTime);
  await page.onQuery();
  assert.deepEqual({ openedAlert, status: page.data.receipt?.status, balance: rt.app.globalData.bootstrap.quota.balance },
    { openedAlert: true, status: '可自提', balance: 0 });
  assert.equal(page.data.receipt.previous, false);
  assert.equal(rt.calls.filter(call => call.action === 'market.pickup').length, 1);
  offset = 600000;
  await page.openAlert('alert1');
  assert.equal(page.data.alertMissing, true);
  page.onUnload();
});

test('a paid grant is scoped to its regions, account and server-time expiry, including an uncertain in-flight result', async t => {
  const now = Date.parse('2027-01-02T00:00:00Z'), serverNow = now + 3600000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const expires = new Date(serverNow + 500).toISOString(), gate = deferred();
  const { page, rt, state } = await setup({
    'user.bootstrap': (_, s) => ({
      identity: { userKey: s.owner }, serverTime: new Date(serverNow + Date.now() - now).toISOString(),
      membership: { active: true, planId: s.planId, expiresAt: new Date(serverNow + 86400000).toISOString(), enhancedExpiresAt: expires },
      regionalMemberQueryMarkets: ['TW'], quota: { balance: 0 }, notifications: {}, subscriptions: {},
    }),
    'market.pickup': async p => { await gate.promise; return receipt(p); },
  }, {}, { planId: 'member_30d', enabled: false });
  assert.equal(page.data.canQuery, false);
  page.onMarket(tap({ market: 'TW' }));
  assert.equal(page.data.canQuery, true);
  const running = page.onQuery();
  t.mock.timers.tick(500); gate.resolve(); await running;
  assert.equal(page.data.enabled, false);
  assert.equal(page.data.receipt, null);
  await page.onQuery();
  assert.equal(rt.calls.filter(row => row.action === 'market.pickup').length, 1);
  rt.load('utils/store.js').resetSession(); page.paint();
  assert.equal(page.data.accountReady, false);
  page.onHide(); state.owner = 'Bob'; state.planId = 'member_7d'; await page.onShow();
  assert.equal(page.data.enabled, false);
  assert.equal(page.data.receipt, null);
  page.onUnload();
});
test('notification destination uses only authorized exact detail and never queries or debits on open', async () => {
  const n = { market:'TW', partNumber: MARKETS[1].products[5].partNumber, storeNumber:'R713', eventId:'alert1', detectedAt:new Date().toISOString() };
  let cleared = false;
  const { page, rt } = await setup({ 'notify.detail': () => { if (cleared) throw Error('expired'); return { notification:n }; }, 'notify.open':()=>({}) },
    {market:'JP',partNumber:MARKETS[0].products[0].partNumber,storeNumber:'R128',eid:'alert1'});
  assert.equal(page.market,'TW'); assert.equal(page.part, n.partNumber); assert.equal(page.data.store.id,'R713');
  assert.ok(page.data.alertTime); assert.equal(page.data.receipt,null);
  page.onHide(); cleared = true; await page.onShow(); assert.ok(page.data.alertMissing); assert.equal(page.data.alertTime,'');
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length,0);
});

test('English watches request only English when that template and sender are ready', async () => {
  const { page, state, handlers, rt } = await setup({
    'notify.recordSubscription': p => ({ accepted:Object.keys(p.results).filter(id=>p.results[id]==='accept'), subscriptions:{enId:{credits:3}} }),
  });
  const baseCatalog=handlers['market.catalog'], baseBoot=handlers['user.bootstrap'];
  handlers['market.catalog'] = () => ({markets:baseCatalog().markets.map(m=>({...m,notificationsEnabledEn:true}))});
  handlers['user.bootstrap'] = () => {
    const boot=baseBoot();
    boot.notifications.templateIds.restockEn='enId';
    boot.subscriptions={enId:{credits:2},chinese:{credits:33}};
    return boot;
  };
  state.rows=[{followId:'watch-en',market:page.data.market,partNumber:page.part,storeNumbers:[page.store],language:'en',status:'active'}];
  await page.onPullDownRefresh(); assert.equal(page.data.alertTemplate,'enId'); assert.match(page.data.creditText,/2$/);
  const requests=[];
  rt.wx.requestSubscribeMessage = ({tmplIds, success}) => {requests.push(Array.from(tmplIds));success({[tmplIds[0]]:'accept'});};
  const accountReads = rt.calls.filter(c => c.action === 'user.bootstrap').length;
  await page.onAuthorize();
  assert.equal(rt.calls.filter(c => c.action === 'user.bootstrap').length, accountReads);
  assert.match(page.data.creditText, /3$/);
  assert.deepEqual(requests,[['enId']]);
  assert.equal(page.data.watchMessage,'');
  assert.deepEqual(Object.keys(rt.calls.find(c=>c.action==='notify.recordSubscription').payload.results),['enId']);
});

test('market flags and membership are independent: browse a closed market and watch before a standalone query', async () => {
  const { page, state, handlers, rt }=await setup();
  const base=handlers['market.catalog'];
  handlers['market.catalog']=()=>({markets:base().markets.map(m=>({...m,enabled:false,monitorEnabled:true}))});
  await page.onPullDownRefresh();
  assert.equal(page.data.enabled,false);
  assert.equal(page.data.watchEnabled,true);
  state.member=false;await page.onPullDownRefresh();
  assert.equal(page.data.watchEnabled,false); assert.equal(page.data.membershipLink,true);
  await page.onWatch();assert.equal(rt.calls.filter(c=>c.action==='market.watch').length,0);
});

test('monthly and annual members can save, pause, and resume across three closed sites without a pickup or alert request', async () => {
  for (const planId of ['member_30d', 'member_365d']) {
    const { page, rt } = await setup({
      'market.watch': (p, s) => {
        const follow = { ...p, followId: p.market, status: 'active', savedStatus: 'active' };
        s.rows.push(follow);
        return { follow };
      },
      'market.watchStatus': (p, s) => {
        const follow = s.rows.find(row => row.followId === p.followId);
        follow.status = follow.savedStatus = p.status;
        return { follow };
      },
    }, {}, { planId, enabled: false });
    for (const site of MARKETS) {
      page.onMarket(tap({ market: site.code }));
      assert.equal(page.data.canQuery, false);
      assert.equal(page.data.watchEnabled, true);
      assert.equal(page.data.watchService, '可先保存关注，本站尚未开启自动监测。');
      await page.onWatch();
      assert.equal(page.data.targetWatch.status, '已保存关注，本站尚未开启自动监测');
      assert.equal(page.data.watchEnabled, false);
      await page.onAuthorize();
      assert.equal(page.data.alertTemplate, '');
      await page.onWatchStatus(tap({ id: site.code, status: 'paused' }));
      assert.equal(page.data.targetWatch.status, '已暂停');
      await page.onWatchStatus(tap({ id: site.code, status: 'active' }));
      assert.equal(page.data.targetWatch.status, '已保存关注，本站尚未开启自动监测');
    }
    assert.equal(rt.calls.filter(c => c.action === 'market.watch').length, 4);
    assert.equal(rt.calls.filter(c => c.action === 'market.pickup' || c.action === 'notify.recordSubscription').length, 0);
    rt.load('utils/language.js').setLanguage('en'); assert.equal(page.data.targetWatch.status, 'Watch saved. Monitoring is not active in this region.');
  }
});

test('closed regions disclose the monitoring limit before purchase and keep legacy API saves gated', async () => {
  const { page, state, rt, handlers } = await setup({}, {}, { enabled: false, planId: 'member_7d' });
  assert.equal(page.data.membershipLink, true);
  assert.equal(page.data.watchEnabled, false);
  assert.equal(page.data.watchService, '月卡、年卡可先保存关注。本站尚未开启自动监测。');
  await page.onWatch();
  assert.equal(rt.calls.some(call => call.action === 'market.watch'), false);
  state.planId = 'member_365d';
  handlers['market.follows'] = () => ({ follows: [] });
  await page.onPullDownRefresh();
  assert.equal(page.data.watchEnabled, false);
  await page.onWatch(); assert.equal(rt.calls.some(call => call.action === 'market.watch'), false);
  state.enabled = true; await page.onPullDownRefresh(); assert.ok(page.data.watchEnabled);
});

test('a failed watch read offers a retry and a lost save response is reconciled from the exact saved watch', async () => {
  let offline = true;
  const { page, rt } = await setup({
    'market.follows': (_, s) => {
      if (offline) throw Error('offline');
      return { follows: s.rows, watchRegistrationOpen: true };
    },
    'market.watch': (p, s) => {
      s.rows.push({ ...p, followId: 'saved-tw', status: 'active' });
      throw Error('response lost');
    },
  }, { market: 'TW' }, { enabled: false });
  assert.equal(page.data.watchLoaded, false);
  assert.equal(page.data.watchEnabled, false);
  assert.equal(page.data.watchError, '暂时无法读取关注，请刷新重试。');
  offline = false;
  await page.loadWatches();
  assert.equal(page.data.watchEnabled, true);
  await page.onWatch();
  assert.equal(page.data.targetWatch.id, 'saved-tw');
  assert.equal(page.data.watchService, '已保存关注，本站尚未开启自动监测');
  assert.equal(page.data.watchMessage, '');
  await page.onWatch();
  assert.equal(rt.calls.filter(c => c.action === 'market.watch').length, 1);
});

test('the membership card reads committed slots when switching away during a regional save or removal, including a lost reply', async () => {
  const cloud = createFixture({ start: new Date().toISOString() });
  await cloud.call('user.bootstrap');
  await cloud.repo.updateUser(userKeyOf(), { membership: marketMembership(cloud.state.now, 'member_30d') });
  let hold, loseReply = false;
  const rt = runtime(async (action, payload) => {
    if (hold && ['market.watch', 'market.watchStatus'].includes(action)) await hold.promise;
    const result = await cloud.call(action, payload);
    assert.ok(result.ok, JSON.stringify(result.error));
    if (loseReply && action === 'market.watch') throw Object.assign(Error('response lost'), { code: 'call_failed' });
    return result.data;
  });
  const page = rt.instance('pages/markets/index.js');
  page.onLoad(); await page.onShow();
  const mine = rt.instance('pages/mine/index.js'); await mine.onLoad(); mine.onHide();
  assert.equal(mine.data.boot.followCount, 0);
  const reads = () => rt.calls.filter(row => row.action === 'user.bootstrap').length;
  const before = reads();
  hold = deferred(); loseReply = true;
  const saving = page.onWatch(); page.onHide();
  const entering = mine.onShow();
  hold.resolve(); await Promise.all([saving, entering]);
  assert.equal(mine.data.boot.followCount, 1);
  assert.equal(reads(), before + 1);
  mine.onHide(); loseReply = false; hold = null;
  await page.onShow();
  const id = page.data.targetWatch.id;
  await page.onWatchStatus(tap({ id, status: 'paused' }));
  await page.onWatchStatus(tap({ id, status: 'active' }));
  page.onChoice({ ...tap({ field: 'store' }), detail: { value: 1 } });
  await page.onWatch();
  await mine.onShow();
  assert.equal(mine.data.boot.followCount, 1);
  assert.equal(reads(), before + 1, 'pause, resume and adding another store use the same slot');
  mine.onHide(); hold = deferred();
  const removal = page.writeWatch('market.watchStatus', { followId: id, status: 'removed' });
  page.onHide(); page.onUnload();
  const back = mine.onShow();
  hold.resolve(); await Promise.all([removal, back]);
  assert.equal(mine.data.boot.followCount, 0);
  assert.equal(reads(), before + 2);
});

test('refused writes keep the confirmed account count; a late regional receipt cannot invalidate the next account', async () => {
  let refused = true;
  const hold = deferred();
  const { page, rt, state } = await setup({
    'market.watch': async () => {
      if (refused) throw Object.assign(Error('limit'), { code: 'too_many_follows' });
      await hold.promise;
      return { follow: { followId: 'alice-watch' } };
    },
  }, {}, { enabled: false });
  const store = rt.load('utils/store.js');
  const alice = await store.getBootstrap();
  await page.onWatch();
  assert.strictEqual(await store.getBootstrap(), alice);
  refused = false;
  const saving = page.onWatch();
  page.onHide();
  state.owner = 'Bob'; store.resetSession(); await page.onShow();
  const bob = await store.getBootstrap({ afterFollowWrites: true });
  assert.equal(bob.identity.userKey, 'Bob');
  hold.resolve(); await saving;
  assert.strictEqual(await store.getBootstrap(), bob);
});

test('a late receipt for a different WeChat user cannot update a watch or debit display', async () => {
  const pending=deferred();
  const {page,state,rt}=await setup({'market.pickup':async p=>{await pending.promise;return receipt(p,{balance:0,quotaRevision:10});}});
  const request=page.onQuery();page.onHide();state.owner='Bob';rt.load('utils/store.js').resetSession();
  await page.onShow();pending.resolve();await request;
  assert.equal(page.owner,'Bob');assert.equal(page.data.receipt,null);assert.equal(page.data.billingText,'');
  assert.equal(rt.app.globalData.bootstrap.quota.balance,3);
});

test('regional labels and the current station cadence follow the selected market and page language', async () => {
  const { page, state, handlers, rt } = await setup();
  const catalog = handlers['market.catalog'];
  handlers['market.catalog'] = () => ({ markets: catalog().markets.map(row => ({...row, monitorStale:false,
    monitorIntervalMs: row.code === 'JP' ? 120000 : 60000 })) });
  state.rows = ['JP','TW'].map(code => {
    const site=MARKETS.find(m=>m.code===code);
    page.onMarket(tap({market:code}));
    return {followId:code,market:code,partNumber:page.part,storeNumbers:[site.stores[0].storeNumber],language:'zh-CN',status:'active'};
  });
  page.onMarket(tap({market:'JP'}));
  await page.onPullDownRefresh();
  assert.equal(page.data.c.title,'其他站点');assert.equal(page.data.c.sites,'选择地区');
  assert.match(page.data.watchService,/2 分钟/);rt.load('utils/language.js').setLanguage('en');assert.equal(page.data.c.title,'Regional stores');
  assert.match(page.data.watchService,/2 minutes/);page.onMarket(tap({market:'TW'}));assert.equal(page.data.watchService,'');
  handlers['market.catalog'] = () => ({markets:catalog().markets.map(m=>({...m,monitorStale:true,monitorIntervalMs:180000}))});
  await page.onPullDownRefresh();assert.match(page.data.watchService,/unconfirmed/);assert.doesNotMatch(page.data.watchService,/minutes/);
});

test('release access starts at local midnight and uses plan ID instead of remaining days', () => {
  const { regionalAccess } = require('../miniprogram/pages/markets/presentation');
  for (const site of MARKETS) {
    const p = site.products[0], unlock = Date.parse(p.freeQueryStartsAt);
    assert.equal(localTime(p.freeQueryStartsAt,site.timeZone).slice(11,19),'00:00:00');
    for (const [plan,eligible,canWatch] of [['member_7d',true,false], ['member_30d',true,true], ['member_365d',true,true], ['trial',false,false], ['gift',false,false]]) {
      const account = { active:true, planId:plan, expiresAt:new Date(unlock+1000).toISOString() };
      const before = regionalAccess(account,p,unlock-1), after = regionalAccess(account,p,unlock);
      assert.equal(before.launchRestricted,!eligible,plan);
      assert.equal(before.canWatch,canWatch,plan);
      assert.equal(after.launchRestricted,false,plan);
      assert.equal(after.member,true,plan);
      assert.equal(regionalAccess(account,p,unlock+1000).member,false,plan);
      assert.equal(regionalAccess(account,{},unlock).launchRestricted,!eligible,plan);
    }
    assert.equal(regionalAccess({active:false,planId:'member_365d'},p,unlock-1).launchRestricted,true);
  }
});

test('US credit query and opening date follow the selected store at the same instant', async () => {
  const { page, rt } = await setup({ 'user.bootstrap': () => ({
    identity: { userKey: 'Alice' }, membership: { active: false }, quota: { balance: 1, revision: 1 },
    serverTime: '2026-10-18T08:00:00.000Z',
  }) }, { market: 'US', partNumber: 'MJQ34LL/A', storeNumber: 'R073' });
  assert.equal(page.data.canQuery, false, 'Hawaii is still on October 17');
  assert.match(page.data.launchNotice, /2026-10-18/);
  await page.onQuery();
  assert.equal(rt.calls.filter(call => call.action === 'market.pickup').length, 0);
  const areaIndex = page.data.areas.findIndex(row => row.firstStoreId === 'R102');
  page.onChoice({ ...tap({ field: 'area' }), detail: { value: areaIndex } });
  assert.equal(page.data.store.id, 'R102');
  assert.equal(page.data.canQuery, true, 'Delaware has reached October 18');
  assert.equal(page.data.launchNotice, '');
  await page.onQuery();
  assert.equal(rt.calls.find(call => call.action === 'market.pickup').payload.storeNumbers[0], 'R102');
});

test('regional check-in uses the shared daily quota, renders the account-confirmed balance and blocks double taps', async () => {
  const wait=deferred();
  const {page,rt}=await setup({
    'quota.signin': async p => { assert.equal(p.expectedUserKey,'Alice'); await wait.promise; return {granted:1,quota:{ balance:1, revision:2, queryCost:4, signedInToday:true }}; },
  },{}, {member:false,balance:0});
  assert.equal(page.data.signinPrimary,true); assert.equal(page.data.canQuery,false);
  const a=page.onSignin(); await page.onSignin(); await page.onQuery();
  assert.equal(rt.calls.filter(c=>c.action==='quota.signin').length,1);
  assert.equal(rt.calls.filter(c=>c.action==='market.pickup').length,0);
  wait.resolve();await a;
  assert.equal(page.data.signinMessage,'今天已签到');assert.equal(page.data.canQuery,true);
  assert.equal(page.data.showSignin,false);assert.equal(page.data.maxCost,1);
  assert.equal(rt.app.globalData.bootstrap.quota.balance,1);
  rt.load('utils/language.js').setLanguage('en');assert.equal(page.data.signinMessage,'Already checked in today');
  await page.onQuery();assert.equal(rt.calls.find(c=>c.action==='market.pickup').payload.maxCost,1);
});

test('a weekly member can check a launch but can only pause or delete a previously saved regional watch', async () => {
  const {page,state,handlers,rt}=await setup({}, {}, { planId:'member_7d', memberQueryAvailable:true });
  page.onMarket(tap({market:'JP'}));
  const fixture=handlers['market.catalog'];
  handlers['market.catalog']=()=>({markets:fixture().markets.map(m=>({...m,products:m.products.map(p=>({...p, freeQueryStartsAt:'2099-12-01T15:00:00Z'}))}))});
  const query=page.payload(); state.rows=[{...query, followId:'old',status:'plan_required',savedStatus:'paused'}];
  await page.onPullDownRefresh(); assert.equal(page.data.canQuery,true);assert.equal(page.data.watchEnabled,false);
  assert.equal(page.data.watchRows[0].canResume,false);
  await page.onWatchStatus(tap({id:'old',status:'active'}));assert.equal(rt.calls.some(c=>c.action==='market.watchStatus'),false);
  state.planId='gift';await page.onPullDownRefresh(); assert.equal(page.data.canQuery,false);
  assert.equal(page.data.queryPassRequired,false);
  assert.match(page.data.launchNotice,/2099-12-02/);assert.match(page.data.launchNotice,/周卡、月卡或年卡/);
  await page.onQuery();assert.equal(rt.calls.some(c=>c.action==='market.pickup'),false);
});

test('an interrupted regional check-in can be retried for the same account and responses never cross accounts', async () => {
  const wait=deferred();
  const {page,rt,state,handlers}=await setup({'quota.signin': async()=>{throw Error('offline');}}, {}, {member:false,balance:0});
  await page.onSignin();assert.equal(page.data.showSignin,true);assert.match(page.data.signinMessage,/尚未确认/);
  handlers['quota.signin']=async()=>{await wait.promise; return {granted:1,quota:{balance:1,revision:2,queryCost:1,signedInToday:true}};};
  const pending=page.onSignin(); page.onHide(); state.owner='Bob'; rt.load('utils/store.js').resetSession(); await page.onShow();
  wait.resolve();await pending;
  assert.equal(page.data.signinMessage,'');assert.equal(rt.app.globalData.bootstrap.quota.balance,0);
});

test('optional regional check-in owner is verified before rewarding; old clients share the same daily ledger', async () => {
  const f=createFixture();
  const wrong=await f.call('quota.signin',{expectedUserKey:userKeyOf('someone-else')});assert.equal(wrong.error.code,'signin_account_changed');
  const current=await f.call('quota.signin',{expectedUserKey:userKeyOf()});assert.equal(current.data.granted,1);
  const old=await f.call('quota.signin');assert.equal(old.data.granted,0);assert.equal(old.data.reason,'already_signed_in');
});

test('mixed categories keep regional IDs and real variants while reference-only rows are filtered out of regional shelves', async () => {
  const base = MARKETS[0];
  const products = [
    ...base.products.filter(row => !row.category || row.category === 'iphone'),
    {category:'mac',model:'Mac 测试机型',modelEn:'Mac test model',partNumber:'LOCAL-A',configuration:'16GB 内存',configurationEn:'16GB memory',freeQueryStartsAt:'2026-01-01T00:00:00Z'},
    {category:'mac',model:'Mac 测试机型',modelEn:'Mac test model',partNumber:'LOCAL-B',configuration:'24GB 内存',configurationEn:'24GB memory',freeQueryStartsAt:'2026-01-01T00:00:00Z'},
    {category:'watch',model:'Apple Watch Ultra',id:'reference/watch-ultra',title:'Apple Watch Ultra',querySupported:false,monitorSupported:false,reason:'case_and_band'},
    ...Array.from({length:700},(_,i)=>({category:'airpods',model:'Model '+Math.floor(i/10),partNumber:'P'+i,configuration:'Version '+i,freeQueryStartsAt:'2026-01-01T00:00:00Z'})),
  ];
  const { page,rt } = await setup({'market.catalog':()=>({markets:[{...base,products,enabled:true,monitorEnabled:true}]})});
  const choice=(field,value)=>page.onChoice({...tap({field}),detail:{value}});
  const chooseCategory=code=>choice('category',page.data.categories.findIndex(row=>row.id===code));
  assert.equal(page.data.categories.some(row => row.id === 'watch'), false);
  chooseCategory('mac');assert.equal(page.data.product.modelLabel,'Mac 测试机型');assert.equal(page.data.colors.length,0);assert.equal(page.data.capacities.length,0);
  assert.deepEqual(Array.from(page.data.variants,x=>x.id),['LOCAL-A','LOCAL-B']);
  choice('variant',1);assert.equal(page.data.product.id,'LOCAL-B');rt.load('utils/language.js').setLanguage('en');
  assert.equal(page.data.variants[1].label,'24GB memory');
  assert.equal(page.data.modelLabels[page.data.modelIndex],'Mac test model');assert.equal(page.data.product.modelLabel,'Mac test model');
  await page.onQuery();assert.equal(rt.calls.find(c=>c.action==='market.pickup').payload.partNumber,'LOCAL-B');
  chooseCategory('airpods');assert.equal(page.data.variants.length,10);assert.equal(page.data.models.length,70);
  assert.equal(page.data.products,undefined);
  assert.ok(JSON.stringify({...page.data,ui:undefined}).length < JSON.stringify(products).length/3);
});

test('an open regional page refreshes account rights once at the Beijing day boundary without a manual stock check', async t => {
  const dayStart='2028-01-05T15:59:59.990Z', nextDay='2028-01-05T16:00:01Z';
  t.mock.timers.enable({ apis:['Date'], now:Date.parse(dayStart) });
  let after=false;
  const { page,rt }=await setup({
    'user.bootstrap':()=>({identity:{userKey:'Alice'},serverTime:after?nextDay:dayStart,membership:{active:false},
      quota:{balance:0,revision:after?2:1,dayKey:after?'2028-01-06':'2028-01-05',signedInToday:!after},notifications:{},subscriptions:{}}),
  });
  assert.equal(page.data.showSignin,false);
  const upcoming=rt.timers.get(page.expiryTimer);assert.ok(upcoming && upcoming.ms<=12);
  after=true;t.mock.timers.tick(20);await upcoming.fn();
  assert.equal(page.data.showSignin,true);assert.equal(rt.calls.filter(c=>c.action==='market.catalog').length,1);
  assert.equal(rt.calls.filter(c=>c.action==='user.bootstrap').length,2);assert.equal(rt.calls.filter(c=>c.action==='market.pickup').length,0);
});

test('a cached annual or monthly pass cannot allow regional watches after its enhanced rights expire', () => {
  const { regionalAccess }=require('../miniprogram/pages/markets/presentation');
  const product={freeQueryStartsAt:'2030-01-01T00:00:00Z'};
  const membership={active:true,planId:'member_365d',annualExpiresAt:'2028-01-01T00:00:00Z',enhancedExpiresAt:'2028-03-01T00:00:00Z',expiresAt:'2028-04-01T00:00:00Z'};
  assert.equal(regionalAccess(membership,product,Date.parse('2028-02-01T00:00:00Z')).canWatch,true);
  const next=regionalAccess(membership,product,Date.parse(membership.enhancedExpiresAt));
  assert.ok(next.member);assert.equal(next.canWatch,false);assert.equal(next.launchRestricted,true);
});

test('regional return visits reuse static options, refresh station state and recover from a mismatched or failed response', async () => {
  const server = createFixture({ config: { internationalMarkets: { JP: true }, internationalMonitoring: { JP: true } } });
  const serve = async payload => (await server.call('market.catalog', payload)).data;
  const { page, rt, state, handlers } = await setup({ 'market.catalog': serve }, { market: 'JP' });
  const catalogCalls = () => rt.calls.filter(c => c.action === 'market.catalog').map(c => c.payload);
  const first = page.site(), firstOptions = page.optionsFor(first, 'en'), version = page.catalogVersion;
  assert.equal(catalogCalls().length, 1);
  assert.equal(catalogCalls()[0].ifVersion, undefined);
  await server.repo.saveConfig({ internationalMarkets: { JP: false }, internationalMonitoring: { JP: false } });
  const transmitted = [];
  const setData = page.setData.bind(page);
  page.setData = (patch, callback) => { transmitted.push(...Object.keys(patch)); setData(patch, callback); };
  await page.onPullDownRefresh();
  for (const field of ['sites', 'product', 'store', 'areas', 'stores', 'categories', 'variants']) {
    assert.equal(transmitted.includes(field), false, field + ' already reached the render layer');
  }
  assert.equal(catalogCalls()[1].ifVersion, version);
  assert.equal(page.site().products, first.products);
  assert.equal(page.site().stores, first.stores);
  assert.equal(page.site().enabled, false);
  assert.equal(page.site().monitorEnabled, false);
  assert.equal(page.optionsFor(page.site(), 'en'), firstOptions);
  rt.load('utils/language.js').setLanguage('en');
  assert.ok(page.data.product.label);
  state.owner = 'Bob'; state.member = false;
  rt.load('utils/store.js').resetSession();
  await page.onPullDownRefresh();
  assert.equal(page.owner, 'Bob');
  assert.equal(page.data.canQuery, false);
  assert.equal(page.data.watchEnabled, false);
  // If a proxy sends a delta for the wrong data, recover with one foreground full read.
  handlers['market.catalog'] = async payload => payload.ifVersion
    ? { format: 'compact-v1', version: 'different-directory', unchanged: true, markets: [] } : serve(payload);
  await page.onPullDownRefresh();
  assert.deepEqual(catalogCalls().slice(-2).map(p => p.ifVersion), [version, undefined]);
  assert.notEqual(page.site().products, first.products);
  assert.equal(page.catalogVersion, version);
  // A failed refresh closes actions but keeps the verified directory version for recovery.
  handlers['market.catalog'] = () => { throw Error('catalog unavailable'); };
  await page.onPullDownRefresh();
  assert.ok(page.data.catalogError);
  assert.equal(page.data.canQuery, false);
  handlers['market.catalog'] = async () => {
    const legacy = await serve({ format: 'compact-v1' });
    delete legacy.version;
    return legacy;
  };
  await page.onNetworkRestored();
  assert.equal(catalogCalls().at(-1).ifVersion, version);
  assert.ok(page.data.product && !page.data.catalogError);
  await page.onPullDownRefresh();
  assert.equal(catalogCalls().at(-1).ifVersion, undefined);
  assert.equal(rt.calls.some(c => ['market.pickup', 'market.watch'].includes(c.action)), false);
});

test('every published regional configuration is reachable and distinguishable in both languages through the real compact directory', async () => {
  const server = createFixture();
  const { page, rt } = await setup({
    'market.catalog': async payload => {
      const result = await server.call('market.catalog',payload);
      assert.equal(result.ok,true);
      assert.equal(result.data.format,'compact-v1');
      return {...result.data, markets:result.data.markets.map(site=>({...site,enabled:true,monitorEnabled:true}))};
    },
  });
  const choose = (field,value) => page.onChoice({ ...tap({field}),detail:{value} });
  const assertDistinct = options => assert.equal(new Set(options).size, options.length, options.join(' | '));
  const lookup = (options,id) => {
    const index=options.findIndex(row=>row.id===id);
    assert.notEqual(index,-1,id);
    return index;
  };
  for (const lang of ['zh-CN','en']) {
    if (page.data.lang !== lang) rt.load('utils/language.js').setLanguage(lang);
    for (const site of MARKETS) {
      page.onMarket(tap({market:site.code}));
      assert.equal(page.data.categories.length,5);
      for (const raw of site.products) {
        if (page.data.product.category!==raw.category) choose('category',lookup(page.data.categories,raw.category));
        if (page.data.product.model!==raw.model) {
          const index=page.data.models.indexOf(raw.model);
          assert.notEqual(index,-1,raw.model);
          choose('model',index);
        }
        if (page.data.product.color!==(raw.color||'')) choose('color',lookup(page.data.colors,raw.color||''));
        if (page.data.product.capacity!==(raw.capacity||'')) {
          const capacity=page.data.capacities.find(row=>row.label===(raw.capacity || page.data.c.noCapacity));
          assert.ok(capacity,raw.id);
          page.onCapacity(tap({id:capacity.id}));
        }
        const { variants, modelLabels, models, colors }=page.data;
        assertDistinct(variants.map(row=>row.label));
        assertDistinct(modelLabels);assertDistinct(colors.map(row=>row.label));
        const index=lookup(variants,raw.id);
        if(page.data.product.id!==raw.id) choose('variant',index);
        const {product}=page.data;
        assert.equal(product.id,raw.id);
        assert.equal(product.label,lang==='en'?raw.titleEn:raw.title);
        assert.equal(modelLabels[models.indexOf(raw.model)],lang==='en'?(raw.modelEn||raw.model):raw.model);
        assert.equal(page.payload().partNumber,raw.partNumber||'');
        assert.equal(page.data.canQuery,raw.querySupported);
        assert.equal(page.data.watchEnabled,raw.monitorSupported);
      }
    }
  }
  assert.equal(rt.calls.filter(call=>['market.pickup','market.watch'].includes(call.action)).length,0);
});

test('returning across a high-tier expiry refreshes the cached account even when the device clock lags', async t => {
  const localNow=Date.parse('2027-01-02T00:00:00Z'), serverNow=localNow+3600000;
  t.mock.timers.enable({apis:['Date'],now:localNow});
  let monthly=true;
  const {page,rt}=await setup({'user.bootstrap':()=>({
    identity:{userKey:'Alice'},serverTime:new Date(monthly?serverNow:serverNow+1000).toISOString(),
    membership:{active:true,planId:monthly?'member_30d':'member_7d',enhancedExpiresAt:monthly?new Date(serverNow+200).toISOString():null,
      expiresAt:new Date(serverNow+86400000).toISOString()},quota:{balance:2,revision:1},notifications:{},subscriptions:{},
  })});
  assert.equal(page.data.watchEnabled,true);
  page.onHide();t.mock.timers.tick(1000);monthly=false;await page.onShow();
  assert.equal(page.data.watchEnabled,false);assert.equal(page.data.membershipLink,true);
  assert.equal(rt.calls.filter(call=>call.action==='user.bootstrap').length,2);
  assert.equal(rt.calls.filter(call=>call.action==='market.catalog').length,1);
});

test('switching Japan–Hong Kong keeps the verified iPad configuration, resets the local store and clears the earlier receipt without spending', async () => {
  const [jp,,hk]=MARKETS;
  const target=jp.products.find(p=>p.category==='ipad'&&p.model.includes('Pro')&&p.color&&p.capacity&&p.partNumber);
  const hongKong=hk.products.find(p=>p.category===target.category&&p.model===target.model&&p.titleEn===target.titleEn);
  assert.ok(hongKong?.partNumber); assert.notEqual(hongKong.partNumber,target.partNumber);
  const {page,rt}=await setup({}, {market:'JP',partNumber:target.partNumber,storeNumber:jp.stores.at(-1).storeNumber});
  await page.onQuery(); assert.ok(page.data.receipt);assert.ok(page.data.billingText);
  page.onMarket(tap({market:'HK'}));
  assert.equal(page.part,hongKong.partNumber);assert.equal(page.store,hk.stores[0].storeNumber);
  assert.equal(page.data.receipt,null);assert.equal(page.data.billingText,'');assert.equal(page.data.selectionNotice,'');
  rt.load('utils/language.js').setLanguage('en');page.onMarket(tap({market:'JP'}));
  assert.equal(page.part,target.partNumber);assert.equal(page.store,jp.stores[0].storeNumber);
  assert.equal(rt.calls.filter(call=>call.action==='market.pickup').length,1);
  assert.equal(rt.calls.filter(call=>call.action==='market.watch').length,0);
});

test('a region with different or ambiguous Mac options retains the model or category and shows the local specifications; explicit deep links take priority', async () => {
  const [jp,tw,hk]=MARKETS;
  const base={category:'mac',model:'Mac mini',artworkPart:'MU9D3CH/A',capacity:'512GB',title:'Mac mini',freeQueryStartsAt:'2026-01-01T00:00:00Z'};
  const row=(partNumber,titleEn,extra={})=>({...base,partNumber,titleEn,title:titleEn,...extra});
  const markets=[
    {...jp,products:[row('J','Mac mini · 16GB memory')]},
    {...tw,products:[row('T1','Mac mini · 24GB memory'),row('T2','Mac mini · 32GB memory')]},
    {...hk,products:[row('H1','Mac Studio · 32GB memory',{model:'Mac Studio'})]},
  ].map(site=>({...site,enabled:true,monitorEnabled:true}));
  const {page,rt}=await setup({'market.catalog':()=>({markets})});
  page.onMarket(tap({market:'JP'}));
  page.onMarket(tap({market:'TW'}));
  assert.equal(page.part,'T1');assert.equal(page.data.product.model,'Mac mini');assert.ok(page.data.selectionNotice);
  rt.load('utils/language.js').setLanguage('en');assert.match(page.data.selectionNotice,/local configuration/);
  page.onMarket(tap({market:'HK'}));
  assert.equal(page.data.product.category,'mac');assert.equal(page.data.product.model,'Mac Studio');assert.ok(page.data.selectionNotice);
  page.launchTarget={market:'TW',partNumber:'T2',storeNumber:tw.stores.at(-1).storeNumber};await page.onShow();
  assert.equal(page.part,'T2');assert.equal(page.store,tw.stores.at(-1).storeNumber);assert.equal(page.data.selectionNotice,'');
  assert.equal(rt.calls.filter(call=>call.action==='market.pickup').length,0);
  const {matchRegionalProduct}=require('../miniprogram/pages/markets/presentation');
  const previous=row('P','Mac mini Wi‑Fi · Silver');
  assert.equal(matchRegionalProduct(previous,[row('A','mac mini Wi-Fi  Silver')]).exact,true);
  assert.equal(matchRegionalProduct(previous,[row('A','Mac mini Wi-Fi Silver'),row('B','Mac mini Wi-Fi Silver')]).exact,false);
});

test('an active administrator test account can check a new release and watch without buying a plan', async () => {
  const { page, rt } = await setup({ 'user.bootstrap': () => ({
    identity: { userKey: 'Alice' }, membership: { active: true, isTester: true, planId: null, expiresAt: null },
    quota: { balance: 0, revision: 1 }, notifications: {}, subscriptions: {}, settings: {},
  }) });
  assert.equal(page.data.canQuery, true);
  assert.equal(page.data.watchEnabled, true);
  assert.equal(page.data.membershipLink, false);
  assert.equal(page.data.costText, '库存查询不扣次数');
  rt.load('utils/language.js').setLanguage('en');
  assert.equal(page.data.costText, 'No credits needed for stock checks');
  await page.onQuery();
  assert.equal(rt.calls.find(c => c.action === 'market.pickup').payload.maxCost, 0);
});

test('the regional watch editor adds and removes individual stores and changes only that watch’s alert language', async () => {
  const cloud = createFixture({ start: new Date().toISOString() });
  await cloud.call('user.bootstrap');
  await cloud.repo.updateUser(userKeyOf(), { membership: marketMembership(cloud.state.now, 'member_30d') });
  let loseEdit = false;
  const rt = runtime(async (action, payload) => {
    const result = await cloud.call(action, payload);
    if (!result.ok) throw Object.assign(Error(result.error.message), result.error);
    if (action === 'market.editWatch' && loseEdit) throw Error('lost reply');
    return result.data;
  });
  const page = rt.instance('pages/markets/index.js');
  page.onLoad({ market: 'HK' }); await page.onShow();
  await page.onWatch();
  const id = page.data.targetWatch.id;
  page.onManageWatch(tap({ id }));
  const row = () => page.data.watchRows.find(item => item.id === id);
  const edit = (field, value, store) => page.onEditWatch({ ...tap({ id, field, store }), detail: { value } });
  assert.equal(row().editing, true);
  const firstStore = row().selectedStores[0].id, second = row().additionalStores[1].id;
  await edit('add', 0);
  assert.equal(row().selectedStores.length, 1);
  await edit('add', 1);
  assert.ok(row().selectedStores.some(s => s.id === second));
  loseEdit = true;
  await edit('language', 1);
  assert.equal(row().language, 'en');
  assert.equal(page.data.lang, 'zh-CN');
  assert.equal(page.data.targetLanguage, '英语');
  assert.equal(page.data.watchMessage, '关注已更新');
  loseEdit = false;
  edit('remove', null, firstStore);
  await rt.messages.at(-1).success({ confirm: false });
  assert.equal(row().selectedStores.length, 2);
  edit('remove', null, firstStore);
  await rt.messages.at(-1).success({ confirm: true });
  assert.deepEqual(Array.from(row().selectedStores, s => s.id), [second]);
  assert.equal(page.data.watchLabel, '将此门店加入关注');
  assert.equal(page.data.watchRows.length, 1);
  assert.equal(rt.calls.some(c => ['market.pickup', 'notify.recordSubscription'].includes(c.action)), false);
  page.onHide();
  assert.equal(page.editingWatch, null);
  page.onUnload();
});

test('US region labels, DST store local timestamps and English notification availability follow store readiness', async () => {
  assert.equal(localTime('2026-07-15T12:00:00Z', 'America/Los_Angeles'), '2026-07-15 05:00:00 UTC-7');
  assert.equal(localTime('2026-11-23T12:00:00Z', 'America/Los_Angeles'), '2026-11-23 04:00:00 UTC-8');
  assert.equal(localTime('2026-07-15T12:00:00Z', 'America/New_York'), '2026-07-15 08:00:00 UTC-4');
  assert.equal(localTime('2026-11-23T12:00:00Z', 'America/New_York'), '2026-11-23 07:00:00 UTC-5');
  assert.equal(localTime('2026-07-15T12:00:00Z', 'America/Chicago'), '2026-07-15 07:00:00 UTC-5');
  assert.equal(localTime('2026-07-15T12:00:00Z', 'America/Denver'), '2026-07-15 06:00:00 UTC-6');
  assert.equal(localTime('2026-11-23T12:00:00Z', 'America/Denver'), '2026-11-23 05:00:00 UTC-7');
  assert.equal(localTime('2026-07-15T12:00:00Z', 'America/Phoenix'), '2026-07-15 05:00:00 UTC-7');
  assert.equal(localTime('2026-11-23T12:00:00Z', 'America/Phoenix'), '2026-11-23 05:00:00 UTC-7');
  assert.equal(localTime('2026-07-15T12:00:00Z', 'America/Anchorage'), '2026-07-15 04:00:00 UTC-8');
  assert.equal(localTime('2026-11-23T12:00:00Z', 'America/Anchorage'), '2026-11-23 03:00:00 UTC-9');
  assert.equal(localTime('2026-11-23T12:00:00Z', 'Pacific/Honolulu'), '2026-11-23 02:00:00 UTC-10');

  const usProduct = MARKETS.find(site => site.code === 'US').products[0].partNumber;
  const usStore = MARKETS.find(site => site.code === 'US').stores[0].storeNumber;
  const { page, rt } = await setup({}, { market: 'US' }, {
    rows: [
      { followId: 'zh-watch', market: 'US', partNumber: usProduct, storeNumbers: [usStore], status: 'active', language: 'zh-CN' },
      { followId: 'en-watch', market: 'US', partNumber: usProduct, storeNumbers: [usStore], status: 'active', language: 'en' },
    ],
  });
  page.onMarket(tap({ market: 'US' }));
  assert.equal(page.data.sites.find(s => s.code === 'US').label, '美国');
  assert.equal(page.data.areas.length, 45);
  assert.deepEqual(Array.from(page.data.areas.slice(0, 4), a => a.id), ['Oregon (Tax-free)', 'Delaware (Tax-free)', 'New Hampshire (Tax-free)', 'Alaska (Tax-free)']);
  assert.equal(page.data.stores.length, 3);
  assert.equal(page.data.store.id, 'R077');
  page.onChoice({ ...tap({ field: 'area' }), detail: { value: 1 } });
  assert.equal(page.data.area.id, 'Delaware (Tax-free)');
  assert.equal(page.data.stores.length, 1);
  assert.equal(page.data.store.id, 'R102');
  rt.load('utils/language.js').setLanguage('en');
  assert.deepEqual(
    { label: page.data.sites.find(s => s.code === 'US').label, full: page.data.sites.find(s => s.code === 'US').fullLabel },
    { label: 'US', full: 'United States' },
  );
  assert.equal(page.data.watchRows.find(r => r.id === 'zh-watch').canEditLanguage, false, 'hide dead EN picker when ZH-only alerts are live');
  assert.equal(page.data.watchRows.find(r => r.id === 'en-watch').canEditLanguage, true, 'existing EN watch can still switch back');
  page.onMarket(tap({ market: 'JP' }));
  assert.equal(page.data.areas.length, 0);
  page.onUnload();
});

test('confirming regional pickers retains the exact iPad and receipt; changing only finish preserves the glass and connectivity', async () => {
  const { page, rt } = await setup({}, { market: 'US', partNumber: 'ME6C4LL/A', storeNumber: 'R077' });
  const choose = (field, index) => page.onChoice({ ...tap({ field }), detail: { value: String(index) } });
  await page.onQuery();
  const snapshot = page.snapshot, scope = page.scope;
  assert.ok(snapshot);
  for (const field of ['category', 'model', 'color', 'variant', 'store']) {
    choose(field, page.data[field + 'Index']);
    assert.equal(page.part, 'ME6C4LL/A', field);
    assert.equal(page.snapshot, snapshot, field);
    assert.equal(page.scope, scope, field);
  }
  choose('color', page.data.colors.findIndex(color => color.id === '银色'));
  assert.equal(page.part, 'ME6D4LL/A');
  assert.equal(page.data.receipt, null);
  assert.equal(rt.calls.filter(call => call.action === 'market.pickup').length, 1);
  page.onUnload();
});

test('confirming the current US state keeps the selected store and its receipt until the state actually changes', async () => {
  const { page, rt } = await setup();
  page.onMarket(tap({ market: 'US' }));
  const choose = (field, value) => page.onChoice({ ...tap({ field }), detail: { value } });
  choose('store', 1);
  const store = page.store, area = page.data.areaIndex;
  assert.notEqual(store, page.data.area.firstStoreId);
  await page.onQuery();
  const snapshot = page.snapshot, scope = page.scope;
  assert.ok(snapshot && page.data.receipt);
  let haptics = 0;
  rt.wx.vibrateShort = () => { haptics++; };
  choose('area', String(area));
  assert.equal(page.store, store);
  assert.equal(page.scope, scope);
  assert.equal(page.snapshot, snapshot);
  assert.equal(haptics, 0);
  choose('area', area + 1);
  assert.equal(page.store, page.data.areas[area + 1].firstStoreId);
  assert.equal(page.data.receipt, null);
  assert.equal(haptics, 1);
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 1);
  page.onUnload();
});

test('the watch language editor uses each saved region’s notification capability despite global settings', async () => {
  const rows = MARKETS.map(site => ({
    followId: site.code, market: site.code, partNumber: site.products[0].partNumber,
    storeNumbers: [site.stores[0].storeNumber], status: 'active', language: 'zh-CN',
  }));
  const { page, rt, handlers } = await setup({
    'market.catalog': () => ({ markets: MARKETS.map(site => ({ ...site, enabled: true, monitorEnabled: true,
      notificationsEnabled: site.code !== 'US', notificationsEnabledEn: site.code === 'JP' })) }),
    'market.follows': () => ({ follows: rows, canWatch: true, watchEditing: true }),
    'market.editWatch': p => {
      const follow = rows.find(row => row.followId === p.followId);
      follow.language = p.language;
      return { follow };
    },
  }, { market: 'JP' });
  const row = id => page.data.watchRows.find(item => item.id === id);
  const edit = (id, value) => page.onEditWatch({ ...tap({ id, field: 'language' }), detail: { value } });
  // US alerts are closed in both languages, so a member can save a preference for later.
  assert.equal(row('US').canEditLanguage, true);
  page.onManageWatch(tap({ id: 'US' }));
  await edit('US', 1);
  assert.equal(row('US').language, 'en');
  // A global English template does not make it available for a Chinese-only station.
  const boot = handlers['user.bootstrap'];
  handlers['user.bootstrap'] = () => {
    const result = boot();
    result.notifications.templateIds.restockEn = 'english';
    return result;
  };
  await page.onPullDownRefresh();
  assert.equal(row('HK').canEditLanguage, false);
  assert.equal(row('JP').canEditLanguage, true);
  page.onManageWatch(tap({ id: 'HK' }));
  await edit('HK', 1);
  assert.equal(row('HK').language, 'zh-CN');
  assert.deepEqual(rt.calls.filter(c => c.action === 'market.editWatch').map(c => c.payload.followId), ['US']);
  page.onUnload();
});

test('comparing two regions restores only stores explicitly chosen on this page and still validates the directory', async () => {
  const { page, rt, handlers } = await setup();
  const us = page.site();
  const areaIndex = page.data.areas.findIndex((area, i) => i !== page.data.areaIndex && us.stores.filter(s => (s.stateEn || s.state) === area.id).length > 1);
  assert.ok(areaIndex >= 0);
  const choose = (field, value) => page.onChoice({ ...tap({ field }), detail: { value } });
  choose('area', areaIndex); choose('store', 1);
  const picked = page.store, area = page.data.area.id;
  page.onMarket(tap({ market: 'JP' }));
  choose('store', 1);
  const japan = page.store;
  page.onMarket(tap({ market: 'US' }));
  assert.equal(page.store, picked); assert.equal(page.data.area.id, area);
  page.onMarket(tap({ market: 'JP' })); assert.equal(page.store, japan);
  const serve = handlers['market.catalog'];
  handlers['market.catalog'] = () => ({ markets: serve().markets.map(site => site.code === 'US' ? { ...site, stores: site.stores.filter(s => s.storeNumber !== picked) } : site) });
  await page.onPullDownRefresh();
  page.onMarket(tap({ market: 'US' }));
  assert.notEqual(page.store, picked);
  assert.equal(page.store, us.stores[0].storeNumber);
  assert.equal(rt.calls.filter(c => ['market.pickup', 'market.watch'].includes(c.action)).length, 0);
});

test('losing the network retires the regional stock receipt until the user makes a new query', async () => {
  let change, reply;
  const response = deferred();
  const rt = runtime(async (action, p) => {
    if (action === 'market.catalog') return { markets: MARKETS.map(site => ({ ...site, enabled: true })) };
    if (action === 'user.bootstrap') return { identity: { userKey: 'A' }, membership: { active: true, planId: 'member_30d' }, quota: { balance: 2, queryCost: 1, revision: 1 }, settings: {} };
    if (action === 'market.follows') return { follows: [] };
    if (action === 'market.pickup') { if (reply) await reply; return receipt(p); }
    assert.fail(action);
  });
  rt.wx.onNetworkStatusChange = fn => { change = fn; };
  const page = rt.instance('pages/markets/index.js'); page.onLoad(); await page.onShow();
  await page.onQuery(); assert.equal(page.data.receipt.tone, 'ok');
  const originalTime = page.data.receipt.time;
  change({ isConnected: false });
  assert.equal(page.data.receipt.previous, true);
  assert.equal(page.data.receipt.tone, 'muted');
  assert.equal(page.data.receipt.time, originalTime);
  change({ isConnected: true }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.receipt.previous, true);
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 1);
  reply = response.promise;
  const pending = page.onQuery();
  change({ isConnected: false }); change({ isConnected: true });
  response.resolve(); await pending; await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.receipt.previous, true);
  await page.onQuery(); assert.equal(page.data.receipt.tone, 'ok');
  const requests = () => rt.calls.filter(c => c.action === 'market.pickup').length;
  const beforeTabSwitch = requests();
  page.onHide(); await page.onShow();
  assert.equal(page.data.receipt.tone, 'ok', 'switching tabs without a network loss keeps the fresh result');
  page.onHide();
  change({ isConnected: false }); change({ isConnected: true });
  await page.onShow();
  assert.equal(page.data.receipt.tone, 'muted', 'a disconnect and reconnect on another tab retires cached stock');
  assert.equal(page.data.receipt.previous, true);
  assert.equal(requests(), beforeTabSwitch, 'returning to this tab never requests stock');
  const delayed = deferred();
  reply = delayed.promise;
  const lateQuery = page.onQuery();
  page.onHide();
  change({ isConnected: false }); change({ isConnected: true });
  await page.onShow(); delayed.resolve(); await lateQuery;
  assert.equal(page.data.receipt.previous, true, 'a late response spanning a hidden disconnect stays historical');
  assert.equal(requests(), beforeTabSwitch + 1);
  await page.onQuery(); assert.equal(page.data.receipt.tone, 'ok', 'a new explicit check recovers normally');
  page.onUnload();
});


test('returning to a multi-store regional watch keeps the selected store and valid receipt without querying again', async () => {
  const { page, state, rt } = await setup();
  page.onMarket(tap({ market: 'TW' }));
  const [first, second] = page.data.stores;
  state.rows = [{ followId: 'watch', status: 'active', market: 'TW', partNumber: page.part, storeNumbers: [first.id, second.id] }];
  await page.loadWatches();
  page.onChoice({ ...tap({ field: 'store' }), detail: { value: 1 } });
  await page.onQuery();
  const time = page.data.receipt.time;
  const patches = [], set = page.setData;
  page.setData = (patch, cb) => { patches.push(patch); set(patch, cb); };
  page.paint();
  page.onSelectWatch(tap({ id: 'watch' }));
  assert.equal(patches.length, 0);
  assert.equal(page.store, second.id);
  assert.equal(page.data.receipt.time, time);
  assert.equal(page.data.watchRows[0].selected, true);
  page.onMarket(tap({ market: 'JP' }));
  assert.equal(page.data.watchRows[0].selected, false);
  page.onSelectWatch(tap({ id: 'watch' }));
  assert.equal(page.market, 'TW');
  assert.equal(page.store, second.id);
  assert.equal(page.data.receipt, null, 'a region switch still invalidates the previous receipt');
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 1);
  page.onHide();
  assert.equal(page.data.watchRows.length, 0);
  page.onUnload();
});

test('one-tap category and color controls restore the exact regional SKU, not the last query or a prior account', async () => {
  const { rt, page, state } = await setup();
  const choose = (field, id) => page.onChoice(tap({ field, id }));
  const color = page.data.colors.at(-1).id;
  choose('color', color);
  assert.equal(page.data.product.color, color);
  const id = page.data.capacities.at(-1).id;
  page.onCapacity(tap({ id }));
  assert.equal(page.part, id);
  await page.onQuery();
  const time = page.data.receipt.time;
  choose('category', 'iphone');
  choose('color', 'unknown option');
  assert.equal(page.data.receipt.time, time, 'same or invalid choice must not discard a valid result');
  choose('category', 'ipad');
  assert.equal(page.data.product.category, 'ipad');
  assert.equal(page.data.receipt, null);
  choose('category', 'iphone');
  assert.equal(page.part, id);
  assert.equal(page.data.receipt, null);
  choose('category', 'ipad');
  page.onMarket(tap({ market: 'JP' }));
  choose('category', 'iphone');
  assert.notEqual(page.part, id);
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 1);
  state.owner = 'Bob';
  rt.load('utils/store.js').resetSession();
  await page.onPullDownRefresh();
  assert.equal(page.chosenProducts.size, 0);
  page.onUnload();
});

test('switching accounts clears the actual regional product and store, even across category round trips', async () => {
  const { page, rt, state } = await setup();
  page.onMarket(tap({ market: 'JP' }));
  // Switching from US currently matches its SKU. A new owner starts with
  // the Japanese catalog default, which can be a different capacity.
  const jp = MARKETS.find(site => site.code === 'JP');
  const initial = ['JP', jp.products.find(p => p.partNumber && p.querySupported !== false).partNumber, jp.stores[0].storeNumber].join('|');
  const choose = id => page.onChoice(tap({ field: 'category', id }));
  choose('ipad');
  page.onCapacity(tap({ id: page.data.capacities.at(-1).id }));
  page.onChoice({ ...tap({ field: 'store' }), detail: { value: page.data.stores.length - 1 } });
  const alice = page.targetKey();
  assert.notEqual(alice, initial);
  await page.onQuery();
  state.owner = 'Bob';
  rt.load('utils/store.js').resetSession();
  await page.onPullDownRefresh();
  assert.equal(page.owner, 'Bob');
  assert.equal(page.targetKey(), initial);
  assert.equal(page.data.store.id, page.store);
  assert.equal(page.data.product.id, page.part);
  assert.equal(page.data.receipt, null);
  assert.equal(page.chosenStores.size, 0);
  assert.equal(page.chosenProducts.size, 0);
  choose('ipad');
  assert.notEqual(page.targetKey(), alice);
  choose('iphone');
  assert.equal(page.targetKey(), initial);
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 1);
  page.onUnload();
});

test('account reset keeps an incoming regional link and allows a newer choice during authentication', async () => {
  const { page, rt, state, handlers } = await setup();
  page.onHide();
  const site = MARKETS.find(s => s.code === 'JP');
  const target = { market: 'JP', partNumber: site.products[1].partNumber, storeNumber: site.stores.at(-1).storeNumber };
  state.owner = 'Bob';
  rt.load('utils/store.js').resetSession();
  rt.app.globalData.pendingMarketTarget = target;
  await page.onShow();
  assert.equal(page.targetKey(), [target.market, target.partNumber, target.storeNumber].join('|'));
  page.onHide();
  state.owner = 'Charlie';
  rt.load('utils/store.js').resetSession();
  const pending = deferred();
  const boot = handlers['user.bootstrap']();
  handlers['user.bootstrap'] = () => pending.promise;
  const refresh = page.onShow();
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(page.store, target.storeNumber);
  page.onChoice(tap({ field: 'category', id: 'ipad' }));
  const chosen = page.targetKey();
  pending.resolve(boot);
  await refresh;
  assert.equal(page.data.product.category, 'ipad');
  assert.equal(page.targetKey(), chosen);
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 0);
  page.onUnload();
});

test('leaving a region saves its current SKU before a category switch in another region', async () => {
  const { page, rt } = await setup();
  const sku = page.data.capacities.at(-1).id;
  page.onCapacity(tap({ id: sku }));
  page.onMarket(tap({ market: 'JP' }));
  page.onChoice(tap({ field: 'category', id: 'ipad' }));
  page.onMarket(tap({ market: 'US' }));
  assert.equal(page.data.product.category, 'ipad');
  page.onChoice(tap({ field: 'category', id: 'iphone' }));
  assert.equal(page.data.product.id, sku);
  assert.equal(rt.calls.filter(c => c.action === 'market.pickup').length, 0);
  page.onUnload();
});

test('reference-only regions cannot hide working regions or leave a blank first screen', async () => {
  const ref = { category: 'watch', title: 'Watch', partNumber: 'EXAMPLE', querySupported: false };
  const catalog = MARKETS.map(site => ({ ...site, enabled: true, products: site.code === 'US' ? [ref] : site.products }));
  const { page, rt } = await setup({ 'market.catalog': () => ({ markets: catalog }) });
  assert.deepEqual(Array.from(page.data.sites, row => row.code), ['HK', 'TW', 'JP']);
  assert.equal(page.data.market, 'HK');
  assert.ok(page.data.product && page.data.store);
  page.onMarket(tap({ market: 'JP' }));
  assert.equal(page.data.market, 'JP');
  assert.ok(!rt.calls.some(c => c.action === 'market.pickup'));
  page.onUnload();
  const empty = await setup({ 'market.catalog': () => ({ markets: catalog.map(row => ({ ...row, products: [ref] })) }) });
  assert.ok(empty.page.data.catalogError);
  assert.equal(empty.page.data.loading, false);
  empty.page.onUnload();
});

test('a retired regional watch cannot silently switch to a different product, store or region', async () => {
  const { page, rt, state } = await setup();
  page.onMarket(tap({ market: 'TW' }));
  await page.onQuery();
  const key = page.targetKey(), previous = page.data.receipt.time;
  const japan = MARKETS.find(site => site.code === 'JP');
  const watch = { market: 'JP', status: 'active', partNumber: japan.products[0].partNumber, storeNumbers: [japan.stores[0].storeNumber] };
  state.rows = [
    { ...watch, followId: 'product', partNumber: 'removed-part' },
    { ...watch, followId: 'store', storeNumbers: ['removed-store'] },
    { ...watch, followId: 'region', market: 'removed' },
    { ...watch, followId: 'valid' },
  ];
  await page.loadWatches();
  const calls = rt.calls.length;
  let scrolls = 0;
  rt.wx.pageScrollTo = () => { scrolls++; };
  for (const id of ['product', 'store', 'region']) {
    page.onSelectWatch(tap({ id }));
    assert.equal(page.targetKey(), key, id);
    assert.equal(page.data.receipt.time, previous);
    assert.equal(page.data.watchFeedbackId, id);
    assert.match(page.data.watchMessage, /已变更/);
    assert.equal(scrolls, 0);
    assert.equal(rt.calls.length, calls);
  }
  page.onSelectWatch(tap({ id: 'valid' }));
  assert.equal(page.part, watch.partNumber);
  assert.equal(page.store, watch.storeNumbers[0]);
  assert.equal(page.data.watchMessage, '');
  assert.equal(scrolls, 1);
  page.onUnload();
});

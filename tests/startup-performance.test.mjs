import test from 'node:test';
import assert from 'node:assert/strict';
import { runtime } from './helpers/miniprogram-runtime.mjs';

const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const boot = () => ({ identity: { userKey: 'performance-user' }, membership: { active: false },
  quota: { balance: 1, queryCost: 1, historyCost: 1, signedInToday: true, tasksDoneToday: [] },
  limits: { queryMaxStores: 3, maxFollows: 3, maxStoresPerFollow: 3 },
  collector: { state: 'not_deployed' }, notifications: { templateIds: {} }, tasks: [], memberProduct: {} });

test('native launch yields cloud SDK work and skips obsolete launch-counter storage while callers share the connection', async () => {
  const rt = runtime(), tasks = [], reads = [], writes = [];
  rt.load('config/preview-server.js').enabled = false; // Explicit legacy CloudBase configuration.
  let constructed = 0;
  rt.wx.nextTick = callback => tasks.push(callback);
  rt.wx.getStorage = options => reads.push(options);
  rt.wx.setStorage = options => { writes.push(options); options.success(); };
  rt.wx.getStorageSync = rt.wx.setStorageSync = () => { throw Error('synchronous launch storage'); };
  rt.wx.cloud = { Cloud: class { constructor() { constructed++; } init() { return Promise.resolve(); } } };
  rt.load('app.js');
  rt.app.onLaunch({ scene: 1001 }); rt.app.onShow({ scene: 1001 });
  const pending = rt.app.ensureCloud();
  assert.equal(pending, rt.app.cloudReady);
  assert.equal(constructed, 0, 'SDK construction does not run in the launch/show synchronous task');
  assert.equal(reads.length, 0);
  assert.equal(writes.length, 0);
  for (let turn = 0; turn < 8 && !rt.app.globalData.cloud; turn += 1) {
    const batch = tasks.splice(0);
    for (const task of batch) task();
    await Promise.resolve();
    await Promise.resolve();
  }
  assert.equal(await pending, rt.app.globalData.cloud);
  assert.equal(constructed, 1);
  assert.equal(rt.timers.size, 0);
});

test('native UI cache coalesces reads and late snapshots cannot undo a user save', async () => {
  const rt = runtime(), reads = [];
  rt.wx.getStorage = options => reads.push(options);
  rt.wx.setStorage = options => options.success();
  const cache = rt.load('utils/session.js');
  const first = cache.readSession('selection'), second = cache.readSession('selection');
  assert.equal(first, second);
  assert.equal(reads.length, 1);
  const changed = { partNumber: 'new-choice' };
  await cache.writeSession('selection', changed);
  reads[0].success({ data: { partNumber: 'old-choice' } });
  assert.equal(await first, changed);
  assert.equal(await cache.readSession('selection'), changed);
  assert.equal(reads.length, 1);
  assert.equal(rt.timers.size, 0);
});

test('lost native cache callbacks have a deadline and a late callback cannot revive a stale value', async () => {
  const rt = runtime(), reads = [];
  rt.wx.getStorage = options => reads.push(options);
  const cache = rt.load('utils/session.js');
  const pending = cache.readSession('selection');
  assert.equal([...rt.timers.values()][0].ms, 1200);
  await rt.nextTimer();
  assert.equal(await pending, null);
  reads[0].success({ data: 'old-choice' });
  assert.equal(await cache.readSession('selection'), null);
  assert.equal(reads.length, 1);
});

test('rapid native cache saves reach disk in order while the latest value is immediately readable', async () => {
  const rt = runtime(), writes = [];
  rt.wx.setStorage = options => writes.push(options);
  const cache = rt.load('utils/session.js');
  const first = cache.writeSession('selection', 'first');
  const last = cache.writeSession('selection', 'last');
  assert.equal(writes.length, 1);
  assert.equal(await cache.readSession('selection'), 'last');
  writes[0].success(); await first; await settle();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].data, 'last');
  writes[1].success(); await last;
});

test('a cached catalog loads asynchronously once and concurrent pages share one indexed snapshot and refresh', async () => {
  const rt = runtime(async () => ({ unchanged: true })), reads = [];
  rt.wx.getStorage = options => reads.push(options);
  rt.wx.getStorageSync = () => { throw Error('synchronous catalog read'); };
  const store = rt.load('utils/store.js');
  store.currentCatalog(); // A picker may request the packaged seed before hydration.
  const pending = [store.getCatalog(), store.getCatalog(), store.getCatalog()];
  assert.equal(reads.length, 1);
  reads[0].success({ data: { version: 'persisted-catalog', stores: [], products: [] } });
  const results = await Promise.all(pending); await settle();
  assert.equal(results[0].version, 'persisted-catalog');
  assert.equal(results[0], results[1]);
  assert.equal(results[1], results[2]);
  assert.equal(rt.calls.length, 1);
  assert.equal(rt.calls[0].payload.ifVersion, 'persisted-catalog');
  await store.getCatalog();
  assert.equal(reads.length, 1);
});

test('legacy catalog storage is still read only once across indexing and forced refreshes', async () => {
  const rt = runtime(async () => ({ unchanged: true }));
  let reads = 0;
  const original = rt.wx.getStorageSync;
  rt.wx.getStorageSync = key => { if (key === 'gxs_catalog_v1') reads++; return original(key); };
  const store = rt.load('utils/store.js');
  store.currentCatalog(); await store.getCatalog(); await store.refreshCatalog(); await store.refreshCatalog();
  assert.equal(reads, 1);
});

test('mine page startup does not call synchronous storage', async () => {
  const rt = runtime(async action => action === 'user.bootstrap' ? boot() : {});
  const syncReads = [];
  rt.wx.getStorage = options => { queueMicrotask(() => options.success({ data: null })); };
  rt.wx.getStorageSync = key => { syncReads.push(key); return null; };
  rt.wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'release', appId: 'consumer' } });
  const page = rt.instance('pages/mine/index.js');
  await page.onLoad({});
  await page.onShow();
  assert.deepEqual(syncReads, []);
  page.onUnload();
});

for (const name of ['query', 'history']) {
  test(`${name} restores native UI caches without synchronous storage in page startup`, async () => {
    const rt = runtime(async action => action === 'user.bootstrap' ? boot() : action === 'catalog.get' ? { unchanged: true } : {});
    const reads = [], syncReads = [];
    rt.wx.getStorage = options => { reads.push(options.key); queueMicrotask(() => options.fail()); };
    rt.wx.getStorageSync = key => { syncReads.push(key); return null; };
    const page = rt.instance(`pages/${name}/index.js`);
    await page.onLoad();
    assert.equal(page.data.ready, true);
    assert.equal(page.data.accountReady, true);
    assert.ok(reads.includes(`gxs_${name}_selection_v1`));
    assert.equal(reads.filter(key => key === 'gxs_catalog_v1').length, 1);
    assert.equal(syncReads.some(key => /gxs_(query|history|catalog|add_tip)/.test(key)), false);
    page.onUnload();
  });
}

test('slow catalog storage allows selection before disk returns and preserves the cached version check', async () => {
  const reads = [];
  const rt = runtime(async action => action === 'user.bootstrap' ? boot() : { unchanged: true });
  rt.wx.getStorage = options => {
    if (options.key === 'gxs_catalog_v1') reads.push(options);
    else options.fail();
  };
  const store = rt.load('utils/store.js');
  const page = rt.instance('pages/query/index.js');
  const loading = page.onLoad();
  const second = store.getCatalog();
  await settle();
  assert.equal(reads.length, 1);
  const budgets = [...rt.timers.values()].filter(timer => timer.ms === 24);
  assert.equal(budgets.length, 1);
  budgets[0].fn();
  await Promise.all([loading, second]);
  assert.equal(page.data.ready, true);
  assert.equal(page.data.accountReady, true);
  assert.ok(page.catalog.products.length > 0);
  assert.equal(rt.calls.some(call => call.action === 'catalog.get'), false);
  const versions = [];
  store.subscribeCatalog(catalog => versions.push(catalog.version));
  const force = store.getCatalog({ force: true });
  reads[0].success({ data: { version: 'persisted-later', products: [], stores: [] } });
  assert.equal((await force).version, 'persisted-later');
  assert.equal(page.data.catalogVersion, 'persisted-later');
  assert.deepEqual(versions, ['persisted-later']);
  assert.deepEqual(rt.calls.filter(call => call.action === 'catalog.get').map(call => call.payload.ifVersion), ['persisted-later']);
  page.onUnload();
});

test('a reset while catalog storage is pending retires its request and leaves the next visit usable', async () => {
  const rt = runtime(async () => ({ unchanged: true }));
  let read;
  rt.wx.getStorage = options => { read = options; };
  const store = rt.load('utils/store.js');
  const previous = store.getCatalog();
  [...rt.timers.values()].find(timer => timer.ms === 24).fn();
  await previous;
  store.resetSession();
  const current = store.getCatalog();
  read.success({ data: { version: 'current', products: [], stores: [] } });
  assert.equal((await current).version, 'current');
  await settle();
  assert.deepEqual(rt.calls.map(call => call.action), ['catalog.get']);
  assert.equal(rt.calls[0].payload.ifVersion, 'current');
});

test('corrupt catalog rows cannot break selection or trigger a conditional read with an unusable version', async () => {
  const rt = runtime(async () => ({ unchanged: true }));
  rt.wx.getStorage = options => options.success({ data: { version: 'corrupt', products: [null], stores: [] } });
  const store = rt.load('utils/store.js');
  const catalog = await store.getCatalog();
  assert.ok(catalog.products.length > 0);
  await settle();
  assert.equal(rt.calls[0].payload.ifVersion, catalog.version);
});

test('a backwards device clock forces a new entitlement check on both fast and async account paths', async t => {
  let now = Date.parse('2026-12-12T03:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const rt = runtime(async () => boot());
  const store = rt.load('utils/store.js');
  assert.equal(await store.getBootstrap(), store.peekFreshBootstrap());
  now -= 60000;
  assert.equal(store.peekFreshBootstrap(), null);
  await store.getBootstrap();
  assert.equal(rt.calls.length, 2);
});

test('a late disk lookup from a retired visit cannot repopulate the cleared app catalog', async () => {
  const rt = runtime();
  let read;
  rt.wx.getStorage = options => { read = options; };
  const store = rt.load('utils/store.js');
  const pending = store.getCatalog();
  store.resetSession();
  read.success({ data: { version: 'public-disk', stores: [], products: [] } });
  await pending;
  assert.equal(rt.app.globalData.catalog, null);
  assert.equal(rt.calls.length, 0);
});

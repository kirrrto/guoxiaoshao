import test from 'node:test';
import assert from 'node:assert/strict';
import { runtime } from './helpers/miniprogram-runtime.mjs';

const NOW = Date.parse('2026-10-18T02:45:00Z');
const iso = age => new Date(NOW - age).toISOString();
const boot = { identity: { userKey: 'consumer:paid-follow' }, membership: { active: true },
  notifications: { enabled: true, deliveryReady: true, templateIds: { restock: 'RESTOCK', soldout: 'SOLDOUT' } },
  subscriptions: { RESTOCK: { credits: 42 }, SOLDOUT: { credits: 41 } }, collector: { state: 'running' },
  settings: { notifyEnabled: true, dnd: { enabled: false } }, limits: { maxFollows: 5, maxStoresPerFollow: 4 } };
const store = (id, age, patch = {}) => ({ storeNumber: id, status: 'available', observedAt: iso(age), ...patch });
function present(stores, patch = {}) {
  const rt = runtime(); const page = rt.instance('pages/follow/index.js');
  page.setData({ follows: [{ followId: 'f1', status: 'active', partNumber: 'SKU-A', productTitle: 'Phone', stores, ...patch }], followsLoaded: true });
  page.applyBoot(boot);
  return { rt, page, row: page.data.follows[0] };
}

test('an old observation without a store ID can never authorize pickup or enter the editor as a target', t => {
  t.mock.method(Date, 'now', () => NOW);
  const { page, row } = present([null, {}, { status: 'available', observedAt: iso(1000) }]);
  assert.equal(row.stores.length, 1);
  assert.equal(row.stores[0].stale, true);
  assert.equal(row.stores[0].storeLabel, '门店待确认');
  assert.equal(row.hasAvailable, false);
  page.refreshFollowPresentation();
  assert.equal(page.data.follows[0].hasAvailable, false);
  let editor;
  page.openEditor = value => { editor = value; };
  page.onEdit({ currentTarget: { dataset: { id: 'f1' } } });
  assert.equal(editor.pickerValue.storeNumbers.length, 0);
});

test('paid users with plenty of authorization still see their own four-minute stock delay', t => {
  t.mock.method(Date, 'now', () => NOW);
  const { page, row } = present([store('R001', 240000), store('R002', 250000)]);
  assert.equal(page.data.readiness.ready, true, 'authorization readiness remains independent of stock freshness');
  assert.equal(page.data.stockOverview.label, '库存更新有延迟');
  assert.match(page.data.stockOverview.detail, /2 项/);
  assert.equal(row.observationLabel, '上次 2 家可取货');
  assert.equal(row.observationAge, '4 分钟前检查');
  assert.equal(row.hasAvailable, false);
  assert.match(row.stockDetail, /当前库存待确认/);
  assert.equal(row.stores[0].compactStatus, '上次有货');
  assert.equal(row.stores[0].compactNote, '', 'the same stale warning need not repeat for every store');
  const aged = present([store('R001', 240000, { status: 'unknown', isStale: true, lastKnownStatus: 'available', knownAt: iso(240000) })]).row.stores[0];
  assert.equal(aged.compactNote, '', 'a server-masked old result does not prove that another check failed');
});

test('partial current availability is timed from its matching store and keeps the stale remainder visible', t => {
  t.mock.method(Date, 'now', () => NOW);
  const { row } = present([store('R001', 15000), store('R002', 240000)]);
  assert.equal(row.observationLabel, '1 家可取货');
  assert.equal(row.observationAge, '15 秒前检查');
  assert.equal(row.pendingStoreCount, 1);
  assert.equal(row.observationIncomplete, true);
  assert.equal(row.hasAvailable, true);
});

test('a failed recent check cannot make the last valid in-stock result look recent', t => {
  t.mock.method(Date, 'now', () => NOW);
  const { row } = present([store('R001', 15000, { status: 'unknown', lastKnownStatus: 'available', knownAt: iso(300000) })]);
  assert.equal(row.observationAge, '5 分钟前检查');
  assert.match(row.stores[0].checkText, /^15 秒前检查/);
  assert.match(row.stores[0].lastResultTimeText, /10:40/);
  assert.equal(row.stores[0].compactNote, '本次检查未取得有效库存');
  assert.equal(row.hasAvailable, false);
  assert.equal(present([store('R001', 15000, { status: 'unknown', lastKnownStatus: 'available' })]).row.observationAge, '', 'legacy records without a known timestamp must not invent one');
});

test('no-sample, paused and restricted targets never inflate the active delay summary', t => {
  t.mock.method(Date, 'now', () => NOW);
  const missing = present([store('R001', 0, { status: null, observedAt: null })]);
  assert.equal(missing.row.observationLabel, '等待首次检查');
  assert.equal(missing.row.observationAge, '');
  assert.equal(present([store('R001', 240000)], { status: 'paused' }).page.data.stockOverview, null);
  const restricted = present([store('R001', 240000)], { latestRestricted: true });
  assert.equal(restricted.row.hasAvailable, false);
  assert.equal(restricted.row.observationLabel, '库存暂不可见');
  assert.equal(restricted.page.data.stockOverview, null);
});

test('offline clock updates only changed labels, then expires the stock action without another API call', t => {
  let now = NOW;
  t.mock.method(Date, 'now', () => now);
  const { rt, page } = present([store('R001', 15000, { statusSince: iso(30000) })]);
  page.pageNow = () => now;
  page.setData({ networkOffline: true });
  const patches = [], set = page.setData;
  page.setData = (patch, cb) => { patches.push(patch); set(patch, cb); };
  page.refreshFollowPresentation();
  assert.equal(patches.length, 0);
  now += 30000;
  page.refreshFollowPresentation();
  assert.equal(patches.length, 1);
  assert.deepEqual(Object.keys(patches[0]).sort(), ['follows[0].observationAge', 'follows[0].stores[0].checkText']);
  assert.equal(page.data.follows[0].observationAge, '45 秒前检查');
  assert.ok(page.data.follows[0].stores[0].sinceText);
  now += 120000;
  page.refreshFollowPresentation();
  const row = page.data.follows[0];
  assert.equal(row.hasAvailable, false);
  assert.equal(row.observationLabel, '上次 1 家可取货');
  assert.equal(row.stores[0].observationState, 'stale');
  assert.equal(row.stores[0].sinceText, null);
  assert.equal(page.data.stockOverview.label, '库存更新有延迟');
  assert.equal(rt.calls.length, 0);
});

test('fresh list replaces obsolete store fields and a local tick recovers an incomplete store array', async t => {
  t.mock.method(Date, 'now', () => NOW);
  const replacement = { followId: 'f1', status: 'active', partNumber: 'SKU-A', productTitle: 'Phone',
    stores: [store('R002', 30000, { status: 'unavailable' }), store('R001', 45000), store('R003', 25000)] };
  const rt = runtime(() => ({ follows: [replacement], limits: boot.limits }));
  const page = rt.instance('pages/follow/index.js');
  page.visible = true;
  page.applyBoot(boot);
  page.setData({ follows: [{ ...replacement, latestRestricted: true, stores: [store('R001', 15000, { limitPaused: true }), store('R002', 240000)] }], followsLoaded: true });
  await page.loadFollows({ force: true });
  const received = page.data.follows[0];
  assert.deepEqual(Array.from(received.stores, item => item.storeNumber), ['R002', 'R001', 'R003']);
  assert.equal(received.latestRestricted, undefined);
  assert.equal(received.stores[1].limitPaused, undefined);
  page.setData({ 'follows[0].stores': [null, received.stores[1]] });
  page.refreshFollowPresentation();
  const row = page.data.follows[0];
  assert.deepEqual(Array.from(row.stores, item => item.storeNumber), ['R001']);
  assert.equal(row.observationLabel, '1 家可取货');
  assert.equal(row.observationAge, '45 秒前检查');
  page.onUnload();
});

test('pickup shortcut finds a later active result without sorting, filtering or sending another request', t => {
  let now = NOW;
  t.mock.method(Date, 'now', () => now);
  const { rt, page } = present([store('R001', 240000)]);
  const scrolls = [];
  rt.wx.pageScrollTo = options => scrolls.push(options.selector);
  page.visible = true;
  page.pageNow = () => now;
  const target = (followId, patch) => ({ followId, partNumber: followId, status: 'active', stores: [store('R002', 90000)], ...patch });
  const follows = [page.data.follows[0], target('paused', { status: 'paused' }), target('limited', { latestRestricted: true }),
    target('current', {}), target('expired', { status: 'expired' })];
  page.setData({ follows, followsLoaded: true, ready: true, deadlineCount: 1 });
  page.refreshFollowPresentation();
  assert.equal(page.data.pickupJumpId, 'current');
  page.onLocatePickup();
  assert.deepEqual(scrolls, ['#follow-entry-3']);
  assert.equal(page.data.deadlineCount, 1);
  assert.equal(page.data.stockOverview.tone, 'warn');
  assert.deepEqual(Array.from(page.data.follows, row => row.followId), ['f1', 'paused', 'limited', 'current', 'expired']);
  page.setData({ networkOffline: true });
  page.onLocatePickup();
  page.setData({ networkOffline: false });
  now += 45000;
  page.onLocatePickup();
  assert.equal(page.data.pickupJumpId, '');
  assert.deepEqual(scrolls, ['#follow-entry-3']);
  assert.equal(rt.calls.length, 0);
});

test('a pickup dialog left open beyond expiry cannot copy stale store data', t => {
  let now = NOW;
  t.mock.method(Date, 'now', () => now);
  const { rt, page } = present([store('R001', 60000)], { productTitle: '' });
  page.pageNow = () => now;
  page.visible = true;
  rt.wx.setClipboardData = () => assert.fail('expired store copied');
  page.onPickupInfo({ currentTarget: { dataset: { id: 'f1' } } });
  const dialog = rt.messages.find(message => message.title === '最近观测可取货');
  assert.match(dialog.content, /SKU-A/);
  now += 65000;
  dialog.success({ confirm: true });
  assert.equal(page.data.follows[0].hasAvailable, false);
  assert.ok(rt.messages.some(message => typeof message === 'string' && /已过期/.test(message)));
  assert.equal(rt.calls.length, 0);
});

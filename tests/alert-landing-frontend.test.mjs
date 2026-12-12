import test from 'node:test';
import assert from 'node:assert/strict';
import { runtime } from './helpers/miniprogram-runtime.mjs';

const EVENT = 'R577|MJYH4CH/A|restock_confirmed|2026-09-15T02:00:00.000Z';
const boot = () => ({ membership: { active: true, expiresAt: '2027-01-01T00:00:00Z' }, notifications: { enabled: true, deliveryReady: true, templateIds: { restock: 'restock-A' } },
  collector: { state: 'running' }, subscriptions: {}, settings: { notifyEnabled: true, dnd: { enabled: false } }, limits: { maxFollows: 3, maxStoresPerFollow: 3 } });

test('a historical HomePod alert from an older backend never shows live stock or asks for more reminder authorizations', async () => {
  const stamp = new Date().toISOString();
  const detail = { notification: { eventId: EVENT, eventType: 'restock_confirmed', partNumber: 'MJ2J3CH/A', storeNumber: 'R577', detectedAt: stamp },
    latest: { status: 'available', observedAt: stamp }, follow: { followId: 'old-watch', status: 'active' } };
  const rt = runtime(async action => action === 'notify.detail' ? detail : boot());
  rt.load('app.js');
  const page = rt.instance('pages/follow/index.js');
  await page.loadAlert(EVENT);
  assert.equal(page.data.alert.archived, true);
  assert.equal(page.data.alert.nowLabel, '监测已停止');
  assert.equal(page.data.alert.followActive, false);
  let nativeGrants = 0;
  rt.wx.requestSubscribeMessage = () => { nativeGrants++; };
  rt.wx.setClipboardData = ({ success }) => success();
  page.onCopyAlert();
  assert.equal(rt.messages.at(-1), '已复制型号和门店');
  await page.onAlertFeedback({ currentTarget: { dataset: { outcome: 'missed' } } });
  assert.equal(nativeGrants, 0);
  assert.equal(rt.calls.filter(call => call.action === 'notify.feedback').length, 0);
});

test('a restock message opens that alert on the follow page once, with current stock, copy and feedback', async () => {
  const now = Date.now();
  const detail = { notification: { eventId: EVENT, status: 'accepted', eventType: 'restock_confirmed', partNumber: 'MJYH4CH/A', storeNumber: 'R577', storeName: '天环广场',
    productTitle: 'iPhone 18 Pro Max 1TB', detectedAt: new Date(now - 180000).toISOString(), feedback: null },
  latest: { restricted: false, status: 'available', isStale: false, lastKnownStatus: 'available', statusSince: new Date(now - 180000).toISOString(), observedAt: new Date(now - 5000).toISOString(), unknownSince: null, quote: '今天可取货' },
  follow: { followId: 'user|f-0001-aaaa', status: 'active' } };
  const rt = runtime(async (action, payload) => action === 'notify.detail' ? detail
    : action === 'notify.feedback' ? { outcome: payload.outcome, paused: payload.outcome === 'bought' }
      : action === 'follow.list' ? { follows: [], limits: { maxFollows: 3, maxStoresPerFollow: 3 } } : boot());
  rt.load('app.js');
  rt.app.onShow({ path: 'pages/follow/index', query: { eid: encodeURIComponent(EVENT) } });
  assert.equal(rt.app.globalData.pendingAlert, EVENT);

  const page = rt.instance('pages/follow/index.js');
  page.setData({ ready: true, followsLoaded: true });
  page.applyBoot(boot());
  await page.consumePendingAlert();
  assert.deepEqual(rt.calls.find(c => c.action === 'notify.detail').payload, { eventId: EVENT });
  assert.equal(page.data.alert.productTitle, 'iPhone 18 Pro Max 1TB');
  assert.equal(page.data.alert.eventLabel, '确认补货');
  assert.equal(page.data.alert.agoText, '3 分钟前');
  assert.equal(page.data.alert.nowLabel, '可取货');
  assert.equal(page.data.alert.followActive, true);
  rt.app.onShow({ query: { eid: EVENT } });
  assert.equal(rt.app.globalData.pendingAlert, null, 'returning to the app does not reopen a handled alert');

  let copied;
  rt.wx.setClipboardData = options => { copied = options.data; options.fail(); };
  page.onCopyAlert();
  assert.match(copied, /型号：MJYH4CH\/A\n门店：Apple 天环广场/);
  assert.equal(rt.messages.at(-1), '复制失败，请长按文字手动复制');

  await page.onAlertFeedback({ currentTarget: { dataset: { outcome: 'bought' } } });
  assert.deepEqual(rt.calls.find(c => c.action === 'notify.feedback').payload, { eventId: EVENT, outcome: 'bought' });
  assert.equal(page.data.alert.feedback, 'bought');
  assert.equal(page.data.alert.followActive, false);
  assert.equal(rt.messages.at(-1), '恭喜买到！已暂停这条关注');
  assert.ok(rt.calls.some(c => c.action === 'follow.list'), 'the paused follow is reloaded');
  page.onCloseAlert();
  assert.equal(page.data.alert, null);
});

test('an expired or deleted alert explains itself instead of an empty card', async () => {
  const rt = runtime(async action => { if (action === 'notify.detail') throw Object.assign(Error('这条提醒已超过 10 天或已删除'), { code: 'notification_not_found' }); return boot(); });
  rt.load('app.js');
  rt.app.captureAlert({ query: { eid: EVENT } });
  const page = rt.instance('pages/follow/index.js');
  page.setData({ ready: true });
  await page.consumePendingAlert();
  assert.equal(page.data.alert.error, '这条提醒已超过 10 天或已删除');
});

test('a Moments preview skips cloud access and explains how to open the full app', async () => {
  const rt = runtime(async () => ({}), { realApi: true });
  rt.load('app.js');
  rt.app.onLaunch({ scene: 1154, query: {} });
  assert.equal(rt.app.globalData.singlePage, true);
  assert.equal(rt.app.cloudReady, undefined, 'no cloud initialisation in the preview');
  const api = rt.load('utils/api.js');
  await assert.rejects(api.call('user.bootstrap'), error => error.code === 'single_page_mode' && /前往小程序/.test(error.message));
});

test('a sell-out message opens a sell-out card without the purchase question', async () => {
  const detail = { notification: { eventId: 'R577|SKU|became_unavailable|t', status: 'accepted', eventType: 'became_unavailable', partNumber: 'SKU', storeNumber: 'R577', storeName: '天环广场',
    productTitle: 'iPhone 18 Pro', detectedAt: new Date(Date.now() - 60000).toISOString(), feedback: null },
  latest: { restricted: false, status: 'unavailable', isStale: false, lastKnownStatus: 'unavailable', statusSince: new Date(Date.now() - 60000).toISOString(), observedAt: new Date().toISOString(), unknownSince: null },
  follow: { followId: 'user|f', status: 'active' } };
  const rt = runtime(async action => action === 'notify.detail' ? detail : boot());
  rt.load('app.js');
  rt.app.captureAlert({ query: { eid: 'R577|SKU|became_unavailable|t' } });
  const page = rt.instance('pages/follow/index.js');
  page.setData({ ready: true });
  await page.consumePendingAlert();
  assert.equal(page.data.alert.soldOut, true);
  assert.equal(page.data.alert.eventLabel, '供应结束');
  assert.equal(page.data.alert.nowLabel, '暂无供应');
});

for (const change of ['close', 'replace', 'unload']) {
  test(`a late purchase feedback cannot repaint an alert after ${change}`, async () => {
    let resolveFeedback;
    const rt = runtime(async action => action === 'notify.feedback'
      ? new Promise(resolve => { resolveFeedback = resolve; })
      : { follows: [], limits: { maxFollows: 3, maxStoresPerFollow: 3 } });
    const page = rt.instance('pages/follow/index.js');
    page.visible = true;
    page.applyBoot(boot());
    page.setData({ alert: { eventId: EVENT, followActive: true, feedback: null } });
    const pending = page.onAlertFeedback({ currentTarget: { dataset: { outcome: 'bought' } } });
    if (change === 'close') page.onCloseAlert();
    else if (change === 'replace') page.setData({ alert: { eventId: 'different-event', followActive: true, feedback: null } });
    else page.onUnload();
    const alert = JSON.parse(JSON.stringify(page.data.alert));
    resolveFeedback({ outcome: 'bought', paused: true });
    await pending;
    assert.deepEqual(JSON.parse(JSON.stringify(page.data.alert)), alert);
    assert.equal(rt.messages.length, 0, 'the old card cannot announce over another view');
    assert.equal(rt.calls.filter(c => c.action === 'follow.list').length, change === 'unload' ? 0 : 1);
  });
}

const simpleDetail = eventId => ({ notification: { eventId, eventType: 'restock_confirmed', partNumber: 'SKU', storeNumber: 'R577',
  productTitle: 'test product', detectedAt: new Date().toISOString() }, latest: { status: 'available', observedAt: new Date().toISOString() }, follow: null });

test('a failed alert read has an explicit retry, and only a visible successful render acknowledges opening', async () => {
  let offline = true;
  const rt = runtime(async action => {
    if (action === 'notify.detail') { if (offline) throw Error('offline'); return simpleDetail(EVENT); }
    return {};
  });
  rt.load('app.js'); rt.app.captureAlert({ query: { eid: EVENT } });
  const page = rt.instance('pages/follow/index.js'); page.visible = true; page.setData({ ready: true });
  await page.consumePendingAlert();
  assert.equal(page.data.alert.retryable, true); assert.equal(rt.app.globalData.handledAlerts.includes(EVENT), false);
  assert.equal(rt.calls.filter(item => item.action === 'notify.open').length, 0);
  offline = false; await page.onRetryAlert(); await new Promise(setImmediate);
  assert.equal(page.data.alert.productTitle, 'test product'); assert.equal(rt.app.globalData.handledAlerts.includes(EVENT), true);
  assert.equal(rt.calls.filter(item => item.action === 'notify.open').length, 1);
  page.recordAlertOpen(); await new Promise(setImmediate);
  assert.equal(rt.calls.filter(item => item.action === 'notify.open').length, 1, 'a duplicate view is not repeatedly acknowledged');
});

test('late details while hidden count only after a visible visit, and failed analytics retries without reloading stock', async () => {
  let resolveRead, failOpen = true;
  const rt = runtime(async action => {
    if (action === 'notify.detail') return new Promise(resolve => { resolveRead = resolve; });
    if (action === 'notify.open' && failOpen) throw Error('analytics offline');
    return {};
  });
  rt.load('app.js'); rt.app.captureAlert({ query: { eid: EVENT } });
  const page = rt.instance('pages/follow/index.js'); page.visible = true; page.setData({ ready: true });
  const read = page.consumePendingAlert(); page.onHide(); resolveRead(simpleDetail(EVENT)); await read; await new Promise(setImmediate);
  assert.equal(rt.calls.filter(item => item.action === 'notify.open').length, 0);
  assert.equal(page.data.alert.productTitle, 'test product');
  page.visible = true; page.recordAlertOpen(); await new Promise(setImmediate);
  assert.equal(rt.calls.filter(item => item.action === 'notify.open').length, 1);
  assert.equal(page.data.alert.error, undefined);
  failOpen = false; page.recordAlertOpen(); await new Promise(setImmediate);
  assert.equal(rt.calls.filter(item => item.action === 'notify.open').length, 2);
  assert.equal(rt.calls.filter(item => item.action === 'notify.detail').length, 1);
});

test('closing an alert invalidates late detail reads without recording a presentation', async () => {
  let resolveRead;
  const rt = runtime(async () => new Promise(resolve => { resolveRead = resolve; }));
  rt.load('app.js'); rt.app.captureAlert({ query: { eid: EVENT } });
  const page = rt.instance('pages/follow/index.js'); page.visible = true; page.setData({ ready: true });
  const read = page.consumePendingAlert(); page.onCloseAlert(); resolveRead(simpleDetail(EVENT)); await read; await new Promise(setImmediate);
  assert.equal(page.data.alert, null); assert.equal(rt.app.globalData.handledAlerts.includes(EVENT), false);
  assert.equal(rt.calls.filter(item => item.action === 'notify.open').length, 0);
});

test('a message stays historically true but its live pickup badge expires locally, even without a follow', async () => {
  const detail = simpleDetail(EVENT);
  let now = Date.parse(detail.latest.observedAt) + 119999;
  const rt = runtime(action => action === 'notify.detail' ? detail : {});
  rt.load('app.js');
  const page = rt.instance('pages/follow/index.js');
  page.visible = true;
  page.pageNow = () => now;
  page.applyBoot(boot(), { ready: true, followsLoaded: true });
  await page.loadAlert(EVENT);
  await new Promise(setImmediate);
  assert.equal(page.data.alert.nowLabel, '可取货');
  const originalEvent = page.data.alert.eventLabel;
  const reads = rt.calls.length;
  const tick = rt.timers.get(page.observationTimer);
  assert.equal(tick?.ms, 2, 'an alert alone must arm a local expiry timer');
  now += 2;
  tick.fn();
  assert.equal(page.data.alert.nowLabel, '待更新');
  assert.notEqual(page.data.alert.nowCls, 'ok');
  assert.equal(page.data.alert.eventLabel, originalEvent);
  assert.equal(page.observationTimer, null);
  assert.equal(rt.calls.length, reads);
  page.onUnload();
});

test('a newer matching follow observation updates the message without reloading the alert or undoing feedback', async () => {
  const detail = simpleDetail(EVENT);
  detail.follow = { followId: 'f1', status: 'active' };
  const now = Date.parse(detail.latest.observedAt) + 4000;
  const rt = runtime(action => action === 'notify.detail' ? detail : {});
  rt.load('app.js');
  const page = rt.instance('pages/follow/index.js');
  page.visible = true;
  page.pageNow = () => now;
  page.applyBoot(boot(), { ready: true, followsLoaded: true });
  await page.loadAlert(EVENT);
  const row = { followId: 'f1', partNumber: 'SKU', status: 'active',
    stores: [{ storeNumber: 'R577', status: 'unavailable', observedAt: new Date(now - 1000).toISOString() }] };
  page.setData({ follows: [row], 'alert.feedback': 'missed' });
  page.refreshFollowPresentation();
  assert.equal(page.data.alert.nowLabel, '暂无供应');
  assert.equal(page.data.alert.feedback, 'missed');
  page.setData({ 'follows[0].stores[0]': { ...row.stores[0], status: 'available', observedAt: new Date(now - 2000).toISOString() } });
  page.refreshFollowPresentation();
  assert.equal(page.data.alert.nowLabel, '暂无供应', 'an older result cannot bring back stock');
  page.setData({ 'follows[0].latestRestricted': true });
  page.refreshFollowPresentation();
  assert.equal(page.data.alert.nowLabel, '会员权益受限');
  assert.equal(rt.calls.filter(c => c.action === 'notify.detail').length, 1);
  page.onCloseAlert();
  page.refreshFollowPresentation();
  assert.equal(page.data.alert, null);
  page.onUnload();
});

test('follow.list can update a visible message, but a different store or a reconfigured target cannot', async () => {
  const detail = simpleDetail(EVENT);
  detail.follow = { followId: 'f1', status: 'active' };
  const now = Date.parse(detail.latest.observedAt) + 10000;
  const sample = { storeNumber: 'R577', status: 'unavailable', observedAt: new Date(now - 500).toISOString() };
  const row = { ...detail.follow, partNumber: 'SKU', stores: [sample] };
  let incoming = { ...row, partNumber: 'another' };
  const rt = runtime(action => action === 'notify.detail' ? detail
    : action === 'follow.list' ? { follows: [incoming], limits: boot().limits } : {});
  rt.load('app.js');
  const page = rt.instance('pages/follow/index.js');
  page.visible = true;
  page.pageNow = () => now;
  page.applyBoot(boot(), { ready: true, followsLoaded: true });
  await page.loadAlert(EVENT);
  await page.loadFollows({ force: true });
  assert.equal(page.data.alert.nowLabel, '可取货');
  incoming = { ...row, stores: [{ ...sample, storeNumber: 'R100' }] };
  await page.loadFollows({ force: true });
  assert.equal(page.data.alert.nowLabel, '可取货');
  incoming = row;
  await page.loadFollows({ force: true });
  assert.equal(page.data.alert.nowLabel, '暂无供应');
  assert.equal(rt.calls.filter(c => c.action === 'notify.detail').length, 1);
  page.onUnload();
});

test('restricted alert waits for a new authorized watch read even if an older list still has stock', async () => {
  const detail = simpleDetail(EVENT);
  detail.follow = { followId: 'f1', status: 'active' };
  const now = Date.parse(detail.latest.observedAt) + 1000;
  const row = { ...detail.follow, partNumber: 'SKU', latestRestricted: false,
    stores: [{ storeNumber: 'R577', status: 'available', observedAt: detail.latest.observedAt }] };
  detail.latest = { restricted: true };
  const rt = runtime(action => action === 'notify.detail' ? detail
    : action === 'follow.list' ? { follows: [row], limits: boot().limits } : {});
  rt.load('app.js');
  const page = rt.instance('pages/follow/index.js');
  page.visible = true;
  page.pageNow = () => now;
  page.applyBoot(boot(), { ready: true, followsLoaded: true, follows: [row] });
  await page.loadAlert(EVENT);
  page.refreshFollowPresentation();
  assert.equal(page.data.alert.nowLabel, '会员权益受限');
  await page.loadFollows({ force: true });
  assert.equal(page.data.alert.nowLabel, '可取货', 'renewal or end of launch restrictions must restore the same confirmed target');
  assert.equal(rt.calls.filter(c => c.action === 'notify.detail').length, 1);
  page.onUnload();
});

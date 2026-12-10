import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { runtime } from './helpers/miniprogram-runtime.mjs';

const copy = value => JSON.parse(JSON.stringify(value));
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const boot = patch => ({
  identity: { userKey: 'consumer:user-a' },
  membership: { active: true, expiresAt: '2027-01-01T00:00:00Z' },
  notifications: { enabled: true, deliveryReady: true, templateIds: { restock: 'restock-A' } },
  collector: { state: 'running' }, subscriptions: {},
  settings: { notifyEnabled: true, dnd: { enabled: false } },
  limits: { maxFollows: 3, maxStoresPerFollow: 3 }, ...patch,
});
const grant = credits => ({ accepted: ['restock-A'], subscriptions: { 'restock-A': { credits } } });
const pageFor = (rt, data) => {
  rt.app.globalData.bootstrap = data;
  const page = rt.instance('pages/follow/index.js');
  page.setData({ followsLoaded: true, follows: [{ followId: 'f1', partNumber: 'SKU-A', status: 'active', stores: [] }] });
  page.applyBoot(data);
  return page;
};

test('subscription consent finishing after page unload is recorded once without changing retired UI', async () => {
  for (const stage of ['native', 'record']) {
    let resolve;
    const pending = new Promise(done => { resolve = done; });
    const data = boot();
    const rt = runtime(async action => action === 'notify.recordSubscription' ? (stage === 'record' ? pending : grant(1)) : data);
    rt.wx.requestSubscribeMessage = async () => stage === 'native' ? pending : { 'restock-A': 'accept' };
    const page = pageFor(rt, data), published = [];
    rt.load('utils/store.js').subscribeSubscriptions(value => published.push(value));
    const subscribing = page.onSubscribe();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    page.onUnload();
    const snapshot = copy(page.data);
    resolve(stage === 'native' ? { 'restock-A': 'accept' } : grant(1));
    await subscribing; await settle();
    assert.deepEqual(copy(page.data), snapshot, stage);
    assert.deepEqual(rt.messages, []);
    assert.equal(rt.calls.filter(call => call.action === 'notify.recordSubscription').length, 1);
    assert.equal(rt.calls.filter(call => call.action === 'user.bootstrap').length, 0);
    assert.equal(published.at(-1)['restock-A'].credits, 1);
    assert.equal(rt.storage.has('gxs_subscription_pending_v1'), false);
  }
});

test('a configured template can be authorized by a tap before sending is enabled or credentials are ready', async () => {
  for (const reason of ['notifications_disabled', 'consumer_credentials_missing', 'consumer_auth_unchecked', 'consumer_auth_failed', 'sender_missing', 'sender_unknown']) {
    const data = boot({ notifications: { enabled: reason !== 'notifications_disabled', deliveryReady: false, reason, templateIds: { restock: 'restock-A', obsolete: 'other-template' } } });
    const rt = runtime(async action => action === 'notify.recordSubscription' ? grant(1) : data);
    let prompts = 0;
    rt.wx.requestSubscribeMessage = async options => { prompts++; assert.deepEqual(copy(options.tmplIds), ['restock-A']); return { 'restock-A': 'accept' }; };
    const page = pageFor(rt, data);
    assert.equal(prompts, 0); assert.equal(rt.calls.length, 0);
    assert.match(page.data.readiness.detail, /可先点击「补充提醒次数」/);
    await page.onSubscribe(); await settle();
    assert.equal(prompts, 1, reason);
    const requests = rt.calls.filter(call => call.action === 'notify.recordSubscription');
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].payload.results, { 'restock-A': 'accept' });
    assert.equal(page.data.subscription.credits, 1);
    assert.equal(page.data.subscriptionPending, false);
    assert.equal(page.data.delivery.cls, 'warn');
    assert.equal(page.data.readiness.code, 'delivery_unready');
    assert.equal(page.data.readiness.ready, false);
    assert.match(page.data.readiness.detail, /已记录的 1 次提醒会保留/);
    assert.equal(page.data.authorizationFeedback, '');
    assert.equal(rt.messages.length, 0);
  }
});

test('a ready sender confirms recorded authorization without promising delivery', async () => {
  const data = boot();
  const rt = runtime(async action => action === 'notify.recordSubscription' ? grant(1) : data);
  const page = pageFor(rt, data);
  await page.onSubscribe(); await settle();
  assert.equal(page.data.subscription.credits, 1);
  assert.equal(page.data.authorizationFeedback, '');
  assert.doesNotMatch(page.data.authorizationFeedback, /可接收|送达|已发送/);
  assert.equal(rt.messages.length, 0);
});

test('authorization consent stays explicit; boot and unavailable-service hints do not open the native prompt', () => {
  const data = boot({ notifications: { enabled: false, templateIds: { restock: 'restock-A' } } });
  const rt = runtime(); let prompts = 0;
  rt.wx.requestSubscribeMessage = async () => { prompts++; return { 'restock-A': 'accept' }; };
  const page = pageFor(rt, data);
  page.promptSubscribe(); page.refreshReadiness();
  assert.equal(prompts, 0); assert.equal(rt.calls.length, 0); assert.equal(rt.messages.length, 0);
});

test('declining or banning the current prompt never claims that existing credits were just granted', async () => {
  for (const result of ['reject', 'ban']) {
    const data = boot({ subscriptions: { 'restock-A': { credits: 2 } } });
    const rt = runtime(async action => action === 'notify.recordSubscription' ? { ...grant(2), accepted: [] } : data);
    rt.wx.requestSubscribeMessage = async () => ({ 'restock-A': result });
    const page = pageFor(rt, data);
    await page.onSubscribe(); await settle();
    assert.equal(page.data.subscription.credits, 2);
    assert.equal(page.data.subscriptionPending, false);
    assert.equal(rt.calls.find(call => call.action === 'notify.recordSubscription').payload.results['restock-A'], result);
    assert.match(page.data.authorizationFeedback, /未授权|授权已关闭/);
    assert.doesNotMatch(page.data.authorizationFeedback, /提醒次数 +1|已记录|可接收/);
  }
});

test('a native cancellation or disabled subscription switch writes no grant and preserves recorded credits', async () => {
  for (const errMsg of ['requestSubscribeMessage:fail cancel', 'requestSubscribeMessage:fail 20004']) {
    const data = boot({ subscriptions: { 'restock-A': { credits: 2 } } });
    const rt = runtime();
    rt.wx.requestSubscribeMessage = async () => { throw { errMsg }; };
    const page = pageFor(rt, data);
    await page.onSubscribe(); await settle();
    assert.equal(rt.calls.length, 0); assert.equal(rt.storage.size, 0);
    assert.equal(page.data.subscription.credits, 2);
    assert.equal(page.data.subscribing, false); assert.equal(page.data.subscriptionPending, false);
    assert.match(page.data.authorizationFeedback, errMsg.includes('20004') ? /已关闭订阅消息总开关/ : /授权未完成/);
  }
});

test('a pending grant retries the same request without asking WeChat again while the sender is unavailable', async () => {
  const data = boot({ notifications: { enabled: true, deliveryReady: false, reason: 'consumer_credentials_missing', templateIds: { restock: 'restock-A' } } });
  let attempts = 0, prompts = 0;
  const rt = runtime(async action => {
    if (action === 'notify.recordSubscription') {
      if (++attempts === 1) throw Error('response lost after commit');
      return { ...grant(1), accepted: [], replayed: true };
    }
    return data;
  });
  rt.wx.requestSubscribeMessage = async () => { prompts++; return { 'restock-A': 'accept' }; };
  const page = pageFor(rt, data);
  await page.onSubscribe(); await settle();
  assert.equal(page.data.subscriptionPending, true);
  assert.equal(page.data.subscription.credits, 0);
  assert.match(page.data.readiness.detail, /已有授权记录待同步/);
  await page.onRetryAuthorizationSync(); await settle();
  const requests = rt.calls.filter(call => call.action === 'notify.recordSubscription');
  assert.equal(prompts, 1); assert.equal(attempts, 2);
  assert.deepEqual(requests[0].payload, requests[1].payload);
  assert.equal(page.data.subscriptionPending, false); assert.equal(rt.storage.size, 0);
  assert.equal(page.data.subscription.credits, 1); assert.equal(page.data.readiness.ready, false);
});

test('rapid taps create one native authorization and do not record consent before its response', async () => {
  const data = boot();
  const rt = runtime(async action => action === 'notify.recordSubscription' ? grant(1) : data);
  let resolveConsent, prompts = 0;
  rt.wx.requestSubscribeMessage = () => { prompts++; return new Promise(resolve => { resolveConsent = resolve; }); };
  const page = pageFor(rt, data);
  const first = page.onSubscribe();
  await page.onSubscribe(); await settle();
  assert.equal(prompts, 1); assert.equal(rt.calls.length, 0); assert.equal(page.data.subscribing, true);
  resolveConsent({ 'restock-A': 'accept' }); await first; await settle();
  assert.equal(rt.calls.filter(call => call.action === 'notify.recordSubscription').length, 1);
  assert.equal(page.data.subscribing, false);
});

test('authorization does not change membership, resume a follow or turn on the personal reminder switch', async () => {
  const data = boot({ membership: { active: false, expiresAt: '2020-01-01T00:00:00Z' }, settings: { notifyEnabled: false } });
  const rt = runtime(async action => action === 'notify.recordSubscription' ? grant(1) : data);
  const page = pageFor(rt, data);
  page.setData({ follows: [{ followId: 'f1', status: 'paused', stores: [] }] });
  await page.onSubscribe(); await settle();
  assert.equal(page.data.boot.member, false); assert.equal(page.settings.notifyEnabled, false);
  assert.equal(page.data.follows[0].status, 'paused'); assert.equal(page.data.readiness.code, 'membership');
  page.onAdd(); assert.equal(page.data.editing, false);
  assert.ok(rt.calls.every(call => ['notify.recordSubscription', 'user.bootstrap'].includes(call.action)));
});

test('an account that has not loaded cannot request or record authorization', async () => {
  const rt = runtime(); let prompts = 0;
  rt.wx.requestSubscribeMessage = async () => { prompts++; return { 'restock-A': 'accept' }; };
  const page = rt.instance('pages/follow/index.js');
  await page.onSubscribe(); await settle();
  assert.equal(prompts, 0); assert.equal(rt.calls.length, 0);
  assert.match(rt.messages.at(-1), /正在读取账户/);
});

test('the native template title comes from bootstrap configuration and clears when the field is absent', () => {
  const rt = runtime();
  const page = pageFor(rt, boot({ notifications: { enabled: false, templateTitle: '  订单状态提醒  ', templateIds: { restock: 'restock-A' } } }));
  assert.equal(page.data.boot.templateTitle, '订单状态提醒');
  page.applyBoot(boot({ notifications: { enabled: false, templateTitle: '到货通知', templateIds: { restock: 'restock-B' } } }));
  assert.equal(page.data.boot.templateTitle, '到货通知');
  page.applyBoot(boot()); assert.equal(page.data.boot.templateTitle, '');
  assert.equal(rt.messages.length, 0); assert.equal(rt.calls.length, 0);
});

test('the free empty inventory offers membership once and keeps reminder details, recovery and saved watches reachable', () => {
  const rt = runtime();
  const page = rt.instance('pages/follow/index.js');
  const template = fs.readFileSync(new URL('../miniprogram/pages/follow/index.wxml', import.meta.url), 'utf8');
  const compact = template.match(/<view wx:if="{{([^"]+)}}"\s+id="reminder-health" class="reminder-status-routine">([\s\S]*?)<\/button>/);
  assert.ok(compact);
  assert.match(compact[2], /bindtap="onToggleServiceDetails"/);
  assert.doesNotMatch(compact[2], /onViewMembership|onReadinessAction/);
  const empty = template.match(/class="card follow-empty">([\s\S]*?)<\/button>\s*<\/view>/)[1];
  assert.match(empty, /bindtap="onViewMembership"/);
  assert.match(empty, /了解会员关注服务/);
  assert.doesNotMatch(empty, /免费用户可按次查询/);
  assert.match(empty, /bindtap="openMarkets"/);
  const data = { ...page.data, readiness: { code: 'membership', action: 'membership' },
    boot: { member: false }, followsLoaded: true, follows: [], otherMarketCount: 0 };
  const isCompact = patch => vm.runInNewContext('(' + compact[1] + ')', { ...data, ...patch });
  assert.equal(isCompact({}), true);
  for (const changes of [
    { boot: { expired: true } }, { followsLoaded: false }, { follows: [{ followId: 'saved' }] }, { otherMarketCount: 1 },
    { subscription: { credits: 2 } }, { subscription: { soldoutCredits: 1 } }, { subscriptionPending: true },
    { authorization: { pendingCount: 1 } }, { authorization: { syncing: true } }, { authorization: { storageBlocked: true } },
    { authorization: { errorMessage: 'offline' } }, { authorizationFeedback: 'saved' }, { consent: { anyBlocked: true } },
    { showServiceDetails: true }, { readiness: { code: 'collector_unready' } },
  ]) assert.equal(isCompact(changes), false, JSON.stringify(changes));
  page.setData({ ...data, follows: [{ followId: 'saved' }] });
  page.onReadinessAction();
  assert.equal(rt.app.globalData.pendingMineSection, 'membership-card');
  assert.equal(rt.calls.length, 0);
});

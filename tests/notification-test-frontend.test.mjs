import test from 'node:test';
import assert from 'node:assert/strict';
import { notificationFixture, ok, TEMPLATE, REQUEST } from './helpers/notification-test-fixture.mjs';
import { runtime } from './helpers/miniprogram-runtime.mjs';
import { userKeyOf } from './helpers/fixture.mjs';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function opened(options = {}, intercept) {
  const f = await notificationFixture(options);
  const rt = runtime(async (action, payload) => {
    const result = ok(await f.call(action, payload));
    return intercept ? intercept(action, result) : result;
  });
  let prompts = 0;
  rt.wx.requestSubscribeMessage = async ({ tmplIds }) => { prompts++; return { [tmplIds[0]]: 'accept' }; };
  const page = rt.instance('pages/notification-test/index.js'); await page.onLoad(); await page.onShow();
  return { f, rt, page, prompts: () => prompts };
}

test('opening the test page never sends; an explicit authorized tap consumes one finite credit', async () => {
  const { f, rt, page, prompts } = await opened();
  assert.equal(f.messages.length, 0); assert.equal(prompts(), 0);
  await page.onStart();
  assert.equal(prompts(), 1); assert.equal(f.messages.length, 1);
  assert.equal(page.data.balance, 1); assert.equal(page.data.test.status, 'accepted');
  assert.match(page.data.statusNote, /不代表已送达/); assert.equal(page.data.test.feedback, null);
  assert.equal(page.data.progress[0].state, 'done'); assert.equal(page.data.progress[1].state, 'done');
  assert.equal(page.data.progress[2].state, 'pending', 'provider acceptance never marks a device receipt');
  assert.equal(rt.calls.filter(call => call.action === 'notificationTest.feedback').length, 0);
  assert.equal(page.data.receiptLabel, '本次测试');
  assert.equal(page.data.receiptTime, '2026-09-15 10:00:00');
  await page.onCheck(); assert.equal(f.messages.length, 1);
  assert.equal(page.data.receiptLabel, '本次测试');
  await page.onFeedback({ currentTarget: { dataset: { outcome: 'received' } } });
  assert.equal(page.data.test.feedback, 'received'); assert.match(page.data.feedbackNote, /你确认收到了/);
  assert.equal(page.data.progress[2].state, 'done');
});

test('opening Mine the next day displays the previous receipt and its Beijing date without another send', async () => {
  const { f, page } = await opened();
  await page.onStart(); const previous = page.data.test.requestId;
  page.onUnload(); f.advance(86400000);
  const rt = runtime(async (action, payload) => ok(await f.call(action, payload)));
  const next = rt.instance('pages/notification-test/index.js');
  await next.onLoad({ from: 'mine' }); await next.onShow(); await next.onCheck();
  assert.equal(next.data.test.requestId, previous);
  assert.equal(next.data.receiptLabel, '上次测试');
  assert.equal(next.data.receiptTime, '2026-09-15 10:00:00');
  assert.equal(next.data.receiptTimeLabel, '结果记录于 {0}（北京时间）');
  assert.equal(next.data.balance, 1); assert.equal(f.messages.length, 1);
  assert.ok(rt.calls.every(({ action, payload }) => action === 'notificationTest.status' && !payload.presented));
  assert.equal(next.onShareAppMessage().path, '/pages/query/index?from=share_test');
  assert.equal(next.onShareTimeline().query, 'from=share_timeline');
  rt.wx.requestSubscribeMessage = async () => ({ [TEMPLATE]: 'accept' });
  await next.onStart(); await next.onCheck();
  assert.notEqual(next.data.test.requestId, previous);
  assert.equal(next.data.receiptLabel, '本次测试');
  assert.equal(next.data.receiptTime, '2026-09-16 10:00:00');
  assert.equal(next.data.balance, 0); assert.equal(f.messages.length, 2);
});

test('receipt shows settlement across Beijing midnight, falling back to the start only when settlement is missing', async () => {
  const f = await notificationFixture();
  f.state.now = new Date('2026-09-15T15:59:00Z');
  const requestId = 'beijing-midnight-receipt';
  await f.authorize(requestId); f.advance(120000);
  ok(await f.call('notificationTest.send', { requestId }));
  let legacy = false;
  const rt = runtime(async (action, payload) => {
    const result = ok(await f.call(action, payload));
    if (legacy && result.test) result.test.settledAt = null;
    return result;
  });
  const page = rt.instance('pages/notification-test/index.js');
  await page.onLoad({ from: 'mine' }); await page.onShow();
  assert.equal(page.data.receiptLabel, '上次测试');
  assert.equal(page.data.receiptTimeLabel, '结果记录于 {0}（北京时间）');
  assert.equal(page.data.receiptTime, '2026-09-16 00:01:00');
  legacy = true; await page.onCheck();
  assert.equal(page.data.receiptTimeLabel, '发起于 {0}（北京时间）');
  assert.equal(page.data.receiptTime, '2026-09-15 23:59:00');
  assert.equal(page.data.receiptLabel, '上次测试'); assert.equal(f.messages.length, 1);
});

test('lost send response is recovered with the same ID and no second authorization, message or debit', async () => {
  let lose = true;
  const { f, rt, page, prompts } = await opened({}, (action, result) => {
    if (action === 'notificationTest.send' && lose) { lose = false; throw Object.assign(Error('response lost'), { code: 'call_failed' }); }
    return result;
  });
  await page.onStart();
  assert.equal(page.data.canContinue, true); assert.equal(f.messages.length, 1);
  const before = rt.calls.length, id = page.pending.requestId;
  assert.equal(page.data.needsStatusCheck, true);
  await page.onContinue();
  assert.deepEqual(rt.calls.slice(before).map(call => [call.action, call.payload.requestId]), [['notificationTest.status', id]]);
  assert.equal(page.data.test.status, 'accepted'); assert.equal(page.data.balance, 1);
  assert.equal(f.messages.length, 1); assert.equal(prompts(), 1);
  assert.equal(rt.calls.filter(call => call.action === 'notificationTest.send').length, 1);
});

test('declined native authorization and unavailable local storage never initiate sending', async () => {
  const { f, rt, page } = await opened();
  rt.wx.requestSubscribeMessage = async ({ tmplIds }) => ({ [tmplIds[0]]: 'reject' });
  await page.onStart();
  assert.equal(page.data.test.status, 'needs_authorization'); assert.equal(page.data.balance, 2); assert.equal(f.messages.length, 0);
  rt.wx.setStorageSync = () => { throw Error('full'); };
  await page.onStart();
  assert.match(page.data.error, /无法保存/); assert.equal(f.messages.length, 0);
  assert.equal(rt.calls.filter(call => call.action === 'notificationTest.send').length, 0);
});

test('a cold message entry accepts the matching identity hydrated while reading its receipt', async () => {
  const f = await notificationFixture();
  const requestId = 'cold-message-entry-001';
  await f.authorize(requestId); ok(await f.call('notificationTest.send', { requestId }));
  const wait = deferred();
  const rt = runtime(async (action, payload) => { await wait.promise; return ok(await f.call(action, payload)); });
  const page = rt.instance('pages/notification-test/index.js');
  const opening = page.onLoad({ requestId });
  await page.onShow();
  rt.app.globalData.bootstrap = { identity: { userKey: userKeyOf() } };
  wait.resolve(); await opening; await new Promise(setImmediate);
  assert.equal(page.data.ready, true);
  assert.equal(page.data.test.requestId, requestId);
  assert.equal(page.data.receiptLabel, '此消息对应的测试');
  assert.equal(page.data.test.feedback, null);
  assert.ok(rt.calls.every(row => row.action === 'notificationTest.status'));
});

test('a different identity arriving during cold start cannot display the previous receipt', async () => {
  const wait = deferred();
  const rt = runtime(() => wait.promise);
  const page = rt.instance('pages/notification-test/index.js');
  const reading = page.onLoad(); await page.onShow();
  rt.app.globalData.bootstrap = { identity: { userKey: 'new-owner' } };
  wait.resolve({ userKey: 'old-owner', ready: true, test: { status: 'accepted', requestId: 'old-receipt' } });
  await reading;
  assert.equal(page.data.test, null);
  assert.equal(page.data.ready, false);
  assert.equal(page.data.loading, false);
  assert.match(page.data.error, /微信账号已变化/);
});

test('a failed storage write after consent cannot resume an unrecorded decision', async () => {
  const { f, rt, page } = await opened();
  const save = rt.wx.setStorageSync;
  rt.wx.setStorageSync = (key, value) => {
    if (value?.decision === 'accept') throw Error('full');
    save(key, value);
  };
  await page.onStart();
  assert.match(page.data.error, /无法保存/);
  await page.onContinue();
  assert.equal(page.data.canContinue, false);
  assert.equal(f.messages.length, 0);
  assert.equal(page.data.balance, 2);
  assert.ok(rt.calls.every(row => row.action === 'notificationTest.status'));
  rt.wx.setStorageSync = save;
  await page.onStart();
  assert.equal(f.messages.length, 1);
  assert.equal(page.data.balance, 1);
});

test('a member with no finite quota cannot bypass the test cost', async () => {
  const { page, f, prompts } = await opened({ member: true, credits: 0 });
  await page.onStart();
  assert.equal(page.data.balance, 0); assert.equal(prompts(), 0); assert.equal(f.messages.length, 0);
});

test('uncertain outcome stays charged and requires explicit feedback plus a fresh tap for a new test', async () => {
  const { f, rt, page, prompts } = await opened({ send: async () => { throw Error('timeout'); } });
  await page.onStart();
  const original = page.data.test.requestId;
  assert.equal(page.data.test.status, 'uncertain'); assert.equal(page.data.blocked, true);
  await page.onStart(); await page.onContinue(); assert.equal(f.messages.length, 1);
  await page.onFeedback({ currentTarget: { dataset: { outcome: 'not_received' } } });
  assert.equal(page.data.test.status, 'uncertain'); assert.equal(page.data.balance, 1);
  assert.equal(f.messages.length, 1, 'feedback does not send another test');
  await page.onStart();
  assert.notEqual(page.data.test.requestId, original); assert.equal(page.data.balance, 0);
  assert.equal(f.messages.length, 2); assert.equal(prompts(), 2);
  assert.equal(rt.calls.filter(call => call.action === 'notificationTest.send').length, 2);
});

test('definite WeChat authorization failure shows the refund and new authorization guidance', async () => {
  const { f, page } = await opened({ send: async () => ({ errcode: 43101 }) });
  await page.onStart();
  assert.equal(page.data.test.status, 'failed'); assert.equal(page.data.test.refunded, 1); assert.equal(page.data.balance, 2);
  assert.match(page.data.statusNote, /授权已失效/); assert.match(page.data.statusTitle, /次数已退回/); assert.equal(f.messages.length, 1);
});

test('a test-message landing records only detail viewing, without sending or inventing received feedback', async () => {
  const { f, page } = await opened(); await page.onStart();
  const requestId = page.data.test.requestId;
  page.onUnload();
  const rt = runtime(async (action, payload) => ok(await f.call(action, payload)));
  const reopened = rt.instance('pages/notification-test/index.js');
  await reopened.onLoad({ requestId });
  await reopened.onShow(); await new Promise(setImmediate);
  assert.equal(reopened.data.test.firstOpenedAt, f.state.now.toISOString());
  assert.equal(reopened.data.receiptLabel, '此消息对应的测试');
  assert.equal(reopened.data.test.feedback, null); assert.equal(f.messages.length, 1);
  assert.ok(rt.calls.some(call => call.action === 'notificationTest.status' && call.payload.presented === true));
});

test('opening an old test card preserves a different unfinished local test and requires viewing it before continuing', async () => {
  const f = await notificationFixture();
  const oldId = 'old-accepted-test-001', pendingId = 'new-authorized-test-002';
  await f.authorize(oldId); ok(await f.call('notificationTest.send', { requestId: oldId }));
  await f.authorize(pendingId);
  const rt = runtime(async (action, payload) => ok(await f.call(action, payload)));
  const storageKey = `gxs_notification_test_v1:${encodeURIComponent(userKeyOf())}`;
  rt.storage.set(storageKey, { requestId: pendingId, templateId: TEMPLATE, decision: 'accept' });
  const page = rt.instance('pages/notification-test/index.js'); await page.onLoad({ requestId: oldId }); await page.onShow();
  assert.equal(page.data.test.requestId, oldId); assert.equal(page.data.pendingOther, true); assert.equal(page.data.canContinue, false);
  assert.equal(rt.storage.get(storageKey).requestId, pendingId);
  await page.onStart(); await page.onContinue(); assert.equal(f.messages.length, 1);
  await page.onViewPending();
  assert.equal(page.data.test.requestId, pendingId); assert.equal(page.data.canContinue, true); assert.equal(page.data.pendingOther, false);
  assert.equal(page.data.receiptLabel, '待继续的测试');
  assert.equal(page.data.receiptTimeLabel, '发起于 {0}（北京时间）');
  assert.equal(page.data.test.firstOpenedAt, null, 'local recovery does not invent a message-card opening');
  assert.equal(f.messages.length, 1);
  await page.onContinue();
  assert.equal(page.data.test.status, 'accepted'); assert.equal(page.data.balance, 0); assert.equal(f.messages.length, 2);
  assert.equal(page.data.receiptLabel, '继续的原测试');
  await page.onCheck(); assert.equal(page.data.receiptLabel, '继续的原测试');
  assert.equal(rt.storage.has(storageKey), false);
});

test('expired local authorization becomes a fresh uncharged authorization choice on show', async () => {
  const { f, rt, page } = await opened();
  const pending = { requestId: 'expired-local-test-001', templateId: TEMPLATE, decision: 'accept' };
  page.savePending(pending); await f.authorize(pending.requestId);
  f.advance(10 * 60000 + 1); page.onHide(); await page.onShow();
  assert.equal(page.data.test.status, 'needs_authorization'); assert.equal(page.data.canContinue, false);
  assert.match(page.data.statusNote, /尚未扣次/); assert.equal(page.data.balance, 2);
  assert.equal(rt.storage.has(page.storageKey), false); assert.equal(f.messages.length, 0);
  await page.onStart(); assert.equal(page.data.balance, 1); assert.equal(f.messages.length, 1);
  assert.notEqual(page.data.test.requestId, pending.requestId);
});

test('leaving during native authorization saves the decision but sends only after an explicit visible continue', async () => {
  const { f, rt, page } = await opened(); const permission = deferred();
  rt.wx.requestSubscribeMessage = () => permission.promise;
  const started = page.onStart(); page.onHide(); permission.resolve({ [TEMPLATE]: 'accept' }); await started;
  assert.equal(f.messages.length, 0); assert.equal(rt.calls.filter(call => call.action === 'notificationTest.authorize').length, 0);
  assert.equal(page.pending.decision, 'accept'); assert.equal(page.data.canContinue, true);
  await page.onContinue(); assert.equal(f.messages.length, 0);
  await page.onShow(); assert.equal(f.messages.length, 0); assert.equal(page.data.canContinue, true);
  await page.onContinue(); assert.equal(f.messages.length, 1); assert.equal(page.data.balance, 1);
});

test('leaving while the server saves authorization prevents the following send until a visible tap', async () => {
  const reached = deferred(), release = deferred();
  const { f, rt, page } = await opened({}, async (action, result) => {
    if (action === 'notificationTest.authorize') { reached.resolve(); await release.promise; }
    return result;
  });
  const started = page.onStart(); await reached.promise; page.onHide(); release.resolve(); await started;
  assert.equal(f.messages.length, 0); assert.equal(rt.calls.filter(call => call.action === 'notificationTest.send').length, 0);
  await page.onShow(); assert.equal(page.data.canContinue, true); assert.equal(f.messages.length, 0);
  await page.onContinue(); assert.equal(f.messages.length, 1); assert.equal(page.data.balance, 1);
});

test('failed authorization is explained and an empty result check keeps the same recoverable ID', async () => {
  const f = await notificationFixture(); let broken = true;
  const rt = runtime(async (action, payload) => {
    if (broken && action === 'notificationTest.authorize') throw Object.assign(Error('测试通知服务尚未准备好'), { code: 'test_storage_unavailable' });
    return ok(await f.call(action, payload));
  });
  const page = rt.instance('pages/notification-test/index.js'); await page.onLoad();
  await page.onShow();
  await page.onStart(); const id = page.pending.requestId;
  assert.match(page.data.error, /服务尚未准备好/); assert.equal(f.messages.length, 0);
  await page.onContinue(); assert.match(page.data.error, /服务尚未准备好/);
  await page.onCheck(); assert.match(page.data.checkNote, /尚未查到这次测试记录/);
  assert.equal(page.pending.requestId, id); assert.equal(page.data.canContinue, true);
  assert.equal(page.data.balance, 2); assert.equal(f.messages.length, 0);
  broken = false; await page.onContinue();
  assert.equal(page.data.test.requestId, id); assert.equal(page.data.test.status, 'accepted');
  assert.equal(page.data.balance, 1); assert.equal(f.messages.length, 1);
});

test('a check without any original record gives visible feedback and never sends', async () => {
  const { page, f } = await opened(); await page.onCheck();
  assert.match(page.data.checkNote, /尚无测试记录/); assert.equal(f.messages.length, 0);
});

test('unavailable status disables sending and preserves the backend error instead of blaming the network', async () => {
  const rt = runtime(async () => { throw Object.assign(Error('missing action'), { code: 'unknown_action' }); });
  const page = rt.instance('pages/notification-test/index.js'); await page.onLoad();
  assert.equal(page.data.ready, false); assert.equal(page.data.loading, false);
  assert.match(page.data.error, /尚未更新完成/); await page.onStart();
  assert.equal(rt.calls.filter(row => row.action === 'notificationTest.authorize').length, 0);
});

test('a hung status read times out visibly and a later response cannot overwrite a successful retry', async () => {
  const f = await notificationFixture(), first = deferred(); let hang = true;
  const rt = runtime(async (action, payload) => hang ? first.promise : ok(await f.call(action, payload)));
  const page = rt.instance('pages/notification-test/index.js'); const opening = page.onLoad();
  assert.equal(page.data.loading, true); await rt.nextTimer(); await opening;
  assert.equal(page.data.loading, false); assert.match(page.data.error, /暂时无法读取/);
  hang = false; await page.onCheck(); assert.equal(page.data.ready, true);
  first.resolve({ ready: false, balance: 0 }); await Promise.resolve(); await Promise.resolve();
  assert.equal(page.data.ready, true); assert.equal(page.data.balance, 2);
});

test('a hung send releases the buttons without losing its ID and only checks the original operation on retry', async () => {
  const response = deferred(), reached = deferred(); let hang = true;
  const { page, rt, f } = await opened({}, (action, result) => {
    if (action === 'notificationTest.send' && hang) { reached.resolve(); return response.promise; }
    return result;
  });
  const start = page.onStart(); await reached.promise; const id = page.pending.requestId;
  await rt.nextTimer(); await start;
  assert.equal(page.data.busy, false); assert.equal(page.data.canContinue, true);
  assert.match(page.data.error, /发送结果尚未确认/); assert.equal(page.pending.requestId, id);
  hang = false; await page.onContinue();
  assert.equal(page.data.test.status, 'accepted'); assert.equal(f.messages.length, 1); assert.equal(page.data.balance, 1);
  response.resolve({ test: { requestId: id, status: 'sending' }, balance: 0 }); await Promise.resolve(); await Promise.resolve();
  assert.equal(page.data.test.status, 'accepted'); assert.equal(page.data.balance, 1);
});

test('an unresolved latest server test is not hidden by a different local authorization', async () => {
  const { f, rt, page } = await opened({ send: async () => { throw Error('timeout'); } });
  await page.onStart(); const original = page.data.test.requestId;
  page.savePending({ requestId: 'another-unsaved-local-001', templateId: TEMPLATE, decision: 'accept' });
  await page.onCheck();
  assert.equal(page.data.test.requestId, original); assert.equal(page.data.blocked, true);
  assert.equal(page.data.canContinue, false); assert.match(page.data.checkNote, /结果尚未确认/);
  assert.equal(f.messages.length, 1);
  assert.equal(rt.calls.filter(row => row.action === 'notificationTest.status' && row.payload.requestId === 'another-unsaved-local-001').length, 0);
});

test('preloaded test-message details do not count as opened until the page is visible', async () => {
  const f = await notificationFixture(); await f.authorize('visible-test-message-001');
  await f.call('notificationTest.send', { requestId: 'visible-test-message-001' });
  const rt = runtime(async (action, payload) => ok(await f.call(action, payload)));
  const page = rt.instance('pages/notification-test/index.js');
  await page.onLoad({ requestId: 'visible-test-message-001' }); await new Promise(setImmediate);
  assert.equal(page.data.test.firstPresentedAt, null);
  assert.equal(rt.calls.filter(item => item.payload.presented).length, 0);
  await page.onShow(); await new Promise(setImmediate);
  assert.equal(page.data.test.firstPresentedAt, f.state.now.toISOString());
  assert.equal(page.data.test.feedback, null);
  assert.equal(rt.calls.filter(item => item.payload.presented).length, 1);
  await page.onCheck(); await new Promise(setImmediate);
  assert.equal(rt.calls.filter(item => item.payload.presented).length, 1);
  assert.equal(f.messages.length, 1);
});

test('failed test-message analytics cannot hide the result or lock buttons, and retries on a visible revisit', async () => {
  const f = await notificationFixture(); const requestId = 'retry-test-open-001'; await f.authorize(requestId); await f.call('notificationTest.send', { requestId });
  let offline = true;
  const rt = runtime(async (action, payload) => {
    if (payload.presented && offline) throw Error('analytics offline');
    return ok(await f.call(action, payload));
  });
  const page = rt.instance('pages/notification-test/index.js'); await page.onLoad({ requestId }); await page.onShow(); await new Promise(setImmediate);
  assert.equal(page.data.test.status, 'accepted'); assert.equal(page.data.loading, false); assert.equal(page.data.error, null);
  assert.equal(page.data.test.firstPresentedAt, null);
  offline = false; page.onHide(); await page.onShow(); await new Promise(setImmediate);
  assert.equal(page.data.test.firstPresentedAt, f.state.now.toISOString()); assert.equal(f.messages.length, 1);
});

test('a stale in-flight status cannot race with and overwrite newly submitted receipt feedback', async () => {
  let hold = false; const response = deferred(), reached = deferred();
  const { page, rt } = await opened({ send: async () => { throw Error('unknown'); } }, (action, result) => {
    if (hold && action === 'notificationTest.status') { reached.resolve(); return response.promise.then(() => result); }
    return result;
  });
  await page.onStart(); hold = true;
  const checking = page.onCheck(); await reached.promise;
  await page.onFeedback({ currentTarget: { dataset: { outcome: 'not_received' } } });
  assert.equal(rt.calls.filter(item => item.action === 'notificationTest.feedback').length, 0);
  response.resolve(); await checking;
  await page.onFeedback({ currentTarget: { dataset: { outcome: 'not_received' } } });
  assert.equal(page.data.test.feedback, 'not_received'); assert.equal(page.data.blocked, false);
  assert.equal(rt.calls.filter(item => item.action === 'notificationTest.feedback').length, 1);
});

test('server authorization remains continuable after local storage loss without another native prompt', async () => {
  const f = await notificationFixture(); const requestId = 'server-authorized-no-cache'; await f.authorize(requestId);
  let prompts = 0;
  const rt = runtime(async (action, payload) => ok(await f.call(action, payload)));
  rt.wx.requestSubscribeMessage = async () => { prompts++; throw Error('must reuse existing consent'); };
  const page = rt.instance('pages/notification-test/index.js'); await page.onLoad(); await page.onShow();
  assert.equal(page.data.canContinue, true); assert.equal(page.pending.requestId, requestId);
  assert.equal(f.messages.length, 0); assert.equal(page.data.balance, 2);
  await page.onContinue();
  assert.equal(prompts, 0); assert.equal(f.messages.length, 1); assert.equal(page.data.balance, 1);
});

test('feedback for an unresolved send preserves another pending authorization for explicit recovery', async () => {
  const { f, page } = await opened({ send: async () => { throw Error('unknown'); } });
  await page.onStart(); const original = page.data.test.requestId;
  page.savePending({ requestId: 'next-local-authorized-001', templateId: TEMPLATE, decision: 'accept' });
  await page.onCheck(); assert.equal(page.data.test.requestId, original);
  assert.equal(page.data.blocked, true); assert.equal(page.data.pendingOther, false);
  await page.onFeedback({ currentTarget: { dataset: { outcome: 'not_received' } } });
  assert.equal(page.data.pendingOther, true);
  await page.onStart(); assert.equal(page.pending.requestId, 'next-local-authorized-001');
  await page.onViewPending(); assert.equal(page.data.canContinue, true);
  await page.onContinue(); assert.equal(page.data.test.requestId, 'next-local-authorized-001');
  assert.equal(f.messages.length, 2); assert.equal(page.data.balance, 0);
});

test('zero-credit tests request native consent and refresh their price before retrying a revoked exemption', async () => {
  const owner = 'test-owner';
  let cost = 0, prompts = 0;
  const attempts = [];
  const rt = runtime(async (action, payload) => {
    const result = { userKey: owner, balance: 0, quotaRevision: 1 };
    if (action === 'notificationTest.status') return { ...result, ready: true, templateId: TEMPLATE, cost };
    if (action === 'notificationTest.authorize') return { ...result, test: { requestId: payload.requestId, status: 'authorized' } };
    assert.equal(action, 'notificationTest.send');
    attempts.push({ requestId: payload.requestId, maxCost: payload.maxCost });
    if (cost > payload.maxCost) throw Object.assign(Error('fee changed'), { code: 'query_cost_changed' });
    return { ...result, test: { requestId: payload.requestId, status: 'failed', reason: 'needs_authorization', charged: 0, refunded: 0 } };
  });
  rt.wx.requestSubscribeMessage = async () => { prompts++; return { [TEMPLATE]: 'accept' }; };
  const page = rt.instance('pages/notification-test/index.js');
  await page.onLoad(); await page.onShow();
  await page.onStart();
  assert.equal(prompts, 1);
  assert.equal(attempts[0].maxCost, 0);
  assert.equal(page.data.statusTitle, '发送失败');
  assert.doesNotMatch(page.data.statusNote, /已退回/);
  cost = 1;
  await page.onStart();
  assert.equal(attempts[1].maxCost, 0);
  assert.equal(page.data.ready, false);
  await page.onContinue();
  assert.equal(attempts.length, 2);
  await page.onCheck();
  assert.equal(page.data.cost, 1);
  assert.equal(page.data.canContinue, true);
});

test('an authorized test without credit goes straight to sign-in and resumes its original ID once', async () => {
  const f = await notificationFixture({ credits: 0 });
  await f.authorize(REQUEST);
  const rt = runtime(async (action, payload) => ok(await f.call(action, payload)));
  const boot = await rt.load('utils/store.js').getBootstrap();
  const page = rt.instance('pages/notification-test/index.js');
  const returned = rt.instance('pages/notification-test/index.js');
  await page.onLoad(); await page.onShow();
  const before = rt.calls.length;
  assert.equal(page.data.test.status, 'authorized');
  assert.equal(page.data.balance, 0);
  await page.onContinue(); await page.onContinue();
  assert.equal(rt.calls.length, before);
  assert.equal(f.messages.length, 0);
  const staged = rt.load('utils/journey-context.js').peekTestReturn();
  assert.equal(staged.requestId, REQUEST);
  assert.equal(staged.ownerUserKey, boot.identity.userKey);
  page.onHide(); page.onUnload();
  const mine = rt.instance('pages/mine/index.js');
  await mine.onLoad(); await mine.onShow(); await mine.onSignin();
  let destination;
  rt.wx.navigateTo = options => { destination = options.url; options.success({}); options.complete({}); };
  mine.onReturnToTest();
  assert.match(destination, new RegExp('requestId=' + REQUEST + '&resume=1$'));
  mine.onHide();
  const query = Object.fromEntries(new URLSearchParams(destination.split('?')[1]));
  await Promise.all([returned.onLoad(query), returned.onShow()]);
  assert.equal(returned.data.balance, 1);
  const afterSignin = rt.calls.length;
  await Promise.all([returned.onContinue(), returned.onContinue()]);
  assert.deepEqual(rt.calls.slice(afterSignin).map(call => [call.action, call.payload.requestId]), [['notificationTest.send', REQUEST]]);
  assert.equal(returned.data.balance, 0);
  assert.equal(f.messages.length, 1);
});

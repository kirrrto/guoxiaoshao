import { registeredPages } from '../tools/lib/mini-packages.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createFixture } from './helpers/fixture.mjs';
import { isolatedAccountUi } from './helpers/isolated-account-ui.mjs';
import { runtime as miniRuntime } from './helpers/miniprogram-runtime.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../miniprogram');
const clone = value => JSON.parse(JSON.stringify(value));
const boot = () => ({ identity: { isAdmin: true, userKey: 'consumer:user', openidMasked: 'user…1234' },
  membership: { active: false, remainingMs: 0 }, quota: { balance: 1, tasksDoneToday: [] }, tasks: [],
  collector: { state: 'not_deployed' }, memberProduct: { priceFen: 900, paymentReason: 'payment_not_enabled' },
  limits: { maxFollows: 3, maxStoresPerFollow: 3 }, followCount: 0 });
const forbidden = () => Object.assign(new Error('需要管理员权限'), { code: 'forbidden' });

function runtime(pageName, handler = async action => action === 'notify.list' ? { notifications: [] } : { orders: [] }) {
  const pageRoot = pageName === 'admin' ? path.resolve(root, '../tools/admin-miniprogram/miniprogram') : root;
  let definition;
  const calls = [], bootstrapCalls = [], messages = [];
  const api = { call: async (action, payload) => { calls.push({ action, payload }); return handler(action, payload); }, showError: error => messages.push(error.message), toast: message => messages.push(message) };
  const store = { getBootstrap: async (options = {}) => { bootstrapCalls.push(options); return boot(); }, invalidateBootstrap() {}, invalidateFollows() {}, publishQuota() {}, subscribeQuota: () => () => {} };
  const wx = { stopPullDownRefresh() {}, switchTab() {}, showModal() {}, setClipboardData() {} };
  const sandbox = { console, Date, Promise, wx, Page: value => { definition = value; }, require: name => name.endsWith('/api') ? api : name.endsWith('/store') ? store : name.endsWith('/operation') ? { begin: () => 'grant-test', finish() {}, uncertain: () => false } : isolatedAccountUi(name, wx) || require(path.join(pageRoot, 'pages', pageName, name)) };
  vm.runInNewContext(fs.readFileSync(path.join(pageRoot, 'pages', pageName, 'index.js'), 'utf8'), sandbox);
  const page = { ...definition, data: clone(definition.data) };
  page.setData = patch => { for (const [key, value] of Object.entries(patch)) { const parts = key.split('.'); let target = page.data; for (const part of parts.slice(0, -1)) target = target[part] || (target[part] = {}); target[parts.at(-1)] = value; } };
  return { page, calls, bootstrapCalls, messages };
}

test('account tab only fetches visible histories and reuses their results', async () => {
  const rt = runtime('mine');
  await rt.page.onLoad();
  await rt.page.onShow();
  await rt.page.onShow();
  assert.equal(rt.calls.filter(c => c.action === 'notify.list').length, 0);
  await rt.page.refresh({ quiet: true, force: true });
  assert.equal(rt.calls.length, 0);
  await rt.page.onToggleNotifications();
  await rt.page.onToggleNotifications();
  await rt.page.onToggleNotifications();
  assert.equal(rt.calls.filter(c => c.action === 'notify.list').length, 1);
  assert.equal(rt.calls.filter(c => c.action === 'member.status').length, 0);
  assert.deepEqual(rt.bootstrapCalls.map(options => options.force), [false, false, false, true]);
  await rt.page.onToggleOrders();
  await rt.page.onToggleOrders();
  await rt.page.onToggleOrders();
  assert.equal(rt.calls.filter(c => c.action === 'member.status').length, 1);
  await rt.page.refresh({ quiet: true, force: true });
  assert.equal(rt.calls.filter(c => c.action === 'notify.list').length, 2);
  assert.equal(rt.calls.filter(c => c.action === 'member.status').length, 2);
  assert.equal(rt.bootstrapCalls.at(-1).force, true);
});

test('a known account change hides cached reminders even if the returning tab cannot refresh', async () => {
  let userKey = 'consumer:A', offline = false;
  const rt = miniRuntime(async action => {
    if (action === 'user.bootstrap') {
      if (offline) throw Error('timeout');
      return { ...boot(), identity: { userKey } };
    }
    if (action === 'notify.list') return { notifications: [{ id: userKey }] };
    return {};
  });
  const mine = rt.instance('pages/mine/index.js');
  const store = rt.load('utils/store.js');
  await mine.onLoad();
  await mine.onToggleNotifications();
  assert.equal(mine.data.notifications[0].id, 'consumer:A');
  await mine.onToggleNotifications();
  mine.onHide();

  // Another tab confirmed B. Invalidating its cached bootstrap keeps the known owner.
  userKey = 'consumer:B';
  await store.refreshBootstrap();
  store.invalidateBootstrap();
  assert.equal(store.currentQuotaOwner(), userKey);
  offline = true;
  await mine.onShow();
  await mine.onToggleNotifications();
  assert.equal(mine.data.notifications.length, 0, 'A’s reminder history must stay inaccessible');
  assert.equal(rt.calls.filter(c => c.action === 'notify.list').length, 1, 'wait until B is verified on this page');

  offline = false;
  await mine.refresh({ force: true });
  if (!mine.data.showNotifications) await mine.onToggleNotifications();
  assert.equal(mine.data.notifications[0].id, 'consumer:B');
});

test('an account change during a reminder read rejects the previous response and prevents a stale retry', async () => {
  let owner = 'consumer:A', release;
  const rt = miniRuntime(async action => {
    if (action === 'user.bootstrap') return { ...boot(), identity: { userKey: owner } };
    if (action === 'notify.list') return new Promise(resolve => { release = resolve; });
    throw Error(action);
  });
  const mine = rt.instance('pages/mine/index.js');
  await mine.onLoad();
  const pending = mine.onToggleNotifications();
  owner = 'consumer:B';
  await rt.load('utils/store.js').refreshBootstrap();
  release({ notifications: [{ id: 'old' }], clearBefore: 'old-cursor' });
  await pending;
  assert.equal(mine.data.notifications.length, 0);
  assert.equal(mine.data.notificationsClearBefore, null);
  assert.equal(mine.data.boot, null);
  assert.equal(mine.data.ready, false);
  assert.match(mine.data.loadError, /账户已变化/);
  await mine.applyNotificationAction({ type: 'delete', id: 'old' });
  assert.equal(rt.calls.some(c => c.action === 'notify.delete'), false);
});

test('a forced refresh with reminders collapsed retires an older in-flight list', async () => {
  let complete, reads = 0;
  const rt = miniRuntime(async action => {
    if (action === 'user.bootstrap') return boot();
    if (action !== 'notify.list') return {};
    if (++reads === 1) return new Promise(resolve => { complete = resolve; });
    return { notifications: [{ id: 'fresh' }] };
  });
  const mine = rt.instance('pages/mine/index.js');
  await mine.onLoad();
  const pending = mine.onToggleNotifications();
  await mine.onToggleNotifications();
  await mine.refresh({ quiet: true, force: true });
  assert.equal(reads, 1, 'refresh should not fetch a collapsed history');
  complete({ notifications: [{ id: 'old' }] });
  await pending;
  assert.equal(mine.data.notificationsLoading, false);
  await mine.onToggleNotifications();
  assert.equal(reads, 2, 'reopening must load after the forced refresh');
  assert.equal(mine.data.notifications[0].id, 'fresh');
});

test('overlapping account refreshes share the pending request', async () => {
  let finish, started;
  const pendingStarted = new Promise(resolve => { started = resolve; });
  const rt = runtime('mine', () => new Promise(resolve => { finish = resolve; started(); }));
  rt.page.data.showNotifications = true;
  const a = rt.page.refresh();
  await pendingStarted;
  const b = rt.page.refresh({ quiet: true });
  assert.equal(rt.bootstrapCalls.length, 1);
  assert.equal(rt.calls.length, 1);
  finish({ notifications: [] });
  await Promise.all([a, b]);
  assert.equal(rt.page.data.ready, true);
  assert.equal(rt.page.data.notificationsLoading, false);
});

test('failed account records show retryable errors instead of claiming no records', async () => {
  const rt = runtime('mine', async () => { throw Error('timeout'); });
  await rt.page.onLoad();
  await rt.page.onToggleNotifications();
  await rt.page.onToggleOrders();
  assert.equal(rt.page.data.ready, true);
  assert.match(rt.page.data.notificationsError, /失败/);
  assert.match(rt.page.data.ordersError, /失败/);
  assert.equal(rt.page.data.notificationsLoading, false);
  assert.equal(rt.page.data.ordersLoading, false);
});

test('cached admin identity never reveals admin controls before server authorization', async () => {
  const rt = runtime('admin', async () => { throw forbidden(); });
  await rt.page.onLoad();
  assert.equal(rt.page.data.allowed, false);
  assert.equal(rt.page.data.checked, true);
  assert.equal(rt.page.data.stats, null);
  assert.equal(rt.page.data.configText, '');
  assert.deepEqual(rt.calls.map(c => c.action), ['admin.stats']);
  assert.equal(rt.bootstrapCalls.length, 0);
  await rt.page.onGrantMembership();
  await rt.page.onGrantCredits();
  await rt.page.onSaveConfig();
  assert.equal(rt.calls.length, 1);
});

test('admin access rechecks on returning and removes previously loaded data if revoked', async () => {
  let revoked = false;
  const rt = runtime('admin', async action => {
    if (revoked) throw forbidden();
    return action === 'admin.stats' ? { users: 12, serverTime: '2026-09-15T00:00:00Z' } : { config: { announcement: 'private configuration', adminUserKeys: ['private:user'] } };
  });
  await rt.page.onLoad();
  assert.equal(rt.page.data.allowed, true);
  assert.match(rt.page.data.configText, /private configuration/);
  assert.doesNotMatch(rt.page.data.configText, /adminUserKeys|private:user/);
  assert.equal(rt.bootstrapCalls.length, 0, 'developer-tool operators need no consumer bootstrap');
  rt.page.data.lookupText = 'previous user details';
  revoked = true;
  await rt.page.onShow();
  assert.equal(rt.page.data.allowed, false);
  assert.equal(rt.page.data.configText, '');
  assert.equal(rt.page.data.lookupText, '');
  assert.equal(rt.page.data.stats, null);
});

test('ordinary users cannot call administrative APIs directly regardless of client flags', async () => {
  const f = createFixture();
  const before = await f.repo.getConfig();
  for (const action of ['admin.stats', 'admin.getConfig', 'admin.updateConfig', 'admin.seedCatalog', 'admin.grantMembership', 'admin.grantCredits', 'admin.lookupUser']) {
    const result = await f.call(action, { isAdmin: true, userKey: 'someone-else', patch: { adminUserKeys: ['consumer:user'] } });
    assert.equal(result.ok, false, action);
    assert.equal(result.error.code, 'forbidden', action);
  }
  assert.deepEqual(await f.repo.getConfig(), before);
});

test('consumer account page contains no admin route or catalog timestamp', () => {
  const source = fs.readFileSync(path.join(root, 'pages/mine/index.js'), 'utf8');
  const markup = fs.readFileSync(path.join(root, 'pages/mine/index.wxml'), 'utf8');
  assert.doesNotMatch(source, /pages\/admin|onAdmin|catalogVersion/);
  assert.doesNotMatch(markup, /管理后台|onAdmin|catalogVersion|目录版本/);
  const feedbackButton = markup.match(/<button\b[^>]*\bopen-type="feedback"[^>]*>[\s\S]*?<\/button>/)?.[0];
  assert.ok(feedbackButton, 'feedback remains a native WeChat button');
  assert.match(feedbackButton.replace(/<[^>]+>/g, ''), /意见反馈/);
});

test('customer service opens the native WeChat contact session from the account page and guide', () => {
  for (const page of ['mine', 'guide']) {
    const markup = fs.readFileSync(path.join(root, `pages/${page}/index.wxml`), 'utf8');
    const contactButtons = markup.match(/<button\b[^>]*\bopen-type="contact"[^>]*>[\s\S]*?<\/button>/g) || [];
    assert.ok(contactButtons.length, `${page} offers a contact button`);
    for (const button of contactButtons) {
      assert.match(button, /session-from="gxs_[a-z]+"/, `${page} contact entry identifies its scene`);
      assert.match(button.replace(/<[^>]+>/g, ''), /联系客服/);
      assert.doesNotMatch(button, /bindtap=/, 'the native contact session needs no custom navigation');
    }
  }
});

test('operator configuration cannot send administrator-list edits and malformed JSON values', async () => {
  const rt = runtime('admin', async action => action === 'admin.stats' ? { users: 12 } : { config: {}, revision: 0 });
  await rt.page.onLoad();
  for (const configText of ['null', '[]', JSON.stringify({ adminUserKeys: ['self:promotion'] })]) {
    rt.page.setData({ configText, configDirty: true });
    await rt.page.onSaveConfig();
  }
  assert.equal(rt.calls.filter(c => c.action === 'admin.updateConfig').length, 0);
  assert.equal(rt.messages.length, 3);
  rt.page.setData({ configText: JSON.stringify({ announcement: '运行公告' }), configDirty: true });
  await rt.page.onSaveConfig();
  assert.deepEqual(clone(rt.calls.find(c => c.action === 'admin.updateConfig').payload), { patch: { announcement: '运行公告' }, expectedRevision: 0 });
});

test('an operator editor sends its loaded revision and retains edited text when another administrator already changed config', async () => {
  const rt = runtime('admin', async action => {
    if (action === 'admin.stats') return { users: 12 };
    if (action === 'admin.getConfig') return { config: { collector: { budgetMode: 'daily' }, announcement: 'old notice' }, revision: 7 };
    throw Object.assign(new Error('配置已更新，请先重新加载最新配置后再合并修改；当前编辑内容已保留。'), { code: 'config_revision_conflict' });
  });
  await rt.page.onLoad();
  const text = JSON.stringify({ collector: { budgetMode: 'daily' }, announcement: 'my unsaved text' });
  rt.page.onConfigInput({ detail: { value: text } });
  await rt.page.onSaveConfig();
  assert.equal(rt.calls.find(call => call.action === 'admin.updateConfig').payload.expectedRevision, 7);
  assert.equal(rt.page.data.configText, text); assert.equal(rt.page.data.configDirty, true);
  assert.equal(rt.page.data.saving, false);
  assert.match(rt.messages.at(-1), /重新加载/);
  assert.equal(rt.calls.filter(call => call.action === 'admin.getConfig').length, 1, 'conflict never automatically overwrites the pending edit');
});

test('an operator editor cannot save without a version supplied by the configuration read', async () => {
  const rt = runtime('admin', async action => action === 'admin.stats' ? { users: 12 } : { config: {} });
  await rt.page.onLoad();
  rt.page.onConfigInput({ detail: { value: JSON.stringify({ announcement: 'preserve this' }) } });
  await rt.page.onSaveConfig();
  assert.equal(rt.calls.filter(call => call.action === 'admin.updateConfig').length, 0);
  assert.equal(rt.page.data.configDirty, true);
  assert.match(rt.messages.at(-1), /重新加载|版本/);
});

test('operator config input, reload and save cannot race a pending config request', async () => {
  let resolveUpdate, resolveRead, reads = 0;
  const rt = runtime('admin', async action => {
    if (action === 'admin.stats') return {};
    if (action === 'admin.updateConfig') return new Promise(resolve => { resolveUpdate = resolve; });
    if (++reads === 1) return { config: { announcement: 'initial' }, revision: 2 };
    return new Promise(resolve => { resolveRead = resolve; });
  });
  await rt.page.onLoad();
  const text = JSON.stringify({ announcement: 'submitted' });
  const edit = value => rt.page.onConfigInput({ detail: { value } });
  edit(text);
  const saving = rt.page.onSaveConfig();
  edit('late edit');
  await rt.page.onReloadConfig();
  assert.equal(rt.page.data.configText, text);
  assert.equal(reads, 1);
  resolveUpdate({});
  await new Promise(resolve => setImmediate(resolve));
  await rt.page.onSaveConfig();
  await rt.page.onReloadConfig();
  assert.equal(reads, 2);
  resolveRead({ config: { announcement: 'submitted' }, revision: 3 });
  await saving;
  assert.equal(rt.page.data.configLoaded, true);
  assert.equal(rt.page.data.configDirty, false);
  const reload = rt.page.onReloadConfig();
  edit('event arriving after reload began');
  assert.equal(rt.page.data.configDirty, false);
  await rt.page.onSaveConfig();
  assert.equal(rt.calls.filter(c => c.action === 'admin.updateConfig').length, 1);
  rt.page.clearAccess(forbidden());
  resolveRead({ config: { announcement: 'stale response' }, revision: 3 });
  await reload;
  assert.equal(rt.page.data.configText, '');
  assert.equal(rt.page.data.configLoaded, false);
});

test('changing the grant target clears previous lookup data and ignores the old response', async () => {
  let completeLookup;
  const rt = runtime('admin', action => {
    if (action === 'admin.lookupUser') return new Promise(resolve => { completeLookup = resolve; });
    return action === 'admin.stats' ? {} : { config: {}, revision: 1 };
  });
  await rt.page.onLoad();
  const setTarget = value => rt.page.onGrantInput({ currentTarget: { dataset: { field: 'userKey' } }, detail: { value } });
  setTarget('consumer:first');
  const pending = rt.page.onLookup();
  setTarget('consumer:second');
  completeLookup({ userKey: 'consumer:first' });
  await pending;
  assert.equal(rt.page.data.lookup, null);
  const retry = rt.page.onLookup();
  completeLookup({ userKey: 'consumer:second' });
  await retry;
  assert.ok(rt.page.data.lookupText.includes('consumer:second'));
  setTarget('');
  assert.equal(rt.page.data.lookupText, '');
});

test('operator project is physically outside the consumer upload root and has all local dependencies', () => {
  const repo = path.dirname(root);
  const project = JSON.parse(fs.readFileSync(path.join(repo, 'project.config.json'), 'utf8'));
  const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));
  assert.deepEqual(registeredPages(app), ['pages/query/index', 'pages/follow/index', 'pages/markets/index', 'pages/mine/index', 'pages/history/index', 'pages/notice-board/index', 'pages/notification-test/index', 'pages/guide/index', 'pages/deadlines/index']);
  assert.equal(app.tabBar.list.some(tab => tab.pagePath === 'pages/notification-test/index'), false, 'notification test is a separate page with native back navigation');
  assert.equal(project.miniprogramRoot, 'miniprogram/');
  assert.equal(fs.existsSync(path.join(root, 'pages/admin')), false);
  const operatorRoot = path.join(repo, 'tools/admin-miniprogram/miniprogram');
  const operatorApp = JSON.parse(fs.readFileSync(path.join(operatorRoot, 'app.json'), 'utf8'));
  assert.deepEqual(operatorApp.pages, ['pages/admin/index']);
  const operatorProject = JSON.parse(fs.readFileSync(path.join(operatorRoot, '../project.config.json'), 'utf8'));
  assert.equal(operatorProject.appid, require(path.join(repo, 'miniprogram/config/cloud')).resourceAppid);
  const files = fs.readdirSync(operatorRoot, { recursive: true }).filter(name => name.endsWith('.js'));
  for (const name of files) {
    const file = path.join(operatorRoot, name), source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
      const resolved = path.resolve(path.dirname(file), match[1] + (path.extname(match[1]) ? '' : '.js'));
      assert.ok(resolved.startsWith(operatorRoot + path.sep), `${name}: external dependency ${match[1]}`);
      assert.ok(fs.existsSync(resolved), `${name}: missing dependency ${match[1]}`);
    }
  }
});

test('operator cloud connection requires the existing resource app and never grants a client admin identity', async () => {
  const operatorRoot = path.resolve(root, '../tools/admin-miniprogram/miniprogram');
  const cloudConfig = require(path.join(operatorRoot, 'config/cloud'));
  for (const appid of [cloudConfig.consumerAppid, cloudConfig.resourceAppid]) {
    let app;
    const initCalls = [];
    const wx = { cloud: { init: options => initCalls.push(options) }, getAccountInfoSync: () => ({ miniProgram: { appId: appid } }) };
    vm.runInNewContext(fs.readFileSync(path.join(operatorRoot, 'app.js'), 'utf8'), { App: value => { app = value; }, wx, Promise, require: () => cloudConfig });
    if (appid === cloudConfig.resourceAppid) {
      await app.ensureCloud();
      assert.deepEqual(clone(initCalls), [{ env: cloudConfig.resourceEnv, traceUser: true }]);
      assert.equal(app.globalData.isAdmin, undefined);
    } else {
      await assert.rejects(app.ensureCloud(), /独立运营项目/);
      assert.equal(initCalls.length, 0);
      assert.equal(app.globalData.cloud, null);
    }
  }
});

test('operators read the seven-day alert insights as plain lines', async () => {
  const insights = { days: 7, since: '2026-09-08T00:00:00Z', truncated: false,
    availability: { count: 4, p50Ms: 240000, p90Ms: 7200000, maxMs: 7200000, buckets: [{ label: '1 分钟内', count: 1 }] },
    alerts: { total: 2, byStatus: { accepted: 1, skipped: 1 }, skipReasons: { no_subscription_credit: 1 }, noCreditShare: 0.5, sendDelay: { count: 1, p50Ms: 9000, p90Ms: 9000, maxMs: 9000 } },
    feedback: { answered: 1, bought: 1, boughtShare: 1 } };
  const rt = runtime('admin', async action => action === 'admin.stats' ? { users: 1, serverTime: '2026-09-15T00:00:00Z' } : action === 'admin.insights' ? insights : { config: {} });
  await rt.page.onLoad();
  await rt.page.onLoadInsights();
  assert.deepEqual(clone(rt.calls.at(-1)), { action: 'admin.insights', payload: { days: 7 } });
  const text = rt.page.data.insights.lines.join('\n');
  assert.match(text, /可取货时长：4 次，中位 4 分钟/);
  assert.match(text, /因没有授权次数未发送：50%/);
  assert.match(text, /发现到发出：中位 9 秒/);
  assert.match(text, /买到 1（100%）/);
});

test('an account refresh finishing off screen defers the expanded order list until the tab returns', async () => {
  const { page, calls } = runtime('mine');
  await page.onLoad();
  await page.onShow();
  await page.onToggleOrders();
  const count = () => calls.filter(c => c.action === 'member.status').length;
  assert.equal(count(), 1);
  const pending = page.refresh({ quiet: true, force: true });
  page.onHide();
  await pending;
  assert.equal(count(), 1, 'do not start a secondary request on a hidden tab');
  await page.onShow();
  assert.equal(count(), 2, 'do not lose a forced update while the old cache is still fresh');
  await page.onShow();
  assert.equal(count(), 2);
  page.onUnload();
});

test('a stale account cannot submit reminder settings after another tab invalidates the new bootstrap', async () => {
  let userKey = 'consumer:A';
  const rt = miniRuntime(async action => action === 'user.bootstrap' ? { ...boot(), identity: { userKey } }
    : { settings: { notifyEnabled: false } });
  const page = rt.instance('pages/mine/index.js');
  const store = rt.load('utils/store.js');
  await page.onLoad();
  userKey = 'consumer:B';
  await store.refreshBootstrap();
  store.invalidateBootstrap();
  assert.equal(store.currentQuotaOwner(), userKey);
  await page.saveSettings({ notifyEnabled: false });
  assert.equal(rt.calls.filter(c => c.action === 'user.updateSettings').length, 0);
  assert.equal(page.data.boot, null);
  page.onUnload();
});

test('a late reminder save never repaints the former account or refetches over a known new owner', async () => {
  let userKey = 'consumer:A', finish;
  const rt = miniRuntime(async action => {
    if (action === 'user.bootstrap') return { ...boot(), identity: { userKey } };
    if (action === 'user.updateSettings') return new Promise(resolve => { finish = resolve; });
    return {};
  });
  const page = rt.instance('pages/mine/index.js');
  const store = rt.load('utils/store.js');
  await page.onLoad();
  const pending = page.saveSettings({ notifyEnabled: false });
  userKey = 'consumer:B';
  await store.refreshBootstrap();
  store.invalidateBootstrap();
  const count = rt.calls.length;
  finish({ settings: { notifyEnabled: false } });
  await pending;
  assert.equal(rt.calls.length, count);
  assert.equal(rt.calls.find(c => c.action === 'user.updateSettings').payload.expectedUserKey, 'consumer:A');
  assert.equal(page.data.settings, null);
  assert.equal(page.data.boot, null);
  page.onUnload();
});

test('writes waiting for a network connection cannot cross an account change', async () => {
  const rt = miniRuntime(undefined, { realApi: true });
  const api = rt.load('utils/api.js');
  let connect, dispatched = 0;
  const ready = new Promise(resolve => { connect = resolve; });
  rt.app.ensureCloud = () => ready;
  rt.app.globalData.bootstrap = { identity: { userKey: 'consumer:A' } };
  const writes = ['member.redeemCode', 'follow.upsert', 'user.updateSettings'].map(action =>
    assert.rejects(api.call(action, { expectedUserKey: 'consumer:A' }), { code: 'account_changed' }));
  rt.app.globalData.bootstrap = { identity: { userKey: 'consumer:B' } };
  connect({ callFunction() { dispatched++; return { result: { ok: true, data: {} } }; } });
  await Promise.all(writes);
  assert.equal(dispatched, 0);
  assert.equal(rt.timers.size, 0);
});

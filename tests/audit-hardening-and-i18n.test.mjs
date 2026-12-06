import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFixture, fakeFetch, userKeyOf, CONSUMER_APPID } from './helpers/fixture.mjs';

const require = createRequire(import.meta.url);
const { createCloudbaseRepo } = require('../cloudfunctions/gxs_api/lib/repo/cloudbase-repo');
const { grant, revoke, settle } = require('../cloudfunctions/gxs_api/lib/rules/membership-entitlements');
const { createCollector } = require('../cloudfunctions/gxs_api/lib/engine/collector');
const { reserveCapacity } = require('../cloudfunctions/gxs_api/lib/engine/capacity-budget');
const { createScheduler } = require('../cloudfunctions/gxs_api/lib/engine/scheduler');
const { retryAfterMs } = require('../cloudfunctions/gxs_api/lib/repo/upstream-guard');
const { createPreviewTransport } = require('../miniprogram/utils/preview-server');
const { english } = require('../miniprogram/i18n/dictionary');
const tr = require('../miniprogram/i18n/translate');
const seed = require('../miniprogram/config/catalog-seed');

const DAY_MS = 86400000;

test('createCloudbaseRepo retries concurrent first-insert duplicate-key races inside transactions', async () => {
  let runs = 0;
  let stored = null;
  const fakeDb = {
    command: {},
    collection: () => ({}),
    async runTransaction(fn) {
      runs += 1;
      const tx = {
        collection: () => ({
          doc: () => ({
            get: async () => (stored ? { data: structuredClone(stored) } : { data: null }),
            set: async ({ data }) => { stored = { _id: 'race-doc', ...data }; },
          }),
          add: async ({ data }) => {
            if (runs === 1) {
              // Simulate another worker inserting first before our commit.
              stored = { _id: data._id, ownerId: 'other', expiresAt: '1970-01-01T00:00:00.000Z' };
              const err = new Error('E11000 duplicate key error collection');
              err.errCode = -502001;
              throw err;
            }
            stored = structuredClone(data);
          },
        }),
      };
      return fn(tx);
    },
  };
  const repo = createCloudbaseRepo(fakeDb, { sleep: async () => {}, random: () => 0 });
  const result = await repo.acquireLease({
    id: 'pay_order_race',
    ownerId: 'worker-1',
    now: '2026-12-07T00:00:00.000Z',
    expiresAt: '2026-12-07T00:01:00.000Z',
  });
  assert.equal(runs, 2);
  assert.equal(result.acquired, true);
  assert.equal(stored.kind, 'order_lease');
  assert.equal(stored.ownerId, 'worker-1');
});

test('membership-entitlements consumes higher tiers first and preserves proportional refund attribution', () => {
  const start = '2026-12-01T00:00:00.000Z';
  let m = grant({}, { orderId: 'ord-7d', source: 'membership_order', planId: 'member_7d', milliseconds: 7 * DAY_MS, nowIso: start });
  m = grant(m, { orderId: 'ord-30d', source: 'membership_order', planId: 'member_30d', milliseconds: 30 * DAY_MS, nowIso: start });
  m = grant(m, { orderId: 'ord-365d', source: 'membership_order', planId: 'member_365d', milliseconds: 365 * DAY_MS, nowIso: start });
  assert.deepEqual(m.entitlements.segments.map(s => s.planId), ['member_365d', 'member_30d', 'member_7d']);

  // Advance 5 days: elapsed time comes out of the active annual segment first.
  const after5d = '2026-12-06T00:00:00.000Z';
  const settled = settle(m, after5d);
  assert.equal(settled.entitlements.segments[0].remainingMs, 360 * DAY_MS);
  assert.equal(settled.entitlements.segments[1].remainingMs, 30 * DAY_MS);
  assert.equal(settled.entitlements.segments[2].remainingMs, 7 * DAY_MS);

  // Refunding the unused 7-day order removes only its exact 7 days.
  const revoked = revoke(settled, { orderId: 'ord-7d', milliseconds: 7 * DAY_MS, nowIso: after5d });
  assert.equal(revoked.removedMs, 7 * DAY_MS);
  assert.deepEqual(revoked.membership.entitlements.segments.map(s => s.orderId), ['ord-365d', 'ord-30d']);
});

test('collector confirmation alerts after a 1-sample unconfirmed flicker while still suppressing bounce-back after confirmed availability', async () => {
  let display = 'unavailable';
  const fetchImpl = fakeFetch(() => ({ display }));
  const f = createFixture({
    fetchImpl,
    config: {
      collector: { enabled: true, intervalSeconds: 85, burstIntervalSeconds: 10, maxPartsPerRequest: 8 },
      notifications: {
        enabled: true,
        consumerAppId: CONSUMER_APPID,
        restockConfirmation: 'confirm',
        maxEventAgeSeconds: 300,
        templateIds: { restock: 'TPL_RESTOCK_001', soldout: 'TPL_SOLDOUT_001' },
      },
    },
  });
  await f.call('user.bootstrap');
  await f.repo.updateUser(userKeyOf(), {
    membership: { plan: 'monthly', expiresAt: '2027-01-01T00:00:00.000Z' },
    settings: { notifyEnabled: true, notifySoldOut: true },
    subscriptions: { TPL_RESTOCK_001: { credits: 5, sequence: 1 }, TPL_SOLDOUT_001: { credits: 5, sequence: 1 } },
  });
  await f.repo.saveFollow({
    _id: 'F-FLICKER-1',
    userKey: userKeyOf(),
    status: 'active',
    partNumber: 'MJYH4CH/A',
    storeNumbers: ['R577'],
    createdAt: '2026-09-15T01:50:00.000Z',
  });

  const sent = [];
  const sender = async payload => { sent.push(payload); return { ok: true, errcode: 0, msgid: `m-${sent.length}` }; };
  sender.enabled = true;
  sender.appid = CONSUMER_APPID;
  sender.getHealth = () => ({ credentialsConfigured: true, authState: 'ready', authReady: true, checkedAt: '2026-09-15T02:00:00.000Z', validUntil: '2026-09-15T03:00:00.000Z', reason: null, lastErrorCode: null });
  sender.probe = async () => sender.getHealth();

  const collector = createCollector({
    repo: f.repo,
    fetchImpl: (...args) => f.state.fetchImpl(...args),
    sendImpl: sender,
    clock: () => new Date(f.state.now),
    ownerId: 'collector-flicker',
    mode: 'resident',
  });
  const sample = async (nextDisplay, advanceMs) => {
    if (advanceMs) f.advance(advanceMs);
    display = nextDisplay;
    const res = await collector.step();
    await Promise.all(res.started);
    await collector.step();
  };

  // Baseline: confirmed unavailable
  await sample('unavailable', 0);
  await sample('unavailable', 90000);
  assert.equal(sent.length, 0);

  // 1-sample unconfirmed available flicker -> 1-sample unavailable -> 2-sample REAL confirmed available!
  await sample('available', 90000);
  assert.equal(sent.length, 0, 'unconfirmed 1st sample does not send in confirm mode');
  await sample('unavailable', 12000);
  assert.equal(sent.length, 0, '1-sample unavailable undoing unconfirmed available does not send soldout');
  await sample('available', 12000);
  await sample('available', 12000);
  assert.equal(sent.length, 1, 'real confirmed restock after unconfirmed flicker must still alert');
  assert.equal(sent[0].templateId, 'TPL_RESTOCK_001');

  // Now availability IS confirmed -> 1-sample unavailable blip -> bounces back to available -> MUST NOT spam!
  await sample('unavailable', 90000);
  await sample('available', 12000);
  await sample('available', 12000);
  assert.equal(sent.length, 1, 'bounce-back after confirmed availability must remain suppressed');
});

test('capacity-budget and scheduler heal >5m forward clock skew and bound Retry-After waits', async () => {
  const nowMs = Date.parse('2026-12-07T00:00:00.000Z');
  const futureMs = nowMs + 3600000; // +1 hour corrupt future timestamp
  const skewedState = reserveCapacity(null, { nowMs: futureMs, maxRequestsPerMinute: 10, maxRequestsPerDay: 8640, source: 'auto' }).state;
  const healed = reserveCapacity(skewedState, { nowMs, maxRequestsPerMinute: 10, maxRequestsPerDay: 8640, source: 'auto', consume: false });
  assert.equal(healed.state.updatedAtMs, nowMs, 'rebases corrupt +1h updatedAtMs back to nowMs without minting tokens');
  assert.equal(healed.state.lastDemandAt.auto, nowMs);

  // Upstream guard Retry-After is capped at 30 minutes (1800000ms).
  assert.equal(retryAfterMs('9999999', nowMs), 1800000);

  // Scheduler breaker bounds extreme Retry-After to maxCooldownMs (10 min = 600000ms).
  let time = nowMs;
  const scheduler = createScheduler({
    clock: () => new Date(time),
    fetchPickup: async () => ({ record: { httpStatus: 429, retryAfter: '86400', elapsedMs: 10 }, observations: [] }),
    onBatch: async () => ({ changed: false, persisted: false }),
    log: { info() {}, warn() {}, error() {} },
  });
  scheduler.setTargets([{ key: 'R577|MJYH4CH/A', storeNumber: 'R577', partNumbers: ['MJYH4CH/A'] }]);
  await Promise.all(scheduler.tick());
  const snap = scheduler.snapshot();
  assert.equal(snap.breaker.state, 'open');
  assert.equal(snap.breaker.until - time, 600000, 'scheduler caps Retry-After at breaker.maxCooldownMs');
});

test('preview-server pins checkout Bearer session so background reads do not rotate wx.login before member.createOrder', async () => {
  let time = Date.parse('2026-12-07T00:00:00.000Z');
  let loginCalls = 0;
  const authHeaders = [];
  const fakeWx = {
    login({ success }) {
      loginCalls += 1;
      success({ code: `code-${loginCalls}` });
    },
    request({ url, data, header, success }) {
      if (url.endsWith('/login')) {
        success({ statusCode: 200, data: { accessToken: `tok-${loginCalls}`, tokenType: 'Bearer', expiresIn: 300 } });
        return;
      }
      authHeaders.push({ action: data.action, auth: header.Authorization });
      if (data.action === 'user.bootstrap') {
        // Simulate a 401 on a concurrent background retryRead while checkout is pinned.
        success({ statusCode: 401, data: { ok: false, error: { code: 'unauthorized' } } });
        return;
      }
      success({ statusCode: 200, data: { ok: true, data: { orderId: 'ord-1' } } });
    },
  };
  const transport = createPreviewTransport(fakeWx, 'https://flowermean.com', () => time);
  const pinned = await transport.ensureSession({ minTtlMs: 60000, pinForMs: 25000 });
  assert.equal(pinned.token, 'tok-1');
  assert.equal(loginCalls, 1);

  // Background read getting 401 must NOT trigger a new wx.login() while checkout is pinned.
  const bg = await transport.callPreviewAction({ action: 'user.bootstrap', payload: {} }, 5000, true);
  assert.equal(bg.result.ok, false);
  assert.equal(loginCalls, 1, 'pinned checkout suppresses background wx.login rotation');

  // member.createOrder uses the exact pinned session token and clears pin afterward.
  const order = await transport.callPreviewAction({ action: 'member.createOrder', payload: {} }, 5000, false);
  assert.equal(order.result.ok, true);
  assert.equal(authHeaders.find(item => item.action === 'member.createOrder').auth, 'Bearer tok-1');
  assert.equal(loginCalls, 1);
});

test('English i18n covers 100% of all 383 Mainland SKUs, normalizes NBSP, and translates multi-line modals without cross-newline bleed', () => {
  const dict = english();
  const untranslated = [];
  for (const product of seed.products) {
    const out = tr.text(dict, product.title);
    if (/[\u2e80-\u9fff]/.test(out)) untranslated.push({ partNumber: product.partNumber, title: product.title, out });
  }
  assert.equal(seed.products.length, 383);
  assert.deepEqual(untranslated, [], 'every Mainland SKU title must translate cleanly into English');

  // Explicit NBSP (\u00a0) normalization check.
  assert.doesNotMatch(tr.text(dict, 'iPhone\u00a017 512GB 黑色'), /[\u2e80-\u9fff]/);
  assert.doesNotMatch(tr.text(dict, 'HomePod\u00a0mini\u00a02 - 午夜色'), /[\u2e80-\u9fff]/);

  // Multi-line service details modal translates every line cleanly without depth exhaustion or cross-newline bleed.
  const serviceDetails = [
    '后台检测正常',
    '后台按当前关注范围定时检查门店库存。',
    '最近状态：刚刚',
    '最近检测：刚刚',
    '',
    '微信发送已就绪',
    '满足条件且有提醒次数时会发送订阅消息。',
    '',
    '页面可见且联网时，通常每 30 秒读取一次已有记录；读取失败时会逐步延后重试。后台采集速度与页面刷新不同，请查看各门店的实际观测时间。',
  ].join('\n');
  const translated = tr.text(dict, serviceDetails);
  assert.match(translated, /Latest status:/);
  assert.match(translated, /Last check:/);
  assert.match(translated, /While this page is open and online/);
  assert.doesNotMatch(translated, /最近状态|最近检测|页面可见且联网时/);
});

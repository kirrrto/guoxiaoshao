import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runtime } from './helpers/miniprogram-runtime.mjs';
import { createFixture, fakeFetch, operatorContext, userKeyOf } from './helpers/fixture.mjs';
import { products, stores, ok, BASE } from './helpers/query-alternatives-fixture.mjs';
const require = createRequire(import.meta.url);
const { originForPreview, createPreviewTransport } = require('../miniprogram/utils/preview-server');
const settings = require('../miniprogram/config/preview-server');
const { consumerAppid } = require('../miniprogram/config/cloud');
const origin = 'https://flowermean.com';

function bridge(answer = () => ({statusCode:200,data:{ok:true,data:{quantity:2}}})) {
  let logins = 0;
  const calls = [];
  const wx = {
    login(options) { const code = 'synthetic-code-' + ++logins; queueMicrotask(() => options.success({ code })); },
    request(o) {
      calls.push(o);
      const reply = o.url.endsWith('/login') ?
        {statusCode:200,data:{accessToken:'synthetic-token-'+o.data.code,tokenType:'Bearer',expiresIn:900}} : answer(o);
      if (reply) queueMicrotask(() => o.success(reply));
      return { abort() { o.fail({errMsg:'abort'}); } };
    }
  };
  return { wx, calls, count: () => logins };
}

test('release HTTPS config serves develop, trial and release for consumerAppid only', () => {
  const wx = (envVersion,appId=consumerAppid) => ({getAccountInfoSync:()=>({miniProgram:{appId,envVersion}})});
  for (const stage of ['develop','trial','release']) assert.equal(originForPreview(settings,wx(stage)),origin);
  assert.equal(originForPreview({...settings,allowRelease:false},wx('release')),null);
  assert.equal(originForPreview(settings,wx('')),null);
  assert.equal(originForPreview(settings,wx('trial','other')),null);
  assert.equal(originForPreview(settings,{}),null);
  assert.throws(()=>originForPreview({enabled:true,origin:'http://flowermean.com'},wx('develop')));
});

test('public actions bypass login without Authorization while concurrent authenticated calls share one login', async () => {
  const b=bridge();const adapter=createPreviewTransport(b.wx,origin);
  const pub={action:'catalog.get',payload:{x:1},clientTraceId:'cccccccc'};
  const pubRes=await adapter.callPreviewAction(pub,12000,true);
  assert.ok(pubRes.result.ok); assert.equal(b.count(),0);
  assert.equal(b.calls[0].url,origin+'/api/guoxiaoshao/action');
  assert.equal(b.calls[0].header.Authorization,undefined);
  assert.equal(b.calls[0].enableHttp2, true);
  assert.equal(b.calls[0].header['X-Gxs-Client-Transport'],'direct-v2');
  const a={action:'follow.list',payload:{x:1},clientTraceId:'aaaaaaaa'}, d={action:'deadline.list',payload:{},clientTraceId:'bbbbbbbb'};
  const results=await Promise.all([adapter.callPreviewAction(a,12000,true),adapter.callPreviewAction(d,12000,true)]);
  assert.ok(results.every(r=>r.result.ok)); assert.equal(b.count(),1);
  assert.deepEqual(b.calls.slice(1).map(x=>x.url),[origin+'/api/guoxiaoshao/login',origin+'/api/guoxiaoshao/action',origin+'/api/guoxiaoshao/action']);
  assert.ok(b.calls.every(request => request.enableHttp2 === true));
  assert.equal(b.calls[1].header.Authorization,undefined); assert.deepEqual(b.calls[1].data,{code:'synthetic-code-1'});
  assert.deepEqual(b.calls.slice(2).map(x=>x.data),[a,d]);
  assert.equal(b.calls[2].header.Authorization,b.calls[3].header.Authorization);
  assert.equal(b.calls[2].header['X-Gxs-Client-Transport'],'direct-v2');
  assert.equal(b.calls[3].header['X-Gxs-Client-Transport'],'direct-v2');
});

test('expiring access tokens are exchanged once before sending the next action', async () => {
  let clock=10000;const b=bridge();const adapter=createPreviewTransport(b.wx,origin,()=>clock);
  await adapter.callPreviewAction({},12000,true);clock+=898000;
  await Promise.all([adapter.callPreviewAction({},12000,true),adapter.callPreviewAction({},12000,true)]);
  assert.equal(b.count(),2);
});

test('401 on a safe read refreshes once; 401 on a write is returned without sending it again', async () => {
  let n=0;const b=bridge(()=>++n===1?{statusCode:401,data:{error:{code:'unauthorized'}}}:{statusCode:200,data:{ok:true,data:'ok'}});
  assert.equal((await createPreviewTransport(b.wx,origin).callPreviewAction({},12000,true)).result.data,'ok');
  assert.equal(b.count(),2);assert.equal(n,2);
  const w=bridge(()=>({statusCode:401,data:{}}));
  const a=createPreviewTransport(w.wx,origin);
  const r=await a.callPreviewAction({action:'order.create'},35000,false);
  assert.equal(r.result.error.code,'unauthorized');assert.equal(w.count(),1);assert.equal(w.calls.filter(x=>x.url.endsWith('/action')).length,1);
});

test('a late login completion cannot dispatch an expired write, and a pending write times out only once', async () => {
  let clock=0;const b=bridge();
  const login=b.wx.login;b.wx.login=o=>{clock=101;login(o);};
  await assert.rejects(createPreviewTransport(b.wx,origin,()=>clock).callPreviewAction({},100,false), e=>e.localDeadline===true);
  assert.equal(b.calls.filter(x=>x.url.endsWith('/action')).length,0);
  const w=bridge(()=>null);
  await assert.rejects(createPreviewTransport(w.wx,origin).callPreviewAction({},20,false), e=>e.localDeadline===true);
  assert.equal(w.calls.filter(x=>x.url.endsWith('/action')).length,1);
});

test('normal api.call routes through app.ensureCloud and keeps the original read and write deadlines',async()=>{
  const rt=runtime(undefined,{realApi:true});
  rt.wx.getAccountInfoSync=()=>({miniProgram:{appId:consumerAppid,envVersion:'release'}});
  const b=bridge();rt.wx.login=b.wx.login;rt.wx.request=b.wx.request;
  rt.load('app.js');
  const api=rt.load('utils/api.js');
  assert.equal((await api.call('catalog.get')).quantity,2);
  assert.equal((await api.call('follow.upsert',{followId:'synthetic'})).quantity,2);
  const actions=b.calls.filter(x=>x.url.endsWith('/action'));
  assert.equal(actions.length,2);assert.equal(b.count(),1);
  assert.ok(actions[0].timeout<=12000 && actions[0].timeout>11000);
  assert.ok(actions[1].timeout<=35000 && actions[1].timeout>34000);
  assert.equal(actions[1].data.action,'follow.upsert');
  assert.match(actions[0].data.clientTraceId,/^[a-z0-9]{16}$/);
});

test('rejects immediately with request_domain_not_configured without falling back to wx.cloud bridge', async () => {
  const storage = new Map();
  let cloudCalls = 0;
  const rt = runtime(undefined, { realApi: true });
  rt.wx.getAccountInfoSync = () => ({ miniProgram: { appId: consumerAppid, envVersion: 'release' } });
  rt.wx.getStorageSync = key => storage.get(key);
  rt.wx.setStorageSync = (key, val) => storage.set(key, val);
  rt.wx.removeStorageSync = key => storage.delete(key);
  rt.wx.login = o => { queueMicrotask(() => o.success({ code: 'c1' })); };
  rt.wx.request = o => { queueMicrotask(() => o.fail({ errMsg: 'request:fail url not in domain list' })); return { abort() {} }; };
  rt.wx.cloud = { callFunction: async () => { cloudCalls++; return { result: { ok: true } }; } };
  const adapter = createPreviewTransport(rt.wx, origin);
  await assert.rejects(
    adapter.callPreviewAction({ action: 'catalog.get', payload: {} }, 12000, true),
    err => err && err.code === 'request_domain_not_configured',
  );
  rt.load('app.js');
  const api = rt.load('utils/api.js');
  await assert.rejects(
    api.call('follow.list'),
    err => err && err.code === 'request_domain_not_configured' && /flowermean\.com/.test(err.message),
  );
  assert.equal(cloudCalls, 0);
});

test('persists direct-v2 Bearer session in storage across transport instances and clears on 401 or resetSession', async () => {
  const storage = new Map();
  let logins = 0;
  let force401 = false;
  let clockMs = Date.now();
  const rt = runtime(undefined, { realApi: true });
  rt.wx.getAccountInfoSync = () => ({ miniProgram: { appId: consumerAppid, envVersion: 'release' } });
  rt.wx.getStorageSync = key => storage.get(key);
  rt.wx.setStorageSync = (key, val) => storage.set(key, val);
  rt.wx.removeStorageSync = key => storage.delete(key);
  rt.wx.login = o => { logins++; queueMicrotask(() => o.success({ code: `code-${logins}` })); };
  rt.wx.request = o => {
    if (o.url.endsWith('/login')) {
      const token = `tok-${logins}`;
      queueMicrotask(() => o.success({ statusCode: 200, data: { ok: true, accessToken: token, tokenType: 'Bearer', expiresIn: 900 } }));
    } else if (force401) {
      force401 = false;
      queueMicrotask(() => o.success({ statusCode: 401, data: { ok: false, error: { code: 'unauthorized' } } }));
    } else {
      queueMicrotask(() => o.success({ statusCode: 200, data: { ok: true, data: { auth: o.header.Authorization, transport: o.header['X-Gxs-Client-Transport'] } } }));
    }
    return { abort() {} };
  };
  const first = createPreviewTransport(rt.wx, origin, () => clockMs);
  const res1 = await first.callPreviewAction({ action: 'follow.list', payload: {} }, 12000, true);
  assert.equal(logins, 1);
  assert.equal(res1.result.data.auth, 'Bearer tok-1');
  assert.equal(res1.result.data.transport, 'direct-v2');
  const second = createPreviewTransport(rt.wx, origin, () => clockMs);
  const res2 = await second.callPreviewAction({ action: 'follow.list', payload: {} }, 12000, true);
  assert.equal(logins, 1, 'second transport reuses stored Bearer token without extra wx.login');
  assert.equal(res2.result.data.auth, 'Bearer tok-1');
  force401 = true;
  const res3 = await second.callPreviewAction({ action: 'follow.list', payload: {} }, 12000, true);
  assert.equal(logins, 2, '401 invalidates stored session and refreshes once');
  assert.equal(res3.result.data.auth, 'Bearer tok-2');
  rt.load('app.js');
  const api = rt.load('utils/api.js');
  const store = rt.load('utils/store.js');
  await api.call('follow.list');
  assert.equal(logins, 2, 'new app instance reuses stored session without extra login');
  assert.ok([...storage.keys()].some(k => k.includes(origin)));
  store.resetSession();
  assert.equal([...storage.keys()].filter(k => k.includes(origin)).length, 0);
});

test('query page formats unknown store reasons as strings without rendering [object Object]', async () => {
  const f = createFixture({
    products,
    stores,
    fetchImpl: fakeFetch({
      R577: { status: 541, body: 'blocked' },
      R578: { error: 'fetch failed' },
    }),
  });
  ok(await f.call('user.bootstrap'));
  ok(await f.call('admin.grantMembership', { userKey: userKeyOf(), days: 1, grantId: 'ui-reason-member' }, operatorContext()));
  const rt = runtime(async (action, payload) => {
    const reply = await f.call(action, payload);
    if (!reply.ok) throw Object.assign(Error(reply.error.message), { code: reply.error.code });
    return reply.data;
  });
  const page = rt.instance('pages/query/index.js');
  await page.onLoad();
  const catalog = await rt.load('utils/store.js').getCatalog();
  const boot = await rt.load('utils/store.js').getBootstrap();
  page.applyCatalog(catalog);
  page.applyBoot(boot);
  const storeList = [catalog.storeByNumber.R577, catalog.storeByNumber.R578];
  page.selection = {
    partNumber: BASE,
    product: catalog.productByPart[BASE],
    storeNumbers: ['R577', 'R578'],
    stores: storeList,
  };
  await page.performQuery(page.selection);
  const rows = page.data.result.results;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(typeof row.reason, 'string');
    assert.doesNotMatch(String(row.reason), /\[object Object\]/);
  }
  const byStore = Object.fromEntries(rows.map(r => [r.storeNumber, r]));
  assert.equal(byStore.R577.reason, 'http_error');
  assert.equal(byStore.R578.reason, 'transport_error');
  page.onUnload();
});

test('originForPreview treats empty envVersion inside devtools as develop', () => {
  const devtoolsWx = {
    getAccountInfoSync: () => ({ miniProgram: { appId: consumerAppid, envVersion: '' } }),
    getDeviceInfo: () => ({ platform: 'devtools' }),
  };
  assert.equal(originForPreview(settings, devtoolsWx), origin);
});

test('consumer app does not fall back to wx.cloud when direct HTTPS config applies to consumerAppid', async () => {
  let cloudCalls = 0;
  const rt = runtime(undefined, { realApi: true });
  rt.wx.getAccountInfoSync = () => ({ miniProgram: { appId: consumerAppid, envVersion: '' } });
  rt.wx.cloud = {
    init: async () => { cloudCalls++; },
    Cloud: class { init() { cloudCalls++; return Promise.resolve(); } },
  };
  rt.load('app.js');
  await assert.rejects(rt.app.ensureCloud(), /flowermean\.com/);
  assert.equal(cloudCalls, 0);
});

test('a production HTTPS configuration with missing or unknown app identity never opens shared CloudBase', async () => {
  for (const getInfo of [undefined, () => { throw Error('account not ready'); }, () => ({}),
    () => ({ miniProgram: { envVersion: 'release' } }), () => ({ miniProgram: { appId: 'unexpected', envVersion: 'release' } })]) {
    const rt = runtime(undefined, { realApi: true });
    rt.wx.getAccountInfoSync = getInfo;
    let shared = 0;
    rt.wx.cloud = { Cloud: class { constructor() { shared++; } }, init() { shared++; } };
    rt.load('app.js');
    await assert.rejects(rt.app.ensureCloud(), /flowermean\.com/);
    assert.equal(shared, 0);
  }
});

test('reset during an exchange isolates the next login and prevents dispatch under the retired identity', async () => {
  for (const oldFirst of [true, false]) {
    const b = bridge(), storage = new Map(), exchanges = [];
    b.wx.request = o => { exchanges.push(o); return { abort() {} }; };
    b.wx.setStorageSync = (key, value) => storage.set(key, value);
    b.wx.removeStorageSync = key => storage.delete(key);
    const adapter = createPreviewTransport(b.wx, origin);
    const stale = assert.rejects(adapter.callPreviewAction({ action: 'follow.upsert' }, 12000, false),
      error => error.code === 'query_account_changed');
    await new Promise(resolve => setImmediate(resolve));
    adapter.clearSession();
    const current = adapter.ensureSession();
    await new Promise(resolve => setImmediate(resolve));
    const complete = (index, token) => exchanges[index].success({
      statusCode: 200, data: { accessToken: token, expiresIn: 900, tokenType: 'Bearer' },
    });
    if (oldFirst) {
      complete(0, 'retired'); await stale;
      assert.equal(storage.size, 0);
    }
    const joined = adapter.ensureSession();
    complete(1, 'current');
    assert.equal((await current).token, 'current');
    assert.equal((await joined).token, 'current');
    if (!oldFirst) { complete(0, 'retired'); await stale; }
    assert.equal([...storage.values()][0].token, 'current');
    assert.equal((await adapter.ensureSession()).token, 'current');
    assert.equal(exchanges.length, 2, 'no third login or write was dispatched');
  }
});

test('a login 429 survives api.call and pauses further login attempts until Retry-After while public reads remain usable', async () => {
  const rt = runtime(undefined, { realApi: true });
  const clockStart = Date.parse('2026-12-01T00:00:00Z');
  for (const retryAfter of ['9', new Date(clockStart + 9000).toUTCString()]) {
    let clock = clockStart, exchanges = 0;
    const b = bridge();
    const request = b.wx.request;
    b.wx.request = o => {
      if (o.url.endsWith('/login') && ++exchanges === 1) {
        queueMicrotask(() => o.success({ statusCode: 429, header: { 'rEtRy-AfTeR': retryAfter }, data: { error: { code: 'rate_limited' } } }));
        return { abort() {} };
      }
      return request(o);
    };
    const adapter = createPreviewTransport(b.wx, origin, () => clock);
    rt.app.ensureCloud = async () => adapter;
    const api = rt.load('utils/api.js');
    const requests = await Promise.allSettled([api.call('follow.list'), api.call('user.bootstrap')]);
    for (const { reason } of requests) {
      assert.equal(reason.code, 'rate_limited');
      assert.equal(reason.details.retryAfterSeconds, 9);
    }
    assert.equal((await api.call('catalog.get')).quantity, 2);
    clock += 8000;
    await assert.rejects(api.call('follow.upsert'), error => error.code === 'rate_limited' && error.details.retryAfterSeconds === 1);
    assert.equal(b.count(), 1);
    assert.equal(b.calls.some(o => o.data.action === 'follow.upsert'), false);
    clock += 1000;
    await api.call('follow.list');
    assert.equal(b.count(), 2);
  }
});

function directRuntime(actionReply) {
  const rt = runtime(undefined, { realApi: true });
  rt.wx.getAccountInfoSync = () => ({ miniProgram: { appId: consumerAppid, envVersion: 'release' } });
  const b = bridge();
  rt.wx.login = b.wx.login;
  rt.wx.request = options => {
    if (options.url.endsWith('/login')) return b.wx.request(options);
    Promise.resolve().then(() => actionReply(options.data)).then(options.success, options.fail);
    return { abort() {} };
  };
  rt.load('app.js');
  return rt;
}

test('a paid query committed before a broken gateway response reuses the persisted ID after restart and debits only once', async () => {
  const f = createFixture({ products, stores, fetchImpl: fakeFetch(() => ({ display: 'available' })) });
  const owner = userKeyOf();
  ok(await f.call('user.bootstrap'));
  ok(await f.call('admin.grantCredits', { userKey: owner, amount: 3, grantId: 'test-gateway-recovery' }, operatorContext()));
  const startingBalance = (await f.repo.getUser(owner)).quota.balance;
  const ids = [];
  const failures = [
    { statusCode: 502, data: { ok: false, error: { code: 'upstream_unavailable' } } },
    { statusCode: 504, data: '<html>Gateway Timeout</html>' },
    { statusCode: 200, data: { ok: false } },
    { statusCode: 200, data: { ok: true } },
    { statusCode: 200, data: { ok: true, data: {} } },
  ];
  const actionReply = async ({ action, payload }) => {
    const result = await f.call(action, payload);
    if (action === 'query.pickup') {
      ids.push(payload.queryId);
      assert.equal(result.ok, true);
      if (ids.length <= failures.length) return failures[ids.length - 1];
    }
    return { statusCode: 200, data: result };
  };
  let stored = new Map();
  for (let attempt = 0; attempt <= failures.length; attempt++) {
    const rt = directRuntime(actionReply);
    for (const [key, value] of stored) rt.storage.set(key, value);
    const page = rt.instance('pages/query/index.js');
    await page.onLoad();
    const store = rt.load('utils/store.js');
    const catalog = await store.getCatalog(); page.applyCatalog(catalog);
    const boot = await store.getBootstrap(); page.applyBoot(boot);
    page.selection = { partNumber: BASE, product: catalog.productByPart[BASE], storeNumbers: ['R577'], stores: [catalog.storeByNumber.R577] };
    await page.performQuery(page.selection);
    assert.equal(ids.length, attempt + 1, 'one user action makes one write attempt');
    if (attempt < failures.length) {
      assert.equal(rt.storage.get('gxs_pending_q_v1').id, ids[0]);
      assert.match(page.data.queryFailureMessage, /不重复扣次/);
    } else {
      assert.equal(rt.storage.has('gxs_pending_q_v1'), false);
      assert.equal(page.data.result.replayed, true);
    }
    page.onUnload();
    stored = rt.storage;
  }
  assert.equal(new Set(ids).size, 1);
  assert.equal((await f.repo.getUser(owner)).quota.balance, startingBalance - 1);
});

test('a native deadline authorization stays on disk through a gateway failure and retry sends its original receipt', async () => {
  const item = { id: 'deadline_one', revision: 1, title: '会员', category: 'membership', dueDate: '2027-12-31',
    advanceDays: 3, remindTime: '09:00', remindAt: '2027-12-28T01:00:00Z', delivery: { status: 'awaiting_authorization' } };
  const requests = [];
  const rt = directRuntime(({ action, payload }) => {
    if (action === 'deadline.authorize') {
      requests.push(payload);
      if (requests.length === 1) return { statusCode: 502, data: 'Bad Gateway' };
      if (requests.length === 2) return { statusCode: 200, data: { ok: true, data: {} } };
      return { statusCode: 200, data: { ok: true, data: { userKey: 'alice', item } } };
    }
    assert.equal(action, 'deadline.list');
    return { statusCode: 200, data: { ok: true, data: { userKey: 'alice', items: [item],
      limit: 20, capability: { enabled: true, templateId: 'authorized' } } } };
  });
  let prompts = 0;
  rt.app.globalData.bootstrap = { identity: { userKey: 'alice' } };
  rt.wx.requestSubscribeMessage = o => { prompts++; o.success({ authorized: 'accept' }); };
  const open = async () => {
    const page = rt.instance('pages/deadlines/index.js');
    page.onLoad(); await page.onShow(); return page;
  };
  const page = await open();
  page.onAuthorize({ currentTarget: { dataset: { id: item.id } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(rt.storage.get('gxs_deadline_pending_v1').alice.payload.requestId, requests[0].requestId);
  page.onUnload();
  const reopened = await open();
  assert.equal(reopened.data.pending, true);
  await reopened.onRetryPending();
  assert.equal(reopened.data.pending, true);
  await reopened.onRetryPending();
  assert.equal(requests.length, 3);
  assert.ok(requests.every(request => JSON.stringify(request) === JSON.stringify(requests[0])));
  assert.equal(prompts, 1);
  assert.equal(reopened.data.pending, false);
  reopened.onUnload();
});

test('cold deadline and reminder-test entries fetch their own records without unrelated account or mainland catalog reads', async () => {
  for (const [route, action] of [['deadlines', 'deadline.list'], ['notification-test', 'notificationTest.status']]) {
    const rt = runtime(undefined, { realApi: true });
    rt.wx.getAccountInfoSync = () => ({ miniProgram: { appId: consumerAppid, envVersion: 'release' } });
    const b = bridge(request => {
      const data = {
        'catalog.get': { unchanged: true },
        'user.bootstrap': { identity: { userKey: 'owner' } },
        'deadline.list': { userKey: 'owner', items: [], capability: {} },
        'notificationTest.status': { userKey: 'owner', ready: true, balance: 1, quotaRevision: 1, cost: 1 },
      }[request.data.action];
      return { statusCode: 200, data: { ok: true, data } };
    });
    Object.assign(rt.wx, b.wx);
    rt.load('app.js');
    const path = 'pages/' + route + '/index';
    rt.app.onLaunch({ path });
    const page = rt.instance(path + '.js');
    await Promise.all([page.onLoad(), page.onShow()]);
    await new Promise(setImmediate);
    assert.equal(page.data.ready, true);
    assert.deepEqual(b.calls.filter(r => r.url.endsWith('/action')).map(r => r.data.action), [action]);
    assert.equal(b.count(), 1);
  }
});

test('entry prefetch matches the opened route and preserves default and shared-landing startup', async () => {
  const routes = [
    [undefined, ['catalog.get', 'user.bootstrap']],
    ['/pages/query/index', ['catalog.get', 'user.bootstrap']],
    ['pages/follow/index', ['catalog.get', 'user.bootstrap']],
    ['pages/history/index', ['catalog.get', 'user.bootstrap']],
    ['pages/markets/index', ['user.bootstrap']],
    ['pages/mine/index', ['user.bootstrap']],
    ['pages/notice-board/index', ['user.bootstrap']],
    ['pages/guide/index', []],
  ];
  for (const [path, actions] of routes) {
    const rt = runtime(undefined, { realApi: true });
    rt.wx.getAccountInfoSync = () => ({ miniProgram: { appId: consumerAppid, envVersion: 'release' } });
    const b = bridge(r => ({ statusCode: 200, data: { ok: true, data: r.data.action === 'catalog.get'
      ? { unchanged: true } : { identity: { userKey: 'owner' } } } }));
    Object.assign(rt.wx, b.wx);
    rt.load('app.js');
    rt.app.onLaunch({ path });
    await new Promise(setImmediate);
    assert.deepEqual(b.calls.filter(r => r.url.endsWith('/action')).map(r => r.data.action).sort(), actions, path);
  }
});

test('a public-only API entry does not start WeChat login or touch private session storage', async () => {
  const rt = runtime(undefined, { realApi: true });
  rt.wx.getAccountInfoSync = () => ({ miniProgram: { appId: consumerAppid, envVersion: 'release' } });
  const b = bridge();
  Object.assign(rt.wx, b.wx);
  const keys = [];
  rt.wx.getStorageSync = key => { keys.push(key); };
  rt.wx.getStorage = options => { keys.push(options.key); options.fail(); };
  rt.load('app.js');
  const api = rt.load('utils/api.js');
  await Promise.all([api.call('catalog.get'), api.call('market.catalog')]);
  assert.equal(b.count(), 0);
  assert.deepEqual(keys, []);
  assert.equal(b.calls.length, 2);
});

test('private reads share async session hydration while a public catalog can complete independently', async () => {
  const b = bridge(), reads = [];
  let sync = 0;
  b.wx.getStorage = options => reads.push(options);
  b.wx.getStorageSync = () => { sync++; };
  const transport = createPreviewTransport(b.wx, origin);
  const privateReads = ['user.bootstrap', 'follow.list'].map(action => transport.callPreviewAction({ action }, 12000, true));
  await transport.callPreviewAction({ action: 'catalog.get' }, 12000, true);
  assert.equal(sync, 0);
  assert.equal(reads.length, 1);
  assert.equal(b.calls.length, 1);
  assert.equal(b.calls[0].header.Authorization, undefined);
  reads[0].success({ data: { token: 'existing', expiresAt: Date.now() + 900000 } });
  await Promise.all(privateReads);
  assert.equal(b.count(), 0);
  assert.deepEqual(b.calls.slice(1).map(call => call.header.Authorization), ['Bearer existing', 'Bearer existing']);
});

test('reset during a storage read cannot restore the previous identity or send a retired write', async () => {
  const b = bridge();
  let read;
  b.wx.getStorage = options => { read = options; };
  const transport = createPreviewTransport(b.wx, origin);
  const stale = assert.rejects(transport.callPreviewAction({ action: 'quota.signin' }, 35000, false),
    error => error.code === 'query_account_changed');
  transport.clearSession();
  const session = await transport.ensureSession();
  read.success({ data: { token: 'old', expiresAt: Date.now() + 900000 } });
  await stale;
  assert.equal(await transport.ensureSession(), session);
  assert.equal(b.count(), 1);
  assert.equal(b.calls.filter(call => call.url.endsWith('/action')).length, 0);
});

test('lost session storage callback falls back to a single fresh login, ignoring a late cached token', async () => {
  const rt = runtime(undefined, { realApi: true });
  const b = bridge();
  let read;
  b.wx.getStorage = options => { read = options; };
  const transport = rt.load('utils/preview-server.js').createPreviewTransport(b.wx, origin);
  const one = transport.ensureSession(), two = transport.ensureSession();
  assert.equal([...rt.timers.values()][0].ms, 120);
  await rt.nextTimer();
  const [fresh, other] = await Promise.all([one, two]);
  read.success({ data: { token: 'old', expiresAt: Date.now() + 900000 } });
  assert.equal(fresh, other);
  assert.equal(await transport.ensureSession(), fresh);
  assert.equal(b.count(), 1);
  assert.equal(rt.timers.size, 0);
});

test('only a query landing preloads its selection and receipt, and the page reuses both reads', async () => {
  for (const path of ['pages/mine/index', 'pages/guide/index', 'pages/query/index']) {
    const rt = runtime(undefined, { realApi: true });
    rt.wx.getAccountInfoSync = () => ({ miniProgram: { appId: consumerAppid, envVersion: 'release' } });
    const b = bridge(request => ({ statusCode: 200, data: { ok: true, data: request.data.action === 'catalog.get'
      ? { unchanged: true } : { identity: { userKey: 'owner' }, quota: { balance: 1 }, membership: {}, limits: {} } } }));
    Object.assign(rt.wx, b.wx);
    const reads = [];
    rt.wx.getStorage = options => { reads.push(options.key); queueMicrotask(options.fail); };
    rt.load('app.js');
    rt.app.onLaunch({ path });
    await new Promise(setImmediate);
    const queryKeys = () => reads.filter(key => key.startsWith('gxs_query_')).sort();
    if (path === 'pages/query/index') {
      const expected = ['gxs_query_result_v1', 'gxs_query_selection_v1'];
      assert.deepEqual(queryKeys(), expected);
      const page = rt.instance(path + '.js');
      await page.onLoad();
      assert.equal(page.data.ready, true);
      assert.deepEqual(queryKeys(), expected);
      page.onUnload();
    } else assert.deepEqual(queryKeys(), []);
    assert.equal(b.calls.some(call => call.data.action === 'query.pickup'), false);
  }
});

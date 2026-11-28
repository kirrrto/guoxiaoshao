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
  assert.equal(b.calls[0].header['X-Gxs-Client-Transport'],'direct-v2');
  const a={action:'follow.list',payload:{x:1},clientTraceId:'aaaaaaaa'}, d={action:'deadline.list',payload:{},clientTraceId:'bbbbbbbb'};
  const results=await Promise.all([adapter.callPreviewAction(a,12000,true),adapter.callPreviewAction(d,12000,true)]);
  assert.ok(results.every(r=>r.result.ok)); assert.equal(b.count(),1);
  assert.deepEqual(b.calls.slice(1).map(x=>x.url),[origin+'/api/guoxiaoshao/login',origin+'/api/guoxiaoshao/action',origin+'/api/guoxiaoshao/action']);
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

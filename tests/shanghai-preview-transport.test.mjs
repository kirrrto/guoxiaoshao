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

test('independent concurrent business calls share one login and preserve action envelopes and traces', async () => {
  const b=bridge();const adapter=createPreviewTransport(b.wx,origin);
  const a={action:'catalog.get',payload:{x:1},clientTraceId:'aaaaaaaa'}, d={action:'follow.list',payload:{},clientTraceId:'bbbbbbbb'};
  const results=await Promise.all([adapter.callPreviewAction(a,12000,true),adapter.callPreviewAction(d,12000,true)]);
  assert.ok(results.every(r=>r.result.ok)); assert.equal(b.count(),1);
  assert.deepEqual(b.calls.map(x=>x.url),[origin+'/api/guoxiaoshao/login',origin+'/api/guoxiaoshao/action',origin+'/api/guoxiaoshao/action']);
  assert.equal(b.calls[0].header.Authorization,undefined); assert.deepEqual(b.calls[0].data,{code:'synthetic-code-1'});
  assert.deepEqual(b.calls.slice(1).map(x=>x.data),[a,d]);assert.equal(b.calls[1].header.Authorization,b.calls[2].header.Authorization);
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

test('falls back cleanly to wx.cloud bridge if request domain is not yet configured', async () => {
  let cloudCalls = 0;
  const wx = {
    login(o) { queueMicrotask(() => o.success({ code: 'c1' })); },
    request(o) { queueMicrotask(() => o.fail({ errMsg: 'request:fail url not in domain list' })); return { abort() {} }; },
  };
  const adapter = createPreviewTransport(wx, origin, Date.now, {
    apiFunction: 'gxs_api',
    fallbackCloud: async () => ({
      async callFunction({ name, data }) {
        cloudCalls++;
        assert.equal(name, 'gxs_api');
        return { result: { ok: true, data: { via: 'cloud', action: data.action } } };
      },
    }),
  });
  const r1 = await adapter.callPreviewAction({ action: 'catalog.get', payload: {} }, 12000, true);
  const r2 = await adapter.callPreviewAction({ action: 'follow.list', payload: {} }, 12000, true);
  assert.equal(r1.result.data.via, 'cloud');
  assert.equal(r2.result.data.action, 'follow.list');
  assert.equal(cloudCalls, 2);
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
  assert.equal(byStore.R577.reason, '');
  assert.equal(byStore.R578.reason, '查询超时');
  page.onUnload();
});

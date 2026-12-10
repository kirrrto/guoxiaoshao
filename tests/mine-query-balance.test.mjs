import test from 'node:test';
import assert from 'node:assert/strict';
import { runtime } from './helpers/miniprogram-runtime.mjs';
import { createFixture, userContext } from './helpers/fixture.mjs';

test('Mine updates the signed-in account balance without fetching personal credit history', async () => {
  const fixture = createFixture();
  let actor = userContext('balance-owner-a');
  const rt = runtime(async (action, payload) => {
    const result = await fixture.call(action, payload, actor);
    assert.ok(result.ok, JSON.stringify(result.error));
    return result.data;
  });
  const mine = rt.instance('pages/mine/index.js');
  await mine.onLoad();
  assert.equal(mine.data.quota.balance, 0);
  await mine.onSignin();
  assert.equal(mine.data.quota.balance, 1);
  assert.equal(mine.data.quota.signedInToday, true);
  mine.onHide();
  await mine.onShow();
  assert.equal(mine.data.quota.balance, 1);
  actor = userContext('balance-owner-b');
  await mine.refresh({ force: true });
  assert.equal(mine.data.quota.balance, 0);
  assert.equal(mine.data.quota.signedInToday, false);
  assert.equal(rt.calls.filter(call => call.action === 'quota.signin').length, 1);
  assert.equal(rt.calls.filter(call => call.action === 'quota.ledger').length, 0);
});

test('Mine rereads only the account across Beijing midnight and retires timers on hide, account switch and unload', async t => {
  const start = '2026-12-10T15:59:59.950Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(start) });
  const fixture = createFixture({ start });
  let actor = userContext('day-owner-a');
  const rt = runtime(async (action, payload) => {
    const result = await fixture.call(action, payload, actor);
    assert.ok(result.ok, JSON.stringify(result.error));
    return result.data;
  });
  const mine = rt.instance('pages/mine/index.js');
  await mine.onLoad();
  await mine.onSignin();
  const boundary = rt.timers.get(mine.quotaDayTimer);
  assert.equal(boundary.ms, 50);
  assert.equal(mine.data.quota.signedInToday, true);
  const before = rt.calls.length;
  fixture.advance(60); t.mock.timers.tick(60);
  await boundary.fn(); await boundary.fn();
  assert.deepEqual(rt.calls.slice(before).map(call => call.action), ['user.bootstrap']);
  assert.equal(mine.data.quota.signedInToday, false);
  assert.equal(mine.data.quota.balance, 1);
  assert.equal(mine.data.quota.dayKey, '2026-12-11');
  const nextTimer = mine.quotaDayTimer, next = rt.timers.get(nextTimer);
  mine.onHide();
  assert.equal(rt.timers.has(nextTimer), false);
  await next.fn();
  assert.equal(rt.calls.length, before + 1);
  await mine.onShow();
  const old = rt.timers.get(mine.quotaDayTimer);
  actor = userContext('day-owner-b');
  await mine.refresh({ force: true });
  const afterSwitch = rt.calls.length;
  await old.fn();
  assert.equal(rt.calls.length, afterSwitch);
  assert.equal(mine.data.quota.balance, 0);
  const retired = rt.timers.get(mine.quotaDayTimer);
  mine.onUnload(); await retired.fn();
  assert.equal(rt.calls.length, afterSwitch);
});

test('a day rollover response arriving after Mine is hidden waits for the next visible refresh', async t => {
  const start = '2026-12-10T15:59:59.980Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(start) });
  const f = createFixture({ start });
  let waitOnRead = false, finish;
  const held = new Promise(resolve => { finish = resolve; });
  const rt = runtime(async (action, payload) => {
    const response = await f.call(action, payload);
    assert.ok(response.ok);
    if (waitOnRead && action === 'user.bootstrap') await held;
    return response.data;
  });
  const mine = rt.instance('pages/mine/index.js');
  await mine.onLoad(); await mine.onSignin();
  const midnight = rt.timers.get(mine.quotaDayTimer);
  const before = rt.calls.length;
  waitOnRead = true; f.advance(30); t.mock.timers.tick(30);
  const refresh = midnight.fn();
  mine.onHide(); finish(); await refresh;
  assert.deepEqual(rt.calls.slice(before).map(call => call.action), ['user.bootstrap']);
  assert.equal(mine.data.quota.signedInToday, true);
  assert.equal(mine.quotaDayTimer, null);
  await mine.onShow();
  assert.equal(mine.data.quota.signedInToday, false);
  assert.equal(mine.data.quota.dayKey, '2026-12-11');
  assert.equal(rt.calls.filter(call => call.action === 'user.bootstrap').length, 2);
});

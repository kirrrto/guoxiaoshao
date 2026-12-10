import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixture } from './helpers/fixture.mjs';
import { runtime } from './helpers/miniprogram-runtime.mjs';

const format = { format: 'compact-v1' };

async function coldLaunch(server, disk = new Map()) {
  const device = runtime();
  for (const [key, value] of disk) device.storage.set(key, structuredClone(value));
  const requests = [];
  const { getRegionalCatalog } = device.load('utils/market-catalog-cache.js');
  const serve = async (action, payload) => {
    requests.push(payload);
    const result = await server.call(action, payload);
    assert.equal(result.ok, true);
    return result.data;
  };
  return { device, requests, get: () => getRegionalCatalog(serve, format), getRegionalCatalog };
}

test('a new process restores public options with one small response and uses current server switches', async () => {
  const server = createFixture({ config: { internationalMarkets: { JP: true } } });
  const first = await coldLaunch(server);
  const full = await first.get();
  assert.equal(first.requests[0].ifVersion, undefined);
  const [disk] = first.device.storage.values();
  assert.deepEqual(Object.keys(disk).sort(), ['markets', 'values', 'version']);
  assert.ok(disk.markets.every(site => Object.keys(site).sort().join() === 'code,productRows,stores'));
  await server.repo.saveConfig({ internationalMarkets: { JP: false } });
  const second = await coldLaunch(server, first.device.storage);
  const current = await second.get();
  assert.equal(second.requests.length, 1);
  assert.equal(second.requests[0].ifVersion, full.version);
  assert.equal(current.markets.find(site => site.code === 'JP').enabled, false);
  const decoded = first.device.load('utils/market-catalog.js').decodeMarketCatalog(full);
  assert.deepEqual(JSON.stringify(current.markets.map(m => [m.products, m.stores])),
    JSON.stringify(decoded.markets.map(m => [m.products, m.stores])));
  await assert.rejects(() => second.getRegionalCatalog(async () => { throw Error('offline'); }, format), /offline/);
});

test('invalid disk rows recover in one full retry and a subsequent cold open uses the repaired directory', async () => {
  const server = createFixture(), first = await coldLaunch(server);
  const full = await first.get();
  const [saved] = first.device.storage.values();
  saved.markets[0].productRows[0] = [saved.values.length + 1];
  const repaired = await coldLaunch(server, first.device.storage);
  const result = await repaired.get();
  assert.deepEqual(repaired.requests.map(p => p.ifVersion), [full.version, undefined]);
  assert.equal(result.version, full.version);
  const next = await coldLaunch(server, repaired.device.storage);
  assert.ok((await next.get()).markets[0].products.length);
  assert.equal(next.requests.length, 1);
});

test('a stalled native storage bridge does not block a cold full request or overwrite a newer directory', async () => {
  const server = createFixture(), launch = await coldLaunch(server);
  let read;
  launch.device.wx.getStorage = options => { read = options; };
  const pending = launch.get();
  const guard = [...launch.device.timers.values()].find(timer => timer.ms === 24);
  assert.ok(read && guard);
  guard.fn();
  const full = await pending;
  read.success({ data: { version: 'obsolete' } });
  assert.equal(launch.requests.length, 1);
  assert.equal(launch.requests[0].ifVersion, undefined);
  assert.equal((await launch.get()).version, full.version);
  assert.equal(launch.requests[1].ifVersion, full.version);
});

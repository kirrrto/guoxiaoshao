import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { runtime } from './helpers/miniprogram-runtime.mjs';

const require = createRequire(import.meta.url);
const share = require('../miniprogram/utils/share.js');
const miniprogramRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../miniprogram');

test('moments share is product intro with logo; friend share can use device art', () => {
  const timeline = share.shareTimeline();
  assert.equal(timeline.imageUrl, share.IMAGE);
  assert.ok(timeline.title.includes('果小哨'));
  assert.ok(timeline.query.includes('share'));

  const empty = share.shareAppMessage('/pages/query/index', {});
  assert.ok(!empty.imageUrl || empty.imageUrl.endsWith('.png'));
  assert.ok(empty.path.startsWith('/pages/query/index?'));
  assert.ok(empty.title.includes('果小哨'));

  const withProduct = share.shareAppMessage('/pages/query/index', {
    selection: { product: { title: 'iPhone 18', imageUrl: 'https://img.example/p.png' } },
  });
  assert.equal(withProduct.imageUrl, 'https://img.example/p.png');
});

test('query share title reflects selected product when present', () => {
  const title = share.shareTitleFor('/pages/query/index', {
    selection: { product: { title: 'iPhone 18 Pro Max 512GB 冰川蓝色' } },
  });
  assert.ok(title.includes('iPhone 18 Pro Max 512GB 冰川蓝色'));
});

test('English share cards localize public product titles and keep personal watches private', () => {
  const rt = runtime();
  rt.wx.getAppBaseInfo = () => ({ language: 'en-US' });
  const local = rt.load('utils/share.js');
  const card = local.shareAppMessage('/pages/query/index', {
    selection: { product: { title: 'iPhone 18 Pro' } },
  });
  assert.equal(card.title, 'Guoxiaoshao · Check pickup for iPhone 18 Pro');
  const personal = local.shareAppMessage('/pages/follow/index', { deadlines: [{ title: 'Private' }] });
  assert.equal(personal.title, local.shareTimeline().title);
  assert.match(personal.title, /^Guoxiaoshao/);
  assert.equal(personal.imageUrl, local.IMAGE);
  for (const route of Object.keys(local.PAGE_META)) {
    assert.doesNotMatch(local.shareAppMessage(route, {}).title, /[\u3400-\u9fff]/u, route);
  }
});

test('every consumer tab page exposes onShareAppMessage and onShareTimeline', () => {
  for (const route of ['pages/query/index.js', 'pages/follow/index.js', 'pages/markets/index.js', 'pages/mine/index.js']) {
    const rt = runtime();
    const page = rt.instance(route);
    assert.equal(typeof page.onShareAppMessage, 'function', route);
    assert.equal(typeof page.onShareTimeline, 'function', route);
    const appShare = page.onShareAppMessage();
    assert.ok(appShare && appShare.path.includes(route.includes('/follow/') ? '/pages/follow/index' : route.includes('/markets/') ? '/pages/markets/index' : '/pages/query/index'));
    const timeline = page.onShareTimeline();
    assert.equal(timeline.imageUrl, share.IMAGE);
  }
});

test('legacy history shares use the current query entry and never capture the private browsing screen', () => {
  const page = runtime().instance('pages/history/index.js');
  const card = page.onShareAppMessage();
  assert.match(card.path, /^\/pages\/query\/index\?/);
  assert.doesNotMatch(card.title, /历史/);
  assert.equal(card.imageUrl, share.IMAGE);
  assert.equal(page.onShareTimeline, undefined);
});

test('personal home shares the generic brand card and never private deadline titles or a page screenshot', () => {
  const result = share.shareAppMessage('/pages/follow/index', { deadlines: [{ title: 'private coupon', dueDate: '2027-01-01' }], follows: [] });
  assert.equal(result.imageUrl, share.IMAGE);
  assert.equal(result.path, '/pages/follow/index?from=share_follow');
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('share menus come from the page handlers, not an invalid page json key', () => {
  // Defining onShareAppMessage and onShareTimeline (tested above) shows both menu
  // items. "menus" is a wx.showShareMenu option, not a page configuration field.
  for (const page of ['query', 'follow', 'markets', 'mine']) {
    const config = JSON.parse(fs.readFileSync(path.join(miniprogramRoot, 'pages', page, 'index.json'), 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(config, 'menus'), false, page);
  }
});

test('Moments cards replace the cached legacy mark and reuse the new logo across launches', () => {
  const files = new Map([['wxfile://usr/gxs-share-logo-v1.png', 'old logo']]);
  const bytes = fs.readFileSync(path.join(miniprogramRoot, share.IMAGE));
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const expected = `wxfile://usr/gxs-share-logo-${digest}.png`;
  let copies = 0;
  function launch() {
    const rt = runtime();
    rt.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
    rt.wx.getFileSystemManager = () => ({
      accessSync: target => { if (!files.has(target)) throw Error('no such file'); },
      copyFileSync: (source, target) => {
        assert.equal(source, '/' + share.IMAGE);
        copies++;
        files.set(target, bytes);
      },
    });
    return rt.load('utils/share.js');
  }
  const first = launch();
  assert.equal(first.shareTimeline().imageUrl, expected);
  assert.equal(first.shareTimeline().imageUrl, expected);
  assert.equal(launch().shareTimeline().imageUrl, expected);
  assert.equal(files.get(expected), bytes);
  assert.equal(copies, 1);
});

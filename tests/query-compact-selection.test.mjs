import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runtime } from './helpers/miniprogram-runtime.mjs';

const require = createRequire(import.meta.url);
const seed = require('../miniprogram/config/catalog-seed.js');
const product = seed.products.find(p => p.model === 'iPhone 18 Pro' && p.attributes.capacity === '512GB' && p.attributes.color === '银色');
const otherProduct = seed.products.find(p => p.model === 'iPhone 18 Pro Max' && p.attributes.capacity === '512GB' && p.attributes.color === '银色');
const saved = () => ({ partNumber: product.partNumber, storeNumbers: ['R577', 'R639'] });
const boot = () => ({ identity: { userKey: 'account-a' }, membership: { active: false }, quota: { balance: 4, queryCost: 1, signedInToday: true },
  limits: { queryMaxStores: 3 }, collector: { state: 'running' }, followCount: 0 });
const copy = value => JSON.parse(JSON.stringify(value));
const response = payload => ({ ok: true, product: seed.products.find(p => p.partNumber === payload.partNumber), balance: 3, quotaRevision: 1,
  queriedAt: new Date().toISOString(), results: payload.storeNumbers.map(storeNumber => ({ storeNumber, status: 'available', observedAt: new Date().toISOString() })) });

async function opened({ value = saved(), cache, catalogData, query = async payload => response(payload), getCurrentPages, getBoot = boot } = {}) {
  const rt = runtime(async (action, payload) => action === 'user.bootstrap' ? getBoot()
    : action === 'catalog.get' ? { unchanged: true } : action === 'query.pickup' ? query(payload) : {}, { getCurrentPages });
  if (value) rt.storage.set('gxs_query_selection_v1', value);
  if (cache) rt.storage.set('gxs_query_result_v1', cache);
  if (catalogData) rt.storage.set('gxs_catalog_v1', catalogData);
  const page = rt.instance('pages/query/index.js');
  await page.onLoad();
  const ticks = [], scrolls = [];
  rt.wx.nextTick = callback => ticks.push(callback);
  rt.wx.pageScrollTo = options => scrolls.push(options);
  return { rt, page, ticks, scrolls };
}

function select(page, partNumber = otherProduct.partNumber, storeNumbers = ['R577']) {
  page.onPickerChange({ detail: { partNumber, product: page.catalog.productByPart[partNumber],
    storeNumbers, stores: storeNumbers.map(number => page.catalog.storeByNumber[number]) } });
}

test('category shortcuts prepare the pictured queryable SKU without charging, saving or issuing a search', async () => {
  const { page, rt } = await opened({ value: null });
  const categories = page.data.pickupCategories;
  assert.deepEqual(Array.from(categories, c => c.key), ['iphone', 'ipad', 'mac', 'airpods', 'vision', 'homepod']);
  assert.ok(JSON.stringify(categories).length < 1500);
  const callCount = rt.calls.length;
  for (const entry of categories) {
    const product = page.catalog.productByPart[entry.partNumber];
    assert.equal(product.category, entry.key);
    assert.equal(product.querySupported, true);
    assert.match(entry.imageDisplayUrl, /^\/images\/products\//);
    page.onEditSelection({ currentTarget: { dataset: { part: entry.partNumber } } });
    assert.equal(page.data.draftValue.partNumber, entry.partNumber);
    assert.equal(page.data.draftNeedsProduct, false);
    assert.equal(page.data.draftNeedsStore, true);
    assert.equal(page.draftHasChanges(page.readDraftSelection()), false);
    page.onCloseSelection();
    assert.equal(page.selection.partNumber, null);
    assert.equal(rt.storage.has('gxs_query_selection_v1'), false);
  }
  assert.equal(rt.calls.length, callCount);
  page.onUnload();
});

test('category framing is limited to known image sources, even when a Mac SKU remains the same', async () => {
  const { page } = await opened({ value: null });
  const mac = page.data.pickupCategories.find(item => item.key === 'mac');
  assert.equal(mac.imageFitClass, 'pickup-mac');
  assert.equal(page.data.pickupCategories.find(item => item.key === 'vision').imageFitClass, 'pickup-vision');
  const original = page.catalog.productByPart[mac.partNumber];
  for (const imageUrl of [original.imageUrl.replace('202601', '202702'), original.imageUrl.replace('13inch-', 'new-').replace('15inch-', 'new-'), '']) {
    const family = { familyKey: 'macbook-air', products: [{ ...original, imageUrl }] };
    page.applyCatalog({ ...page.catalog, categories: [{ key: 'mac', name: 'Mac', families: [family] }] });
    assert.equal(page.data.pickupCategories[0].imageFitClass, '', 'unknown sources keep the full aspect-fit frame');
  }
  page.onUnload();
});

test('late category actions cannot resurrect retired, unsupported or custom configurations', async () => {
  const { page } = await opened({ value: null });
  const entry = page.data.pickupCategories[0];
  const event = { currentTarget: { dataset: { part: entry.partNumber } } };
  page.onCategoryImageError(event);
  assert.equal(page.data.pickupCategories[0].imageDisplayUrl, '');
  const original = page.catalog.productByPart[entry.partNumber];
  const products = [{ ...original, querySupported: false }, { ...original, comingSoon: true }, { ...original, targetType: 'apple_cto' }];
  page.applyCatalog({ ...page.catalog, categories: [{ key: entry.key, families: [{ products }] }] });
  assert.equal(page.data.pickupCategories.length, 0);
  page.onEditSelection(event);
  assert.equal(page.data.sheetVisible, false);
  page.onEditSelection();
  assert.equal(page.data.sheetVisible, true);
  page.onUnload();
});

test('valid saved selection opens as a compact exact-product and store summary without querying', async () => {
  const { rt, page, scrolls } = await opened();
  assert.equal(page.data.sheetVisible, false);
  assert.equal(page.data.selectionCanCollapse, true);
  assert.equal(page.selection.partNumber, product.partNumber);
  assert.deepEqual(copy(page.selection.storeNumbers), ['R577', 'R639']);
  assert.equal(page.data.selectionSummary.title, product.title);
  assert.ok(page.data.selectionSummary.imageUrl);
  assert.equal(page.data.selectionSummary.cityLabel, '广州 · 2 家门店');
  assert.equal(page.data.selectionSummary.storeLabel, '天环广场、珠江新城');
  assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 0);
  assert.equal(scrolls.length, 0);
  page.onUnload();
});

test('a late catalog makes the saved SKU actionable without changing an open draft or querying', async () => {
  const laterProduct = { ...product, partNumber: 'CACHED-SKU', title: 'New storage variant' };
  const value = { partNumber: laterProduct.partNumber, storeNumbers: ['R639', 'R577'] };
  const { page, rt } = await opened({ value });
  assert.equal(page.selection.product, null);
  assert.equal(page.data.selectionCanCollapse, false);
  page.onEditSelection();
  const draft = { partNumber: otherProduct.partNumber, product: otherProduct, storeNumbers: ['R577'] };
  page.onDraftChange({ detail: draft });
  const store = { ...page.catalog.storeByNumber.R639, name: 'Renamed store' };
  page.applyCatalog({ ...page.catalog, version: 'full-catalog',
    productByPart: { ...page.catalog.productByPart, [laterProduct.partNumber]: laterProduct },
    storeByNumber: { ...page.catalog.storeByNumber, R639: store } });
  assert.equal(page.selection.product, laterProduct);
  assert.equal(page.selection.stores[0], store);
  assert.equal(page.data.selectionCanCollapse, true);
  assert.equal(page.data.selectionSupportsFollow, true);
  assert.deepEqual(copy(page.draftSelection), draft);
  page.onCloseSelection();
  let target;
  page.navigateToFollow = input => { target = input; };
  page.onFollowSelection();
  assert.deepEqual(copy(target), { ...value, title: laterProduct.title });
  assert.equal(rt.calls.filter(c => c.action === 'query.pickup' || c.action === 'follow.save').length, 0);
  page.onUnload();
});

test('a single stale warning covers matching store states while keeping each observation time', async () => {
  const value = { partNumber: product.partNumber, storeNumbers: ['R765', 'R320'] };
  const firstTime = new Date(Date.now() - 86400000).toISOString();
  const secondTime = new Date(Date.now() - 90000000).toISOString();
  const cache = { ...response(value), results: [
    { storeNumber: 'R765', status: 'available', observedAt: firstTime },
    { storeNumber: 'R320', status: 'unavailable', observedAt: secondTime },
  ] };
  const { page } = await opened({ value, cache });
  assert.equal(page.data.selectionSummary.cityLabel, '2 家门店');
  assert.equal(page.data.selectionSummary.storeLabel, '合肥万象城、北京 · 三里屯');
  const [first, second] = page.data.result.results;
  assert.equal(first.city, '');
  assert.equal(second.city, '北京');
  assert.equal(first.sharedFreshness, true);
  assert.notEqual(first.observedText, second.observedText);
  assert.notEqual(first.lastKnownText, second.lastKnownText);
  page.querySnapshot = { ...cache, results: [cache.results[0], { ...cache.results[1], observedAt: new Date().toISOString() }] };
  page.refreshQuerySnapshot();
  assert.equal(page.data.result.results[0].sharedFreshness, false);
  page.onUnload();
});

test('first visit and invalid or incomplete saved selections require explicit repair before querying', async () => {
  // Unavailable-selection behavior must still be exercised when every SKU in
  // the current bundled catalog has been verified.
  const unsupported = { ...seed.products[0], supported: false, comingSoon: true };
  const catalogData = { ...seed, version: `${seed.version}-unsupported-fixture`,
    products: seed.products.map(p => p.partNumber === unsupported.partNumber ? unsupported : p) };
  for (const value of [null, { partNumber: 'REMOVED', storeNumbers: ['R577'] },
    { partNumber: unsupported.partNumber, storeNumbers: ['R577'] },
    { partNumber: product.partNumber, storeNumbers: [] },
    { partNumber: product.partNumber, storeNumbers: ['REMOVED'] },
    { partNumber: product.partNumber, storeNumbers: ['R577', 'REMOVED'] }]) {
    const { rt, page } = await opened({ value, catalogData });
    assert.equal(page.data.selectionCanCollapse, false, JSON.stringify(value));
    assert.equal(page.data.sheetVisible, false, 'loading a saved scope does not open an editor');
    await page.onQuery();
    assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 0);
    page.onUnload();
  }
});

test('the store row jumps once after mounting, and changing only stores never queries or replaces the product', async () => {
  const { page, rt } = await opened();
  const jumps = [];
  const sheet = { revealSection: (...args) => jumps.push(args) };
  const picker = { getSelection: () => page.draftSelection };
  page.selectComponent = id => id === '#query-config-sheet' ? sheet : picker;
  page.onEditSelection({ currentTarget: { dataset: { section: 'stores' } } });
  assert.equal(jumps.length, 0);
  page.onDraftChange({ detail: page.selection });
  assert.deepEqual(jumps, [[picker, '.picker-store-heading', '.picker-current-summary']]);
  page.onDraftChange({ detail: { ...page.selection, storeNumbers: ['R639'] } });
  assert.equal(jumps.length, 1);
  assert.deepEqual(copy(page.selection.storeNumbers), saved().storeNumbers);
  page.onDoneSelection();
  assert.equal(page.data.sheetVisible, false);
  assert.equal(page.selection.partNumber, product.partNumber);
  assert.deepEqual(copy(page.selection.storeNumbers), ['R639']);
  page.onEditSelection();
  page.onDraftChange({ detail: page.selection });
  assert.equal(jumps.length, 1, 'the product row opens at the start of the picker');
  assert.equal(rt.calls.filter(c => c.action === 'query.pickup').length, 0);
  page.onUnload();
});

test('explicit editing retains the draft picker value and catalog refresh never closes it', async () => {
  const { rt, page } = await opened();
  page.onEditSelection();
  const pickerValue = copy(page.data.draftValue);
  assert.equal(page.data.sheetVisible, true);
  select(page);
  page.applyCatalog({ ...page.catalog, version: `${page.catalog.version}-refresh` });
  assert.equal(page.data.sheetVisible, true);
  assert.equal(page.selection.partNumber, otherProduct.partNumber);
  assert.deepEqual(copy(page.data.draftValue), pickerValue, 'catalog refresh must not reset the mounted picker value');
  page.onDoneSelection();
  assert.equal(page.data.sheetVisible, false);
  assert.equal(page.data.selectionSummary.title, otherProduct.title);
  assert.deepEqual(rt.storage.get('gxs_query_selection_v1'), { partNumber: otherProduct.partNumber, storeNumbers: ['R577'] });
  assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 0);
  page.onUnload();
});

test('a disappeared catalog SKU requires review and cannot be silently confirmed', async () => {
  const { page, rt } = await opened();
  const productByPart = { ...page.catalog.productByPart };
  delete productByPart[product.partNumber];
  page.applyCatalog({ ...page.catalog, productByPart, version: 'removed-sku' });
  assert.equal(page.selectionNeedsReview, true);
  assert.equal(page.data.selectionCanCollapse, false);
  page.onEditSelection();
  page.onDoneSelection();
  assert.equal(page.data.sheetVisible, true);
  assert.match(rt.messages.at(-1), /有效门店/);
  assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 0);
  page.onUnload();
});

test('an unverified Duo selection can be saved and restored while query and follow remain blocked', async () => {
  const duo = { ...seed.products.find(p => p.partNumber === 'MK2M4CH/A'), supported: false, comingSoon: true };
  const catalogData = { ...seed, version: `${seed.version}-old-cloud-duo`,
    products: seed.products.map(p => p.partNumber === duo.partNumber ? duo : p) };
  const { page, rt } = await opened({ value: null, catalogData });
  page.onEditSelection();
  page.draftSelection = { partNumber: duo.partNumber, product: page.catalog.productByPart[duo.partNumber],
    storeNumbers: ['R577', 'R639'], stores: ['R577', 'R639'].map(n => page.catalog.storeByNumber[n]) };
  page.onDoneSelection();
  assert.equal(page.data.sheetVisible, false);
  assert.equal(page.data.selectionSummary.title, duo.title);
  assert.deepEqual(rt.storage.get('gxs_query_selection_v1'), { partNumber: duo.partNumber, storeNumbers: ['R577', 'R639'] });
  assert.equal(page.data.selectionCanCollapse, false);
  assert.match(page.data.selectionNotice, /配置已保存/);
  await page.onQuery();
  page.data.boot.member = true;
  page.onAddFollow();
  assert.equal(rt.app.globalData.pendingFollow, null);
  assert.equal(rt.calls.filter(c => c.action === 'query.pickup' || c.action === 'follow.save').length, 0);
  page.onUnload();
  const restored = await opened({ value: rt.storage.get('gxs_query_selection_v1'), catalogData });
  assert.equal(restored.page.selection.partNumber, duo.partNumber);
  assert.deepEqual(copy(restored.page.selection.storeNumbers), ['R577', 'R639']);
  assert.match(restored.page.data.selectionNotice, /配置已保存/);
  restored.page.onUnload();
});

test('old results are marked separately and their requery and follow retain their own targets', async () => {
  const original = saved();
  const { page, rt } = await opened({ cache: response(original) });
  assert.equal(page.data.resultTargetDifferent, false);
  select(page, product.partNumber, ['R639', 'R577']);
  assert.equal(page.data.resultTargetDifferent, false, 'store order alone does not make a different target');
  select(page);
  assert.equal(page.data.resultTargetDifferent, true);
  assert.equal(page.data.result.product.partNumber, product.partNumber);
  assert.deepEqual(copy(page.data.result.results.map(row => row.storeNumber)), original.storeNumbers);
  page.data.boot.member = true;
  page.onAddFollow();
  assert.deepEqual(copy(rt.app.globalData.pendingFollow), { ...original, userKey: 'account-a' });
  await page.onRequery();
  const call = rt.calls.find(call => call.action === 'query.pickup');
  assert.equal(call.payload.partNumber, original.partNumber);
  assert.deepEqual(call.payload.storeNumbers, original.storeNumbers);
  assert.equal(page.selection.partNumber, otherProduct.partNumber);
  assert.equal(page.data.resultTargetDifferent, true);
  page.onUnload();
});

test('only successful explicit queries schedule result focus; snapshots and polling keep position', async () => {
  const { page, rt, ticks, scrolls } = await opened({ cache: response(saved()) });
  page.visible = true;
  page.refreshQuerySnapshot();
  page.startFollowPolling();
  await rt.nextTimer();
  assert.equal(ticks.length, 0);
  assert.equal(scrolls.length, 0);
  await page.onQuery();
  assert.equal(ticks.length, 1);
  assert.equal(scrolls.length, 0);
  ticks.shift()();
  assert.equal(scrolls.length, 1);
  assert.equal(scrolls[0].selector, '#query-result');
  assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 1);
  page.onHide();
  page.onUnload();
});

test('editing while a query is pending preserves the new selection and cancels late result focus', async () => {
  let resolveQuery;
  const { page, ticks, scrolls } = await opened({ query: payload => new Promise(resolve => { resolveQuery = () => resolve(response(payload)); }) });
  page.visible = true;
  const pending = page.onQuery();
  page.onEditSelection();
  select(page);
  page.onDoneSelection();
  resolveQuery();
  await pending;
  ticks.splice(0).forEach(callback => callback());
  assert.equal(scrolls.length, 0);
  assert.equal(page.selection.partNumber, otherProduct.partNumber);
  assert.equal(page.data.sheetVisible, false);
  assert.equal(page.data.result.product.partNumber, product.partNumber);
  assert.equal(page.data.resultTargetDifferent, true);
  page.onUnload();
});

test('leaving and returning during a query prevents its delayed result from moving the new viewport', async () => {
  let resolveQuery;
  const { page, ticks, scrolls } = await opened({ query: payload => new Promise(resolve => { resolveQuery = () => resolve(response(payload)); }) });
  page.visible = true;
  const pending = page.onQuery();
  page.onHide();
  await page.onShow();
  resolveQuery();
  await pending;
  ticks.splice(0).forEach(callback => callback());
  assert.equal(scrolls.length, 0);
  page.onHide();
  page.onUnload();
});

test('queued focus checks interaction and visibility again after the native render tick', async () => {
  for (const cancel of [page => page.onEditSelection(), page => page.onSelectionInteraction(), page => page.onHide()]) {
    const { page, ticks, scrolls } = await opened();
    page.visible = true;
    await page.onQuery();
    assert.equal(ticks.length, 1);
    cancel(page);
    ticks.shift()();
    assert.equal(scrolls.length, 0);
    page.onUnload();
  }
});

test('optional focus APIs missing or failing do not discard a successful query', async () => {
  for (const behavior of ['no-next-tick', 'no-scroll', 'scroll-throws', 'tick-throws']) {
    const { page, rt, ticks } = await opened();
    page.visible = true;
    if (behavior === 'no-next-tick') delete rt.wx.nextTick;
    if (behavior === 'no-scroll') delete rt.wx.pageScrollTo;
    if (behavior === 'scroll-throws') rt.wx.pageScrollTo = () => { throw Error('not available'); };
    if (behavior === 'tick-throws') rt.wx.nextTick = () => { throw Error('not available'); };
    await page.onQuery();
    ticks.splice(0).forEach(callback => callback());
    assert.equal(page.data.result.product.partNumber, product.partNumber);
    assert.equal(page.data.querying, false);
    assert.ok(rt.storage.get('gxs_query_result_v1'));
    assert.equal(rt.messages.length, 0);
    page.onUnload();
  }
});

test('denied queries never schedule focus or create a successful result', async () => {
  const { page, ticks, scrolls } = await opened({ query: async () => ({ ok: false, reason: 'quota_empty', balance: 0 }) });
  page.visible = true;
  await page.onQuery();
  assert.equal(page.data.result, null);
  assert.equal(ticks.length, 0);
  assert.equal(scrolls.length, 0);
  page.onUnload();
});

test('returning after membership activation clears obsolete free-user query restrictions', async () => {
  for (const reason of ['insufficient_credits', 'new_product_restricted']) {
    let active = false;
    const { page, rt } = await opened({ getBoot: () => ({ ...boot(), membership: { active } }),
      query: async () => ({ ok: false, reason, balance: 0 }) });
    await page.onQuery();
    assert.equal(page.data.boot.member, false);
    assert.equal(page.data.restrictionReason, reason);
    assert.ok(page.data.restriction);
    page.onHide();
    active = true;
    rt.load('utils/store.js').invalidateBootstrap();
    await page.onShow();
    assert.equal(page.data.boot.member, true, 'the refreshed server membership is applied');
    assert.equal(page.data.restriction, null, reason);
    assert.equal(page.data.restrictionReason, null, reason);
    assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 1, 'activation never starts a query');
    page.onUnload();
  }
});

test('membership activation preserves genuine upstream query failures and pacing notices', async () => {
  for (const reason of ['upstream_unavailable', 'upstream_paused', 'upstream_budget_limited', 'query_refresh_pending', 'query_rate_limited']) {
    let active = false;
    const { page, rt } = await opened({ getBoot: () => ({ ...boot(), membership: { active } }),
      query: async () => ({ ok: false, reason, balance: 4, retryAfterMs: 2000 }) });
    await page.onQuery();
    const restriction = page.data.restriction;
    page.onHide();
    active = true;
    rt.load('utils/store.js').invalidateBootstrap();
    await page.onShow();
    assert.equal(page.data.boot.member, true);
    assert.equal(page.data.restriction, restriction, reason);
    assert.equal(page.data.restrictionReason, reason);
    page.onUnload();
  }
});

test('refunded upstream failures without a product keep the requested identity and show the real failure', async () => {
  for (const reason of ['query_failed', 'upstream_paused', 'upstream_budget_limited']) {
    const { page, rt, ticks } = await opened({ query: async () => ({ ok: false, reason, results: [],
      balance: 4, charged: 1, refunded: 1, retryAfterMs: 1201, queriedAt: new Date().toISOString() }) });
    page.visible = true;
    await page.onQuery();
    assert.equal(page.data.result.product.partNumber, product.partNumber, reason);
    assert.equal(page.data.result.ok, false);
    assert.equal(page.data.result.results.length, 0);
    assert.equal(page.data.boot.balance, 4);
    assert.equal(page.data.querying, false);
    assert.equal(rt.storage.has('gxs_pending_q_v1'), false, 'confirmed failed requests must not remain uncertain');
    assert.match(page.data.restriction, /2 秒后可重试/);
    assert.doesNotMatch(page.data.restriction, /结果尚未确认/);
    assert.deepEqual(rt.messages, ['本次未取得有效结果，已返还次数']);
    assert.equal(ticks.length, 0, 'failed requests do not scroll as a success');
    assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 1);
    page.onUnload();
  }
});

test('daily source budget explains midnight recovery to members without raw seconds or credit confusion', async () => {
  const { page } = await opened({ getBoot: () => ({ ...boot(), membership: { active: true } }), query: async () => ({ ok: false, reason: 'upstream_budget_limited', budgetScope: 'daily',
    results: [], balance: 4, charged: 0, refunded: 0, retryAfterMs: 17657000, queriedAt: new Date().toISOString() }) });
  assert.equal(page.data.boot.member, true);
  await page.onQuery();
  assert.match(page.data.restriction, /今日实时查询暂时不可用/);
  assert.match(page.data.restriction, /北京时间次日 00:00 可重试/);
  assert.doesNotMatch(page.data.restriction, /17657|会员次数已用完|预算/);
  page.onUnload();
});

test('continuous request pacing explains a short estimated retry without a daily shutdown or automatic query', async () => {
  for (const results of [undefined, []]) {
    const { page, rt } = await opened({ query: async () => ({ ok: false, reason: 'upstream_budget_limited',
      budgetScope: 'continuous', results, balance: 4, charged: 0, refunded: 0, retryAfterMs: 1501 }) });
    await page.onQuery();
    assert.match(page.data.restriction, /查询请求较多/);
    assert.match(page.data.restriction, /预计约 2 秒后可重试/);
    assert.doesNotMatch(page.data.restriction, /预算|额度|00:00|次日|用完/);
    assert.equal(page.data.boot.balance, 4);
    assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 1);
    assert.equal(rt.timers.size, 0);
    page.onUnload();
  }
});

test('a shared refresh already in flight explains a retry without presenting it as user credit exhaustion', async () => {
  const { page, rt } = await opened({ query: async () => ({ ok: false, reason: 'query_refresh_pending',
    balance: 4, charged: 0, refunded: 0, retryAfterMs: 1000 }) });
  await page.onQuery();
  assert.match(page.data.restriction, /该配置的查询正在更新/);
  assert.match(page.data.restriction, /预计约 1 秒后可重试/);
  assert.doesNotMatch(page.data.restriction, /query_refresh_pending|次数不足|预算|00:00/);
  assert.equal(page.data.result, null);
  assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 1);
  assert.equal(rt.timers.size, 0);
  page.onUnload();
});

test('shared valid observations preserve their actual sampling time and refund notice acknowledges valid results', async () => {
  const sampledAt = new Date(Date.now() - 10000).toISOString();
  const queriedAt = new Date().toISOString();
  const { page, rt } = await opened({ query: async payload => ({ ...response(payload), queriedAt,
    sharedResult: true, allShared: true, balance: 4, charged: 1, refunded: 1,
    results: payload.storeNumbers.map(storeNumber => ({ storeNumber, status: 'available', observedAt: sampledAt, reused: true })) }) });
  await page.onQuery();
  assert.equal(page.data.restriction, null);
  assert.deepEqual(rt.messages, ['已展示最近核实的结果，本次未扣次']);
  assert.equal(page.data.boot.balance, 4);
  for (const row of page.data.result.results) {
    assert.equal(row.observedAt, sampledAt);
    assert.notEqual(row.observedAt, queriedAt);
    assert.equal(row.observationState, 'fresh');
    assert.equal(row.reused, true);
  }
  page.refreshQuerySnapshot();
  assert.ok(page.data.result.results.every(row => row.observedAt === sampledAt));
  const cached = rt.storage.get('gxs_query_result_v1');
  assert.ok(cached.results.every(row => row.observedAt === sampledAt));
  assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 1);
  page.onUnload();

  const reopened = await opened({ cache: cached });
  assert.ok(reopened.page.data.result.results.every(row => row.observedAt === sampledAt));
  assert.equal(reopened.page.data.resultIsCache, true);
  assert.equal(reopened.rt.calls.filter(call => call.action === 'query.pickup').length, 0);
  reopened.page.onUnload();
});

test('mixed shared and newly collected results retain per-store times without claiming a refund', async () => {
  const sampledAt = new Date(Date.now() - 10000).toISOString();
  const collectedAt = new Date().toISOString();
  const { page, rt } = await opened({ query: async payload => ({ ...response(payload), sharedResult: true,
    allShared: false, balance: 3, charged: 1, refunded: 0, results: [
      { storeNumber: 'R577', status: 'available', observedAt: sampledAt, reused: true },
      { storeNumber: 'R639', status: 'unavailable', observedAt: collectedAt },
    ] }) });
  await page.onQuery();
  assert.equal(page.data.restriction, null);
  assert.equal(page.data.result.results[0].observedAt, sampledAt);
  assert.equal(page.data.result.results[1].observedAt, collectedAt);
  assert.equal(page.data.boot.balance, 3);
  assert.equal(rt.messages.length, 0);
  page.onUnload();
});

test('a reused result plus a failed store returns credits without claiming all results failed', async () => {
  const sampledAt = new Date(Date.now() - 10000).toISOString();
  const { page, rt } = await opened({ query: async payload => ({ ...response(payload), sharedResult: true,
    allShared: false, partial: true, billingReason: 'shared_result_no_charge', balance: 4, charged: 1, refunded: 1,
    budgetScope: 'continuous', retryAfterMs: 1000, results: [
      { storeNumber: 'R577', status: 'available', observedAt: sampledAt, reused: true },
      { storeNumber: 'R639', status: 'unknown', reason: { code: 'capacity_wait' } },
    ] }) });
  await page.onQuery();
  assert.match(page.data.restriction, /部分门店暂未查询成功/);
  assert.doesNotMatch(page.data.restriction, /复用近期核实结果/);
  assert.equal(page.data.result.results[0].observedAt, sampledAt);
  assert.equal(page.data.boot.balance, 4);
  assert.deepEqual(rt.messages, ['已展示最近核实的结果，本次未扣次']);
  assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 1);
  page.onUnload();
});

test('a partially guarded response retains both store states and explains the retry delay without auto-querying', async () => {
  const { page, rt } = await opened({ query: async payload => ({ ...response(payload), partial: true, retryAfterMs: 9991,
    charged: 1, refunded: 0, results: [
      { storeNumber: 'R577', status: 'available', observedAt: new Date().toISOString() },
      { storeNumber: 'R639', status: 'unknown', observedAt: new Date().toISOString(), reason: { code: 'upstream_paused', message: '上游暂停' } },
    ] }) });
  await page.onQuery();
  assert.equal(page.data.result.ok, true);
  assert.deepEqual(page.data.result.results.map(row => row.status), ['available', 'unknown']);
  assert.match(page.data.restriction, /部分门店暂未查询成功/);
  assert.match(page.data.restriction, /10 秒后可重试/);
  assert.equal(page.data.boot.balance, 3);
  assert.equal(page.data.querying, false);
  assert.equal(rt.storage.has('gxs_pending_q_v1'), false);
  assert.equal(rt.messages.length, 0);
  assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 1, 'partial results must not initiate another charged query');
  page.onUnload();
});

test('a changed active route blocks queued focus even before its hide callback arrives', async () => {
  let route = 'pages/query/index';
  const { page, ticks, scrolls } = await opened({ getCurrentPages: () => [{ route }] });
  page.visible = true;
  await page.onQuery();
  route = 'pages/follow/index';
  ticks.shift()();
  assert.equal(scrolls.length, 0);
  page.onUnload();
});

test('an older queued query focus cannot run after a newer explicit query has finished', async () => {
  const { page, rt, ticks, scrolls } = await opened();
  page.visible = true;
  await page.onQuery();
  await page.onQuery();
  assert.equal(ticks.length, 2);
  ticks.shift()();
  assert.equal(scrolls.length, 0);
  ticks.shift()();
  assert.equal(scrolls.length, 1);
  const calls = rt.calls.filter(call => call.action === 'query.pickup');
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].payload.queryId, calls[1].payload.queryId);
  page.onUnload();
});

test('a saved custom CTO selection stays reference-only and cannot query or follow', async () => {
  const cto = seed.products.find(product => product.targetType === 'apple_cto'
    && product.attributes.memory === '36GB' && product.attributes.capacity === '1TB');
  const memberBoot = () => ({ ...boot(), member: true, membership: { active: true } });
  const { page, rt } = await opened({ value: { partNumber: cto.partNumber, storeNumbers: ['R577'] }, getBoot: memberBoot });
  assert.equal(page.selection.partNumber, cto.partNumber);
  assert.equal(page.data.selectionCanCollapse, false);
  assert.equal(page.data.selectionSupportsFollow, false);
  assert.equal(page.data.selectionReferenceOnly, true);
  assert.equal(page.data.selectionSummary.title, cto.title);
  assert.match(page.data.selectionNotice, /官网定制款不支持 Apple Store 店内取货/);
  await page.onQuery();
  assert.equal(rt.calls.filter(call => call.action === 'query.pickup').length, 0);
  const message = rt.messages.at(-1);
  assert.match(typeof message === 'string' ? message : message.title, /官网定制款不支持 Apple Store 店内取货/);
  page.onAddFollow();
  assert.equal(rt.app.globalData.pendingFollow, null);
  page.onUnload();
});

test('compactCatalogRaw strips bloated server metadata and onShow keeps accountReady when bootstrap is fresh', async () => {
  const bloated = {
    version: `${seed.version}|compact-test`,
    families: seed.families,
    stores: seed.stores,
    products: [{ ...product, serverProvenance: 'unused-metadata', rawUpstream: { huge: true } }],
  };
  const { rt, page } = await opened({
    catalogData: bloated,
    getBoot: () => ({ ...boot(), serverTime: new Date().toISOString() }),
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  const persisted = rt.storage.get('gxs_catalog_v1');
  assert.equal(persisted.products[0].partNumber, product.partNumber);
  assert.equal(persisted.products[0].serverProvenance, undefined);
  assert.equal(persisted.products[0].rawUpstream, undefined);

  let resetToUnready = false;
  const origSetData = page.setData.bind(page);
  page.setData = patch => {
    if (patch && patch.accountReady === false) resetToUnready = true;
    return origSetData(patch);
  };
  await page.onShow();
  assert.equal(resetToUnready, false);
  assert.equal(page.data.accountReady, true);
  page.onUnload();
});

test('picker translates each complete catalog title before splitting it, including after switching languages', async () => {
  const { rt, page } = await opened({ value: null });
  const lang = rt.load('utils/language.js');
  const picker = rt.instance('components/target-picker/index.js', { maxStores: 3 });
  picker.triggerEvent = () => {};
  picker.lifetimes.attached.call(picker);
  lang.setLanguage('en');
  const products = Object.values(page.catalog.productByPart).filter(p => p.querySupported && !p.comingSoon);
  assert.ok(products.length > 300);
  for (const original of products) {
    const view = picker.publicProduct(original);
    const full = [view.heading, view.detail].filter(Boolean).join(' ');
    const translated = lang.t(original.title).replace(/\s+/g, ' ').trim();
    assert.doesNotMatch(view.detail, /^[-–—] /, original.partNumber);
    const separator = view.detail && translated.slice(view.heading.length).match(/^ [–—-] /);
    assert.equal(separator ? view.heading + separator[0] + view.detail : full, translated, original.partNumber);
    assert.doesNotMatch(full, /[\u3400-\u9fff]/, original.partNumber);
    assert.equal(view.title, original.title, 'raw catalog data must not be overwritten');
  }
  const ipad = products.find(p => p.model === 'iPad mini');
  picker.onValue({ partNumber: ipad.partNumber, storeNumbers: [] });
  const en = picker.data.product.detail;
  assert.match(en, /Wi-Fi/);
  lang.setLanguage('zh-CN');
  assert.match(picker.data.product.detail, /无线局域网/);
  lang.setLanguage('en');
  assert.equal(picker.data.product.detail, en);
  assert.equal(picker.getSelection().partNumber, ipad.partNumber);
  picker.lifetimes.detached.call(picker);
  page.onUnload();
});

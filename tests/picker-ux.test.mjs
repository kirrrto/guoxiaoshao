import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runtime } from './helpers/miniprogram-runtime.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { compareCapacities, capacityBytes, sortFamilies, sortModels, storeMatches, CITY_ALIASES, FAMILY_RELEASES } = require('../miniprogram/utils/catalog-order');
const products = JSON.parse(fs.readFileSync(path.join(root, 'catalog/products.json'), 'utf8'));
const stores = JSON.parse(fs.readFileSync(path.join(root, 'catalog/stores.json'), 'utf8')).stores;
const plain = value => JSON.parse(JSON.stringify(value));

function catalog() {
  const categories = [];
  for (const meta of products.families.filter(f => f.productCount > 0)) {
    let category = categories.find(c => c.key === meta.category);
    if (!category) { category = { key: meta.category, name: meta.category, families: [] }; categories.push(category); }
    category.families.push({ ...meta, familyKey: meta.familyKey, name: meta.displayName, supported: true, catalogOrder: products.families.indexOf(meta), products: products.products.filter(p => p.familyKey === meta.familyKey).map(p => ({ ...p, supported: true })) });
  }
  const cities = [];
  for (const store of stores) {
    let city = cities.find(c => c.city === store.city);
    if (!city) { city = { city: store.city, province: store.province, stores: [] }; cities.push(city); }
    city.stores.push(store);
  }
  return { categories, cities, version: 'picker-fixture' };
}

function picker(value = null, options = {}) {
  const rt = runtime(), updates = [], c = options.catalog || catalog();
  rt.wx.nextTick = fn => fn();
  const instance = rt.instance('components/target-picker/index.js', { catalog: c, value, maxStores: 3, supportedOnly: Boolean(options.supportedOnly) });
  const setData = instance.setData.bind(instance);
  instance.setData = data => { updates.push(plain(data)); setData(data); };
  instance.triggerEvent = (name, detail) => { instance.lastEvent = plain({ name, detail }); };
  instance.onCatalog(c);
  return { instance, c, toasts: rt.messages, updates };
}
const tapStore = (picker, storeNumber) => picker.onStoreTap({ currentTarget: { dataset: { store: storeNumber } } });
const search = (picker, value) => picker.onSearchInput({ detail: { value } });

test('opening a saved nondefault family resolves once and tapping its current category preserves the exact SKU', () => {
  const saved = products.products.find(p => p.model === 'iPhone 17' && p.attributes.capacity === '512GB');
  const { instance: p, c, updates } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577'] });
  const resolve = p.updateFilters.bind(p);
  let resolutions = 0;
  p.updateFilters = options => { resolutions++; resolve(options); };
  p.onCatalog(c);
  assert.equal(resolutions, 1);
  assert.equal(p.data.product.partNumber, saved.partNumber);
  updates.length = 0;
  p.onCategoryTap({ currentTarget: { dataset: { index: p.data.categoryIndex } } });
  assert.equal(updates.length, 0);
  assert.equal(p.data.product.partNumber, saved.partNumber);
  assert.deepEqual(plain(p.getSelection().storeNumbers), ['R577']);
});

test('category entry keeps the supplied SKU and no stores, and expanding categories is not an edit', () => {
  const saved = products.products.find(p => p.model === 'iPhone 17' && p.attributes.capacity === '512GB');
  const { instance: p, c } = picker({ partNumber: saved.partNumber, storeNumbers: [] });
  assert.equal(p.data.categoriesExpanded, false);
  assert.equal(p.data.product.heading, saved.model);
  assert.equal(p.data.product.heading + ' ' + p.data.product.detail, saved.title);
  assert.equal(p.initialPartNumber, saved.partNumber);
  assert.deepEqual(plain(p.getSelection().storeNumbers), []);
  const event = p.lastEvent;
  p.onToggleCategories();
  assert.equal(p.data.categoriesExpanded, true);
  p.onCatalog(c);
  assert.equal(p.data.categoriesExpanded, true);
  p.onCategoryTap({ currentTarget: { dataset: { index: p.data.categoryIndex } } });
  assert.equal(p.data.categoriesExpanded, false);
  assert.equal(p.lastEvent, event);
  p.setInteractionLocked(true);
  p.onToggleCategories();
  assert.equal(p.data.categoriesExpanded, false);
  assert.equal(picker().instance.data.categoriesExpanded, true, 'a blank form exposes its category choices');
});

test('finish previews use the exact selected model and capacity, and old image errors cannot hide a new finish', () => {
  const { productThumbnailUrl } = require('../miniprogram/utils/product-image-fit');
  const saved = products.products.find(p => p.model === 'iPhone 17' && p.attributes.capacity === '512GB');
  const { instance: p } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577'] });
  assert.ok(p.data.finishChoices.length > 1);
  const original = p.data.product.imageDisplayUrl;
  for (const [index, option] of p.data.finishChoices.entries()) {
    const expected = products.products.find(item => item.model === saved.model &&
      item.attributes.capacity === saved.attributes.capacity && item.attributes.color === option.label);
    assert.equal(option.imageDisplayUrl, productThumbnailUrl('', 'card', expected.partNumber));
    assert.match(option.imageDisplayUrl, /^\/images\/products\//);
    p.onColorTap({ currentTarget: { dataset: { index } } });
    assert.equal(p.getSelection().partNumber, expected.partNumber);
    assert.deepEqual(plain(p.getSelection().storeNumbers), ['R577']);
    assert.equal(p.data.product.imageDisplayUrl, option.imageDisplayUrl);
    if (option.imageDisplayUrl !== original) {
      p.onImageError({ currentTarget: { dataset: { src: original } } });
      assert.equal(p.data.imageFailed, false);
    }
  }
  const [first] = p.data.finishChoices;
  p.onFinishImageError({ currentTarget: { dataset: { index: 0, src: first.imageDisplayUrl } } });
  assert.equal(p.data.finishChoices[0].imageDisplayUrl, '');
  assert.equal(p.data.finishChoices[0].label, p.data.colors[0]);
});

test('unknown and ambiguous finish artwork falls back to real color names without fetching remote images', () => {
  const c = catalog();
  const family = c.categories.find(c => c.key === 'iphone').families.find(f => f.familyKey === 'iphone-17');
  const source = family.products[0];
  const imageUrl = require('../miniprogram/config/product-images')[source.partNumber].imageUrl;
  family.products = ['色一', '色二', '色三'].map((color, i) => ({ ...source, partNumber: 'NEW-' + i,
    attributes: { ...source.attributes, color }, imageUrl: i === 2 ? 'https://example.invalid/image.jpg' : imageUrl }));
  const { instance: p } = picker({ partNumber: 'NEW-0', storeNumbers: [] }, { catalog: c });
  assert.equal(p.data.finishChoices.length, 3);
  assert.ok(p.data.finishChoices.every(item => item.label && !item.imageDisplayUrl));
});

test('store selection sends only the changed checkmarks and keeps the active search and city in sync', () => {
  const { instance: p, updates } = picker();
  p.selectCity(p.catalogCities.findIndex(c => c.city === '广州'));
  search(p, '广州');
  for (const on of [true, false]) {
    updates.length = 0;
    tapStore(p, 'R577');
    assert.equal(updates.length, 1);
    assert.equal(p.data.searchKeyword, '广州');
    for (const key of ['cityStores', 'searchResults']) {
      const index = p.data[key].findIndex(row => row.storeNumber === 'R577');
      assert.equal(p.data[key][index].on, on);
      assert.equal(updates[0][`${key}[${index}].on`], on);
      assert.equal(updates[0][key], undefined);
    }
  }
});

function partialStorePicker() {
  const full = catalog();
  const partial = { ...full, cities: full.cities.map(c => ({ ...c, stores: c.stores.filter(s => s.storeNumber !== 'R639') })) };
  const product = products.products.find(p => p.model === 'iPhone 17' && p.attributes.capacity === '512GB');
  const value = { partNumber: product.partNumber, storeNumbers: ['R577', 'R639'] };
  return { ...picker(value, { catalog: partial }), full, partial, value };
}

test('an incomplete store catalog keeps the original scope through refreshes and SKU-only edits', () => {
  const { instance: p, partial, full, value } = partialStorePicker();
  assert.deepEqual(plain(p.data.selectedStores.map(s => s.storeNumber)), ['R577']);
  assert.match(p.data.selectionNote, /门店/);
  assert.deepEqual(p.lastEvent.detail.storeNumbers, value.storeNumbers, 'saving early cannot narrow the target');
  search(p, '广州');
  p.onCapacityTap({ currentTarget: { dataset: { index: p.data.capacities.indexOf('256GB') } } });
  const edited = p.data.product.partNumber;
  assert.notEqual(edited, value.partNumber);
  assert.match(p.data.selectionNote, /门店/);
  p.onCatalog(partial);
  assert.match(p.data.selectionNote, /门店/);
  p.onCatalog(full);
  assert.equal(p.data.product.partNumber, edited);
  assert.equal(p.data.selectionNote, '');
  assert.deepEqual(plain(p.data.selectedStores.map(s => s.storeNumber)), value.storeNumbers);
  assert.deepEqual(p.lastEvent.detail.storeNumbers, value.storeNumbers);
  assert.ok(p.data.searchResults.find(s => s.storeNumber === 'R639').on);
});

test('an incomplete store selection survives rejected taps, and a new external selection supersedes it', () => {
  const { instance: p, full, value } = partialStorePicker();
  p.data.maxStores = 1;
  tapStore(p, 'R320');
  assert.deepEqual(plain(p.getSelection().storeNumbers), value.storeNumbers);
  p.onValue({ partNumber: value.partNumber, storeNumbers: ['R320'] });
  p.onCatalog(full);
  assert.deepEqual(plain(p.getSelection().storeNumbers), ['R320']);
  assert.equal(p.data.selectionNote, '');
});

test('a delayed store catalog cannot override a manual addition, removal or single-store city selection', () => {
  for (const [edit, expected] of [
    [p => tapStore(p, 'R320'), ['R577', 'R320']],
    [p => tapStore(p, 'R577'), []],
    [p => p.onCityChange({ detail: { value: p.catalogCities.findIndex(c => c.city === '合肥') } }), ['R577', 'R765']],
  ]) {
    const { instance: p, full } = partialStorePicker();
    edit(p);
    assert.deepEqual(plain(p.getSelection().storeNumbers), expected);
    assert.equal(p.data.selectionNote, '');
    p.onCatalog(full);
    assert.deepEqual(plain(p.getSelection().storeNumbers), expected);
    assert.deepEqual(plain(p.data.selectedStores.map(s => s.storeNumber)), expected);
  }
});

test('storage uses numeric units across GB and TB rather than SKU or lexical order', () => {
  assert.deepEqual(['1TB', '256GB', '2TB', '512GB'].sort(compareCapacities), ['256GB', '512GB', '1TB', '2TB']);
  assert.deepEqual(['标准配置', '2 TB', '64GB', '1.5TB', '1024 GB', '512gb'].sort(compareCapacities), ['64GB', '512gb', '1024 GB', '1.5TB', '2 TB', '标准配置']);
  assert.equal(capacityBytes('1 TB'), capacityBytes('1024GB'));
  assert.equal(capacityBytes('标准配置'), null);
});

test('current iPhone and Mac families show newer official announcements first', () => {
  const c = catalog();
  const iphone = sortFamilies([...c.categories.find(c => c.key === 'iphone').families].reverse());
  assert.deepEqual(iphone.map(f => f.familyKey), ['iphone-duo', 'iphone-18-pro', 'iphone-17e', 'iphone-air', 'iphone-17', 'iphone-16']);
  const mac = sortFamilies(c.categories.find(c => c.key === 'mac').families);
  assert.deepEqual(mac.map(f => f.familyKey), ['macbook-pro-proled-xdr', 'macbook-pro', 'imac', 'mac-mini', 'mac-studio', 'macbook-neo', 'macbook-air']);
  const ipad = sortFamilies(c.categories.find(c => c.key === 'ipad').families);
  assert.deepEqual(ipad.map(f => f.familyKey), ['ipad-mini', 'ipad-air', 'ipad-pro', 'ipad']);
  for (const key of new Set(products.products.map(p => p.familyKey))) assert.ok(FAMILY_RELEASES[key], `missing maintained announcement evidence: ${key}`);
});

test('explicit catalog dates override bundled compatibility dates and do not mutate input', () => {
  const input = [{ familyKey: 'ipad-pro', name: 'iPad Pro', releaseDate: '2027-01-01' }, { familyKey: 'ipad-air', name: 'iPad Air', releaseDate: '2026-03-02' }];
  const before = plain(input);
  assert.equal(sortFamilies(input)[0].familyKey, 'ipad-pro');
  assert.deepEqual(input, before);
  assert.deepEqual(sortModels(['MacBook Pro 16 英寸', 'MacBook Pro 14 英寸']), ['MacBook Pro 14 英寸', 'MacBook Pro 16 英寸']);
  assert.deepEqual(sortModels(['iPhone 16', 'iPhone 18 Pro Max', 'iPhone 18 Pro', 'iPhone 17']), ['iPhone 18 Pro', 'iPhone 18 Pro Max', 'iPhone 17', 'iPhone 16']);
  assert.deepEqual(sortFamilies([{ familyKey: 'iphone-16', name: 'iPhone 16' }, { familyKey: 'iphone-18-pro', name: 'iPhone 18 Pro' }, { familyKey: 'iphone-19', name: 'iPhone 19' }]).map(f => f.familyKey), ['iphone-19', 'iphone-18-pro', 'iphone-16']);
});

test('picker sorts all current capacities and restores exact SKU after catalog order changes', () => {
  const saved = products.products.find(p => p.model === 'iPhone 18 Pro Max' && p.attributes.capacity === '2TB' && p.attributes.color === '银色');
  const { instance: p, c } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577', 'R359'] });
  assert.equal(p.data.product.partNumber, saved.partNumber);
  assert.deepEqual(plain(p.data.capacities), ['256GB', '512GB', '1TB', '2TB']);
  c.categories.forEach(c => c.families.reverse()); p.onCatalog(c);
  assert.equal(p.data.product.partNumber, saved.partNumber);
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577', 'R359']);
  for (let ci = 0; ci < p.catalogCategories.length; ci++) {
    p.selectCategory(ci);
    for (let fi = 0; fi < p.catalogCategories[ci].families.length; fi++) {
      p.selectFamily(fi);
      for (const model of p.data.models) {
        p.updateFilters({ model });
        const bytes = p.data.capacities.map(capacityBytes).filter(n => n !== null);
        assert.ok(bytes.every((n, i) => !i || bytes[i - 1] <= n), `${model} has unsorted capacities`);
      }
    }
  }
});

test('real iPhone 17 colors keep one order and exact selection across 256GB, 512GB and reordered catalogs', () => {
  const iphone = products.products.filter(p => p.model === 'iPhone 17');
  const rawColors = capacity => iphone.filter(p => p.attributes.capacity === capacity).map(p => p.attributes.color);
  assert.notDeepEqual(rawColors('256GB'), rawColors('512GB'), 'the current catalog reproduces different SKU traversal orders');
  const expectedColors = ['白色', '黑色', '青雾蓝色', '鼠尾草绿色', '薰衣草紫色'];
  for (const color of expectedColors) {
    const saved = iphone.find(p => p.attributes.capacity === '256GB' && p.attributes.color === color);
    const { instance: p, c } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577'] });
    assert.deepEqual(plain(p.data.colors), expectedColors);
    for (const capacity of ['512GB', '256GB']) {
      p.onCapacityTap({ currentTarget: { dataset: { index: p.data.capacities.indexOf(capacity) } } });
      const expected = iphone.find(p => p.attributes.capacity === capacity && p.attributes.color === color);
      assert.deepEqual(plain(p.data.colors), expectedColors);
      assert.equal(p.data.colorIndex, expectedColors.indexOf(color));
      assert.equal(p.getSelection().partNumber, expected.partNumber);
      assert.equal(p.data.product.imageUrl, expected.imageUrl);
      assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577']);
    }
    for (const category of c.categories) for (const family of category.families) family.products.reverse();
    p.onCatalog(c);
    assert.deepEqual(plain(p.data.colors), expectedColors);
    assert.equal(p.getSelection().partNumber, saved.partNumber);
    const restored = picker({ partNumber: saved.partNumber, storeNumbers: ['R577'] }, { catalog: c }).instance;
    assert.deepEqual(plain(restored.data.colors), expectedColors, 'a new picker must not depend on previous SKU traversal order');
    assert.equal(restored.getSelection().partNumber, saved.partNumber);
  }
});

test('stable color ordering excludes nonexistent combinations and immediately resolves a real draft SKU', () => {
  const c = catalog();
  const family = c.categories.find(c => c.key === 'iphone').families.find(f => f.familyKey === 'iphone-17');
  const saved = family.products.find(p => p.attributes.capacity === '256GB' && p.attributes.color === '白色');
  family.products = family.products.filter(p => !(p.attributes.capacity === '512GB' && p.attributes.color === '白色'));
  const { instance: p } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577'] }, { catalog: c });
  p.onCapacityTap({ currentTarget: { dataset: { index: p.data.capacities.indexOf('512GB') } } });
  assert.deepEqual(plain(p.data.colors), ['黑色', '青雾蓝色', '鼠尾草绿色', '薰衣草紫色']);
  const expected = family.products.find(p => p.attributes.capacity === '512GB' && p.attributes.color === '黑色');
  assert.equal(p.getSelection().partNumber, expected.partNumber);
  assert.equal(p.data.product.attributes.capacity, '512GB');
  assert.equal(p.data.product.attributes.color, '黑色');
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577']);
});

test('search matches Chinese city/store/province plus city pinyin and initials without a network call', () => {
  const guangzhou = stores.find(s => s.storeNumber === 'R577');
  for (const term of ['广州', '天环', '广东', 'guangzhou', 'GZ', 'gz 天环', 'parccentral']) assert.equal(storeMatches(guangzhou, term), true, term);
  assert.equal(storeMatches(guangzhou, '北京'), false);
  for (const city of new Set(stores.map(s => s.city))) assert.ok(CITY_ALIASES[city], `missing city pinyin: ${city}`);
  const { instance: p } = picker();
  search(p, 'gz'); assert.equal(p.data.searchResults.length, 2); assert.ok(p.data.searchResults.every(s => s.city === '广州'));
  search(p, '广东'); assert.equal(p.data.searchResults.length, 5);
  search(p, 'sz'); assert.ok(p.data.searchResults.some(s => s.city === '深圳')); assert.ok(p.data.searchResults.some(s => s.city === '苏州'));
});

test('search selection is shared across cities, enforces max stores, and survives clear/reset', () => {
  const { instance: p, toasts } = picker();
  search(p, '广州'); tapStore(p, 'R577');
  search(p, '北京'); tapStore(p, 'R320');
  search(p, '上海'); tapStore(p, 'R359'); tapStore(p, 'R389');
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577', 'R320', 'R359']);
  assert.equal(toasts.length, 1); assert.match(toasts[0].title, /最多选择 3/);
  assert.equal(p.data.searchResults.find(s => s.storeNumber === 'R359').on, true);
  tapStore(p, 'R359'); assert.equal(p.data.searchResults.find(s => s.storeNumber === 'R359').on, false);
  p.onClearSearch(); assert.equal(p.data.searchActive, false);
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577', 'R320']);
  search(p, '不存在的门店'); assert.equal(p.data.searchResults.length, 0); assert.equal(p.data.searchActive, true);
  search(p, '   '); assert.equal(p.data.searchActive, false);
});

test('lookup maps and duplicate full products are kept out of component updates', () => {
  const { instance: p, updates } = picker();
  assert.ok(p.productByPart[products.products[0].partNumber]); assert.ok(p.storeByNumber.R577);
  assert.ok(updates.every(patch => !patch.productByPart && !patch.storeByNumber && !patch.catalog));
  assert.ok(p.data.families.every(f => !f.products));
  assert.ok(p.data.candidates.every(c => !c.imageUrl && !c.attributes));
  assert.ok(Math.max(...updates.map(data => Buffer.byteLength(JSON.stringify(data)))) < 20 * 1024);
});

test('switching models keeps available capacity and color and selects the new exact SKU image', () => {
  const saved = products.products.find(p => p.model === 'iPhone 18 Pro' && p.attributes.capacity === '512GB' && p.attributes.color === '银色');
  const expected = products.products.find(p => p.model === 'iPhone 18 Pro Max' && p.attributes.capacity === '512GB' && p.attributes.color === '银色');
  const { instance: p } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577', 'R359'] });
  p.onModelChange({ detail: { value: p.data.models.indexOf(expected.model) } });
  assert.equal(p.data.product.partNumber, expected.partNumber);
  assert.equal(p.data.product.imageUrl, expected.imageUrl);
  assert.equal(p.data.product.attributes.capacity, '512GB');
  assert.equal(p.data.product.attributes.color, '银色');
  assert.equal(p.data.selectionNote, '');
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577', 'R359']);
});

test('changing models immediately uses a real default capacity while preserving a still-valid color', () => {
  const c = catalog();
  const family = c.categories.find(c => c.key === 'iphone').families.find(f => f.familyKey === 'iphone-18-pro');
  family.products = family.products.filter(p => p.model !== 'iPhone 18 Pro Max' || p.attributes.capacity === '256GB');
  const saved = family.products.find(p => p.model === 'iPhone 18 Pro' && p.attributes.capacity === '512GB' && p.attributes.color === '银色');
  const { instance: p } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577'] }, { catalog: c });
  p.onModelChange({ detail: { value: p.data.models.indexOf('iPhone 18 Pro Max') } });
  assert.equal(p.data.capacities[p.data.capacityIndex], '256GB');
  assert.equal(p.data.colors[p.data.colorIndex], '银色', 'preserve the still-available color');
  const expected = family.products.find(product => product.model === 'iPhone 18 Pro Max' && product.attributes.capacity === '256GB' && product.attributes.color === '银色');
  assert.equal(p.lastEvent.detail.partNumber, expected.partNumber, 'an explicit model change resolves the current draft without another confirmation');
  assert.equal(p.data.product.attributes.capacity, '256GB');
  assert.equal(p.data.product.attributes.color, '银色');
  p.onColorTap({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(p.data.product.attributes.capacity, '256GB');
  assert.equal(p.data.product.model, 'iPhone 18 Pro Max');
  assert.ok(family.products.some(product => product.partNumber === p.getSelection().partNumber));
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577']);
  assert.equal(p.data.selectionNote, '');
});

test('supported-only selection removes unavailable SKUs and empty groups without mutating the shared catalog', () => {
  const c = catalog();
  const firstFamily = c.categories[0].families[0];
  const removedPart = firstFamily.products[0].partNumber;
  firstFamily.products[0].supported = false;
  const removedFamily = c.categories[0].families[1];
  removedFamily.products.forEach(p => { p.supported = false; });
  const removedCategory = c.categories[c.categories.length - 1];
  removedCategory.families.forEach(f => f.products.forEach(p => { p.supported = false; }));
  const before = plain(c);
  const { instance: p } = picker(null, { catalog: c, supportedOnly: true });
  assert.equal(p.productByPart[removedPart], undefined);
  assert.ok(!p.catalogCategories.find(category => category.key === removedCategory.key));
  assert.ok(!p.catalogCategories.flatMap(category => category.families).some(f => f.familyKey === removedFamily.familyKey));
  assert.ok(Object.values(p.productByPart).every(product => product.supported));
  assert.deepEqual(c, before, 'the query picker must retain the original full catalog');
  const ordinary = picker(null, { catalog: c }).instance;
  assert.ok(ordinary.productByPart[removedPart]);
});

test('an unavailable saved follow stays unselected across refreshes until the user chooses another configuration', () => {
  const c = catalog(), firstFamily = c.categories[0].families[0];
  const saved = firstFamily.products[0];
  saved.supported = false;
  const { instance: p } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577', 'REMOVED'] }, { catalog: c, supportedOnly: true });
  assert.equal(p.data.product, null);
  assert.equal(p.lastEvent.detail.partNumber, null);
  assert.match(p.data.selectionNote, /暂未开放关注/);
  assert.match(p.data.selectionNote, /门店/);
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577']);
  p.onCatalog(c);
  assert.equal(p.lastEvent.detail.partNumber, null, 'a refresh must not silently substitute the first supported SKU');
  p.onModelChange({ detail: { value: 0 } });
  assert.ok(p.data.product && p.data.product.supported);
  assert.notEqual(p.lastEvent.detail.partNumber, saved.partNumber);
  assert.equal(p.data.selectionNote, '');
});

test('supported-only mode handles an entirely unavailable catalog and a live availability change', () => {
  const c = catalog();
  const { instance: p } = picker(null, { catalog: c });
  tapStore(p, 'R577');
  c.categories.forEach(category => category.families.forEach(f => f.products.forEach(product => { product.supported = false; })));
  p.data.supportedOnly = true;
  p.onSupportedOnlyChange();
  assert.equal(p.data.product, null);
  assert.equal(p.lastEvent.detail.partNumber, null);
  assert.equal(p.data.categories.length, 0);
  assert.equal(p.data.families.length, 0);
  assert.equal(p.data.models.length, 0);
  assert.equal(p.data.capacities.length, 0);
  assert.match(p.data.selectionNote, /暂无可关注/);
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577']);
  p.onCatalog(c);
  assert.equal(p.lastEvent.detail.partNumber, null);
});

test('a locally chosen SKU becoming unavailable does not silently switch on the next catalog refresh', () => {
  const c = catalog();
  const { instance: p } = picker(null, { catalog: c, supportedOnly: true });
  tapStore(p, 'R577');
  const selected = p.data.product.partNumber;
  for (const category of c.categories) for (const f of category.families) for (const product of f.products) {
    if (product.partNumber === selected) product.supported = false;
  }
  p.onCatalog(c);
  assert.equal(p.lastEvent.detail.partNumber, null);
  tapStore(p, 'R359');
  p.onCatalog(c);
  assert.equal(p.lastEvent.detail.partNumber, null);
  assert.match(p.data.selectionNote, /暂未开放关注/);
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577', 'R359']);
});

test('changing models preserves available capacity and immediately uses a real default color', () => {
  const c = catalog();
  const family = c.categories.find(c => c.key === 'iphone').families.find(f => f.familyKey === 'iphone-18-pro');
  family.products = family.products.filter(p => p.model !== 'iPhone 18 Pro Max' || p.attributes.color !== '银色');
  const saved = family.products.find(p => p.model === 'iPhone 18 Pro' && p.attributes.capacity === '512GB' && p.attributes.color === '银色');
  const { instance: p } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577'] }, { catalog: c });
  p.onModelChange({ detail: { value: p.data.models.indexOf('iPhone 18 Pro Max') } });
  assert.equal(p.data.capacities[p.data.capacityIndex], '512GB');
  assert.equal(p.data.product.attributes.capacity, '512GB');
  assert.notEqual(p.data.product.attributes.color, '银色');
  assert.ok(family.products.some(product => product.partNumber === p.getSelection().partNumber));
  p.onColorTap({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(p.data.product.attributes.capacity, '512GB');
  assert.notEqual(p.data.product.attributes.color, '银色');
});

test('catalog refresh retains a valid draft but never substitutes for a SKU removed by the refresh', () => {
  const c = catalog();
  const family = c.categories.find(c => c.key === 'iphone').families.find(f => f.familyKey === 'iphone-18-pro');
  family.products = family.products.filter(p => p.model !== 'iPhone 18 Pro Max' || p.attributes.capacity === '256GB');
  const saved = family.products.find(p => p.model === 'iPhone 18 Pro' && p.attributes.capacity === '512GB');
  const { instance: p } = picker({ partNumber: saved.partNumber, storeNumbers: ['R577', 'R359'] }, { catalog: c });
  p.onModelChange({ detail: { value: p.data.models.indexOf('iPhone 18 Pro Max') } });
  const selected = p.getSelection().partNumber;
  assert.ok(selected); assert.notEqual(selected, saved.partNumber);
  p.onCatalog(c);
  assert.equal(p.lastEvent.detail.partNumber, selected);
  assert.equal(p.data.models[p.data.modelIndex], 'iPhone 18 Pro Max');
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577', 'R359']);
  family.products = family.products.filter(product => product.partNumber !== selected);
  p.onCatalog(c);
  assert.equal(p.getSelection().partNumber, null);
  assert.match(p.data.selectionNote, /已从目录移除/);
  p.onCatalog(c);
  assert.equal(p.getSelection().partNumber, null, 'another refresh cannot silently choose a replacement');
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R577', 'R359']);
});

test('switching to a single-store city auto-selects its store unless maxStores is full and allows toggle-off', () => {
  const { instance: p, toasts } = picker(null);
  const fuzhouIndex = p.catalogCities.findIndex(city => city.city === '福州');
  assert.ok(fuzhouIndex >= 0);
  p.onCityChange({ detail: { value: fuzhouIndex } });
  assert.deepEqual(p.lastEvent.detail.storeNumbers, ['R646']);
  tapStore(p, 'R646');
  assert.deepEqual(p.lastEvent.detail.storeNumbers, []);

  tapStore(p, 'R577');
  tapStore(p, 'R359');
  tapStore(p, 'R389');
  assert.equal(p.data.selectedStores.length, 3);
  const xiamenIndex = p.catalogCities.findIndex(city => city.city === '厦门');
  p.onCityChange({ detail: { value: xiamenIndex } });
  assert.equal(p.lastEvent.detail.storeNumbers.length, 3);
  assert.equal(toasts.length, 0);
});

/**
 * Tiny session store: bootstrap (identity/quota/membership) and the catalog.
 * Catalog is cached in local storage and refreshed by version.
 */
const { call, resetPendingReads } = require('./api');
const { sortFamilies } = require('./catalog-order');
const { presentStore } = require('./store-label');
const { isRetiredMainlandProduct } = require('./retired-products');
const { readSession, writeSession } = require('./session');

let productImagesCache = null;
let catalogSeedCache = null;
function getProductImages() {
  if (!productImagesCache) productImagesCache = require('../config/product-images');
  return productImagesCache;
}
function getCatalogSeed() {
  if (!catalogSeedCache) catalogSeedCache = require('../config/catalog-seed');
  return catalogSeedCache;
}

const CATALOG_KEY = 'gxs_catalog_v1';
const CATEGORY_ORDER = ['iphone', 'ipad', 'mac', 'watch', 'airpods', 'vision', 'homepod'];
const CATEGORY_NAME = { iphone: 'iPhone', ipad: 'iPad', mac: 'Mac', watch: 'Watch', airpods: 'AirPods', vision: 'Vision Pro', homepod: 'HomePod' };
const PRODUCT_UI_FIELDS = ['partNumber', 'category', 'familyKey', 'familyName', 'model', 'title', 'attributes', 'priceCny', 'comingSoon', 'supported', 'querySupported', 'monitorSupported', 'targetType', 'verificationStatus', 'imageUrl', 'imageAlt'];
const PRODUCT_UI_FIELD_SET = new Set(PRODUCT_UI_FIELDS);

function compactCatalogRaw(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  return {
    version: raw.version,
    families: raw.families || [],
    excludedFamilies: raw.excludedFamilies || [],
    stores: raw.stores || [],
    products: (raw.products || []).map(source => {
      const product = {};
      for (const key of PRODUCT_UI_FIELDS) {
        if (source && source[key] !== undefined) product[key] = source[key];
      }
      return product;
    }),
  };
}

let bootstrapPromise = null;
let bootstrapGeneration = 0;
let verifiedBootstrapGeneration = -1;
let bootstrapFetchedAt = 0;
let serverClock = null;
let latestQuota = null;
let quotaOwner = null;
// A query returns only balance + revision, not signin/task metadata. Track it
// separately so a later-arriving full quota can still fill that metadata in.
let latestBalance = null;
let catalogPromise = null;
let catalogGeneration = 0;
let catalogCheckedAt = 0;
let catalogRetryAt = 0;
let catalogRaw = null;
let catalogStorageRead = false;
let catalogStoragePromise = null;
const catalogListeners = new Set();
const quotaListeners = new Set();
const subscriptionListeners = new Set();
const pendingFollowCountWrites = new Set();
const BOOTSTRAP_TTL_MS = 30000;
const CATALOG_TTL_MS = 5 * 60000;
let followSnapshot = null;
let followPromise = null;
let followFetchedAt = 0;
let followGeneration = 0;

function invalidateFollows() { if (typeof resetPendingReads === 'function') resetPendingReads(); followGeneration += 1; followSnapshot = null; followPromise = null; }
async function trackFollowCountWrite(owner, request) {
  const write = { owner, request };
  pendingFollowCountWrites.add(write);
  let mayHaveChanged = true;
  try { return await request; }
  catch (error) {
    mayHaveChanged = !error?.code || require('./operation').uncertain(error);
    throw error;
  } finally {
    pendingFollowCountWrites.delete(write);
    if (mayHaveChanged && quotaOwner === owner) {
      invalidateBootstrap(owner);
      invalidateFollows();
    }
  }
}
function resetSession() {
  serverClock = null;
  if (typeof resetPendingReads === 'function') resetPendingReads();
  invalidateBootstrap(); invalidateFollows();
  try { require('./conversion-events').configure(null); }
  catch (error) { console.error('[gxs] conversion configuration', error); }
  latestQuota = null; latestBalance = null; quotaOwner = null;
  bootstrapFetchedAt = 0; catalogCheckedAt = 0; catalogRetryAt = 0; catalogPromise = null; catalogGeneration += 1;
  const app = getApp();
  if (app && app.globalData && app.globalData.cloud && typeof app.globalData.cloud.clearSession === 'function') {
    app.globalData.cloud.clearSession();
  }
  app.globalData.catalog = null; app.globalData.lastQuery = null; app.globalData.pendingFollow = null;
  app.globalData.pendingMemberFollow = null;
}
async function getFollows({ force = false } = {}) {
  if (!force && followSnapshot && Date.now() - followFetchedAt < 15000) return followSnapshot;
  if (followPromise) return followPromise;
  const generation = followGeneration;
  const pending = call('follow.list').then(value => {
    if (generation !== followGeneration) return getFollows();
    followSnapshot = value; followFetchedAt = Date.now(); return value;
  }, error => {
    if (generation !== followGeneration) return getFollows();
    throw error;
  });
  followPromise = pending;
  try { return await pending; } finally { if (followPromise === pending) followPromise = null; }
}

async function refreshBootstrap() {
  if (bootstrapPromise) return bootstrapPromise;
  const app = getApp();
  const generation = bootstrapGeneration;
  const recoverCurrentAccount = owner => {
    if (bootstrapPromise) return bootstrapPromise;
    const cached = app.globalData.bootstrap;
    // A confirmed write can retire the read while leaving the previous
    // account in cache. Only a newer server read or matching response identity
    // can confirm that cache for callers awaiting account verification.
    const sameOwner = owner && cached && cached.identity && owner === cached.identity.userKey;
    return getBootstrap({ force: verifiedBootstrapGeneration <= generation && !sameOwner });
  };
  const startedAt = Date.now();
  const pending = call('user.bootstrap').then(data => {
    const owner = data.identity && data.identity.userKey;
    if (generation !== bootstrapGeneration) return recoverCurrentAccount(owner);
    if (owner && quotaOwner && owner !== quotaOwner) {
      latestQuota = null;
      latestBalance = null;
      app.globalData.pendingMemberFollow = null;
      app.globalData.pendingFollow = null;
      invalidateFollows();
    }
    if (owner) quotaOwner = owner;
    if (data.quota) {
      if (!isOlderQuota(data.quota)) rememberQuota(data.quota);
      data = { ...data, quota: currentQuota() };
    }
    app.globalData.bootstrap = data; bootstrapFetchedAt = Date.now();
    serverClock = { owner, at: Date.parse(data.serverTime), received: bootstrapFetchedAt, roundTripMs: Math.max(0, bootstrapFetchedAt - startedAt) };
    verifiedBootstrapGeneration = generation;
    try { require('./conversion-events').configure(data); }
    catch (error) { console.error('[gxs] conversion configuration', error); }
    return data;
  }, error => {
    if (generation !== bootstrapGeneration) return recoverCurrentAccount();
    throw error;
  });
  bootstrapPromise = pending;
  try { return await pending; }
  finally { if (bootstrapPromise === pending) bootstrapPromise = null; }
}

function bootstrapNow(boot, localNow = Date.now()) {
  return serverClock && boot?.identity?.userKey === serverClock.owner && Number.isFinite(serverClock.at)
    ? serverClock.at + (localNow - serverClock.received) : localNow;
}

function syncServerClock(boot, localNow = Date.now()) {
  const owner = boot?.identity?.userKey;
  const at = Date.parse(boot?.serverTime);
  if (!owner || !Number.isFinite(at)) return false;
  if (!serverClock || serverClock.owner !== owner || !Number.isFinite(serverClock.at)) {
    serverClock = { owner, at, received: localNow, roundTripMs: 0 };
    return true;
  }
  return false;
}

// A slow bootstrap RTT can lag behind subsequent fast writes/reads for the same
// account; tighten the lower bound only within the measured bootstrap RTT envelope.
function observeServerTime(owner, iso, localNow = Date.now(), startedAt = localNow) {
  if (!owner || !serverClock || serverClock.owner !== owner || !Number.isFinite(serverClock.at)) return false;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return false;
  const current = serverClock.at + (localNow - serverClock.received);
  const upperBound = current + (serverClock.roundTripMs || 0);
  if (at <= current || at > upperBound) return false;
  const rtt = Math.max(0, localNow - startedAt);
  serverClock = {
    owner,
    at,
    received: localNow,
    roundTripMs: Math.min(rtt, Math.max(0, upperBound - at)),
  };
  return true;
}

// Server time was sampled during bootstrap. Only a displayed observation may
// lead that estimate by the measured round trip plus a small clock difference.
function observationLeadMs(boot) {
  const roundTrip = serverClock && serverClock.owner === boot?.identity?.userKey && Number.isFinite(serverClock.at)
    ? serverClock.roundTripMs : 0;
  return Math.min(30000, roundTrip + 2000);
}

function currentQuotaOwner() {
  const cached = getApp().globalData.bootstrap;
  return cached ? cached.identity?.userKey || null : quotaOwner;
}

function quotaAccountMatches(owner) {
  const current = currentQuotaOwner() || quotaOwner;
  return !owner || !current || owner === current;
}

function invalidateBootstrap(owner) {
  if (owner && !quotaAccountMatches(owner)) return false;
  bootstrapGeneration += 1;
  if (typeof resetPendingReads === 'function') resetPendingReads();
  bootstrapPromise = null;
  getApp().globalData.bootstrap = null;
}

/** Keep the verified identity when publishing settings confirmed for that account. */
function publishSettings(settings, expectedUserKey) {
  const app = getApp(), cached = app.globalData.bootstrap;
  if (!settings || typeof settings !== 'object' || !expectedUserKey || !cached
    || !cached.identity || cached.identity.userKey !== expectedUserKey) return false;
  // Retire reads started before the write, as with confirmed quota/grant updates.
  bootstrapGeneration += 1;
  if (typeof resetPendingReads === 'function') resetPendingReads();
  bootstrapPromise = null;
  app.globalData.bootstrap = { ...cached, settings };
  return true;
}

function isOlderQuota(quota) {
  if (!latestQuota) return false;
  const revision = Number.isInteger(quota.revision) ? quota.revision : 0;
  const latestRevision = Number.isInteger(latestQuota.revision) ? latestQuota.revision : 0;
  return revision < latestRevision || (revision === latestRevision && quota.dayKey && latestQuota.dayKey && quota.dayKey < latestQuota.dayKey);
}

const validBalance = value => Number.isSafeInteger(value) && value >= 0;
const validRevision = value => Number.isSafeInteger(value) && value >= 0;

function rememberBalance(balance, revision) {
  if (!validBalance(balance) || !validRevision(revision) || latestBalance && revision < latestBalance.revision) return false;
  latestBalance = { balance, revision };
  return true;
}

function rememberQuota(quota) {
  latestQuota = { ...quota };
  rememberBalance(quota.balance, validRevision(quota.revision) ? quota.revision : 0);
}

/** Latest full quota metadata with the newest confirmed balance projected onto it. */
function currentQuota(owner) {
  if (owner && !quotaAccountMatches(owner)) return null;
  return latestQuota ? { ...latestQuota, ...(latestBalance ? { balance: latestBalance.balance } : {}) } : null;
}

function broadcastQuota(quota) {
  if (!quota) return;
  const app = getApp();
  if (app.globalData.bootstrap) app.globalData.bootstrap = { ...app.globalData.bootstrap, quota };
  for (const listener of quotaListeners) { try { listener(quota); } catch (e) { console.error('[gxs] quota listener', e); } }
}

function publishQuota(quota, owner) {
  if (!quotaAccountMatches(owner) || isOlderQuota(quota)) return false;
  if (owner) quotaOwner = owner;
  rememberQuota(quota);
  // Cancel older account reads so returning to Mine cannot repaint a pre-reward
  // balance. Broadcast even when no complete bootstrap is currently cached.
  bootstrapGeneration += 1;
  if (typeof resetPendingReads === 'function') resetPendingReads();
  bootstrapPromise = null;
  broadcastQuota(currentQuota());
  return true;
}

/** Publish a query's atomic balance snapshot without inventing full quota metadata. */
function publishQueryBalance(response, owner) {
  if (owner && !quotaAccountMatches(owner)) return { balance: null, accepted: false, needsRefresh: false };
  if (owner) quotaOwner = owner;
  const versioned = response && validBalance(response.balance) && validRevision(response.quotaRevision);
  if (!versioned) {
    // Old deployed functions cannot establish ordering. Preserve observed quota
    // and ask the caller for one safe account refresh; query results stay usable.
    invalidateBootstrap();
    return { balance: latestBalance ? latestBalance.balance : null, accepted: false, needsRefresh: true };
  }
  const accepted = rememberBalance(response.balance, response.quotaRevision);
  if (accepted) {
    bootstrapGeneration += 1;
    if (typeof resetPendingReads === 'function') resetPendingReads();
    bootstrapPromise = null;
    broadcastQuota(currentQuota());
  }
  return { balance: latestBalance.balance, accepted, needsRefresh: false };
}

/** Apply confirmed reminder credits to the cached account and open pages without a refetch. */
function publishSubscriptions(subscriptions) {
  if (!subscriptions || typeof subscriptions !== 'object') return;
  // An account read begun before this confirmed grant may still be in flight.
  // Retire it so its callers receive the updated cache or a new server read.
  bootstrapGeneration += 1;
  if (typeof resetPendingReads === 'function') resetPendingReads();
  bootstrapPromise = null;
  const app = getApp();
  if (app.globalData.bootstrap) app.globalData.bootstrap = { ...app.globalData.bootstrap, subscriptions };
  for (const listener of subscriptionListeners) { try { listener(subscriptions); } catch (e) { console.error('[gxs] subscription listener', e); } }
}

function subscribeSubscriptions(listener) {
  subscriptionListeners.add(listener);
  return () => subscriptionListeners.delete(listener);
}

function getQuotaGeneration() { return bootstrapGeneration; }

function subscribeQuota(listener) {
  quotaListeners.add(listener);
  return () => quotaListeners.delete(listener);
}

function peekFreshBootstrap() {
  if (pendingFollowCountWrites.size) return null;
  const app = getApp();
  const cached = app && app.globalData && app.globalData.bootstrap;
  if (!cached || !cached.identity || !cached.identity.userKey) return null;
  const localNow = Date.now(), now = bootstrapNow(cached, localNow);
  const beijingDay = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  const member = cached.membership;
  const tierExpiry = member?.planId === 'member_365d' ? member.annualExpiresAt : member?.planId === 'member_30d' ? member.enhancedExpiresAt : null;
  const expired = member?.active && [member.expiresAt, tierExpiry].some(value => Date.parse(value) <= now);
  const changedDay = cached.quota && cached.quota.dayKey && cached.quota.dayKey !== beijingDay;
  return localNow - bootstrapFetchedAt < BOOTSTRAP_TTL_MS && !expired && !changedDay ? cached : null;
}

async function getBootstrap({ force = false, afterFollowWrites = false } = {}) {
  // Mine can open before a save returns. Its count must come from a read after the write settles.
  if (afterFollowWrites && pendingFollowCountWrites.size) {
    const pending = [...pendingFollowCountWrites].filter(write => write.owner === quotaOwner);
    await Promise.all(pending.map(write => write.request.catch(() => {})));
  }
  const app = getApp();
  const cached = app.globalData.bootstrap;
  const localNow = Date.now(), now = bootstrapNow(cached, localNow);
  const beijingDay = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  const member = cached?.membership;
  const tierExpiry = member?.planId === 'member_365d' ? member.annualExpiresAt : member?.planId === 'member_30d' ? member.enhancedExpiresAt : null;
  const expired = member?.active && [member.expiresAt, tierExpiry].some(value => Date.parse(value) <= now);
  const changedDay = cached && cached.quota && cached.quota.dayKey && cached.quota.dayKey !== beijingDay;
  if (!force && cached && localNow - bootstrapFetchedAt < BOOTSTRAP_TTL_MS && !expired && !changedDay) return cached;
  if (!force && bootstrapPromise) return bootstrapPromise;
  return refreshBootstrap();
}

function indexCatalog(raw) {
  const stores = (raw.stores || []).map(presentStore);
  // Static ES2019 helpers are not guaranteed by syntax transpilation. Build
  // these maps directly so an older JS engine can still show the offline seed.
  const familyNames = Object.create(null), familyMetadata = Object.create(null);
  (raw.families || []).forEach((family, catalogOrder) => {
    familyNames[family.familyKey] = family.displayName || family.name || family.familyKey;
    familyMetadata[family.familyKey] = { ...family, catalogOrder };
  });
  const products = (raw.products || []).filter(product => !isRetiredMainlandProduct(product.partNumber)).map(source => {
    // Only send fields used by the UI through setData. Indexed lookup maps
    // repeat each product, so provenance/unused upstream metadata can exceed
    // WeChat's one-update payload limit when images are added.
    const product = {};
    for (const key of ['partNumber', 'category', 'familyKey', 'familyName', 'model', 'title', 'attributes', 'priceCny', 'comingSoon', 'supported', 'querySupported', 'monitorSupported', 'targetType', 'verificationStatus', 'imageUrl', 'imageAlt']) {
      if (source[key] !== undefined) product[key] = source[key];
    }
    const fallback = !product.imageUrl && getProductImages()[product.partNumber];
    return fallback ? { ...product, ...fallback } : product;
  });
  const cities = [];
  const cityMap = new Map();
  for (const store of stores) {
    const key = store.city || '未知';
    if (!cityMap.has(key)) {
      cityMap.set(key, { city: key, province: store.province || '', stores: [] });
      cities.push(cityMap.get(key));
    }
    cityMap.get(key).stores.push(store);
  }
  const storeByNumber = {};
  for (const store of stores) storeByNumber[store.storeNumber] = store;

  const categories = [];
  const categoryMap = new Map();
  for (const product of products) {
    if (!categoryMap.has(product.category)) {
      categoryMap.set(product.category, { key: product.category, name: CATEGORY_NAME[product.category] || product.category, families: [], familyMap: new Map() });
      categories.push(categoryMap.get(product.category));
    }
    const category = categoryMap.get(product.category);
    if (!category.familyMap.has(product.familyKey)) {
      const family = { ...(familyMetadata[product.familyKey] || {}), familyKey: product.familyKey, name: product.familyName || familyNames[product.familyKey] || product.familyKey, products: [], supported: false };
      category.familyMap.set(product.familyKey, family);
      category.families.push(family);
    }
    const family = category.familyMap.get(product.familyKey);
    family.products.push(product);
    if (product.supported) family.supported = true;
  }
  categories.sort((a, b) => CATEGORY_ORDER.indexOf(a.key) - CATEGORY_ORDER.indexOf(b.key));
  for (const category of categories) { category.families = sortFamilies(category.families); delete category.familyMap; }
  const productByPart = {};
  for (const product of products) productByPart[product.partNumber] = product;
  return { version: raw.version, families: raw.families || [], excludedFamilies: raw.excludedFamilies || [], stores, cities, storeByNumber, categories, products, productByPart };
}

function catalogTimestamp(version) {
  if (typeof version !== 'string') return NaN;
  const head = version.split('|')[0];
  return /^\d{4}-\d{2}-\d{2}T/.test(head) ? Date.parse(head) : NaN;
}

function isOlderThanCatalog(raw, version) {
  const rawTime = catalogTimestamp(raw && raw.version);
  const baseline = catalogTimestamp(version);
  return Number.isFinite(rawTime) && Number.isFinite(baseline) && rawTime < baseline;
}

function validCatalog(raw) {
  return Boolean(raw && Array.isArray(raw.products) && Array.isArray(raw.stores) && !isOlderThanCatalog(raw, getCatalogSeed().version));
}

// The indexed catalog lives only in JavaScript memory. Pages bind its version
// and target-picker reads it here, so products never cross the render bridge.
function currentCatalog() {
  const app = getApp();
  if (!app.globalData.catalog) app.globalData.catalog = indexCatalog(cachedCatalog() || getCatalogSeed());
  return app.globalData.catalog;
}

function subscribeCatalog(listener) {
  catalogListeners.add(listener);
  return () => catalogListeners.delete(listener);
}

function normalizeCatalogStorage(value) {
  if (!validCatalog(value)) return null;
  const hasExtraFields = value.products.some(p => p && Object.keys(p).some(k => !PRODUCT_UI_FIELD_SET.has(k)));
  if (!hasExtraFields) return value;
  const compact = compactCatalogRaw(value);
  writeSession(CATALOG_KEY, compact);
  return compact;
}

function cachedCatalog() {
  if (!catalogStorageRead && typeof wx.getStorage !== 'function') {
    catalogStorageRead = true;
    try { catalogRaw = normalizeCatalogStorage(wx.getStorageSync(CATALOG_KEY)); }
    catch (e) { catalogRaw = null; }
  }
  return catalogRaw;
}

function loadCatalogCache() {
  if (catalogStorageRead) return Promise.resolve(catalogRaw);
  if (catalogStoragePromise) return catalogStoragePromise;
  catalogStoragePromise = readSession(CATALOG_KEY).then(value => {
    catalogStorageRead = true;
    catalogRaw = normalizeCatalogStorage(value);
    return catalogRaw;
  });
  return catalogStoragePromise;
}

async function refreshCatalog({ force = false } = {}) {
  if (catalogPromise) return catalogPromise;
  const generation = catalogGeneration;
  const app = getApp();
  const request = () => {
    // Read the persisted snapshot before choosing ifVersion. A seed created by
    // a picker during startup must not cause an avoidable full catalog reply.
    const cached = cachedCatalog();
    const raw = cached || getCatalogSeed();
    const current = app.globalData.catalog;
    const isSeedCurrent = Boolean(current && catalogSeedCache && current.version === catalogSeedCache.version);
    const version = current && !isSeedCurrent ? current.version : raw.version;
    return call('catalog.get', version ? { ifVersion: version } : {}).then(response => {
      // An earlier request may finish after this session has been invalidated.
      // Its result must not publish, persist or reset the new session's timers.
      if (generation !== catalogGeneration) return app.globalData.catalog || indexCatalog(cachedCatalog() || getCatalogSeed());
      const staleServer = Boolean(response && !response.unchanged && Array.isArray(response.products) && Array.isArray(response.stores)
        && (isOlderThanCatalog(response, version) || isOlderThanCatalog(response, getCatalogSeed().version)));
      if (!response || (!response.unchanged && !staleServer && !validCatalog(response))) throw new Error('商品目录暂时不可用，请稍后刷新');
      catalogCheckedAt = Date.now();
      catalogRetryAt = 0;
      if (response.unchanged || staleServer) {
        if (!app.globalData.catalog || app.globalData.catalog.version !== version) {
          const indexed = indexCatalog(raw);
          app.globalData.catalog = indexed;
          if (!current || current.version !== indexed.version) {
            for (const listener of catalogListeners) { try { listener(indexed); } catch (e) { console.error('[gxs] catalog listener', e); } }
          }
        }
        return app.globalData.catalog;
      }
      const indexed = indexCatalog(response);
      app.globalData.catalog = indexed;
      const compact = compactCatalogRaw(response);
      catalogRaw = compact;
      writeSession(CATALOG_KEY, compact);
      if (!current || current.version !== indexed.version) {
        for (const listener of catalogListeners) { try { listener(indexed); } catch (e) { console.error('[gxs] catalog listener', e); } }
      }
      return indexed;
    });
  };
  const pending = typeof wx.getStorage === 'function' ? loadCatalogCache().then(request) : request();
  catalogPromise = pending;
  try { return await pending; }
  catch (error) { if (generation === catalogGeneration) catalogRetryAt = Date.now() + 30000; throw error; }
  finally { if (catalogPromise === pending) catalogPromise = null; }
}

async function getCatalog({ force = false } = {}) {
  const app = getApp();
  if (typeof wx.getStorage === 'function' && !catalogStorageRead) {
    const generation = catalogGeneration;
    const cached = await loadCatalogCache();
    const isSeedCurrent = Boolean(app.globalData.catalog && catalogSeedCache && app.globalData.catalog.version === catalogSeedCache.version);
    if (generation === catalogGeneration && cached && (!app.globalData.catalog || isSeedCurrent && app.globalData.catalog.version !== cached.version)) {
      const previous = app.globalData.catalog;
      app.globalData.catalog = indexCatalog(cached);
      if (previous && previous.version !== cached.version) {
        for (const listener of catalogListeners) { try { listener(app.globalData.catalog); } catch (e) { console.error('[gxs] catalog listener', e); } }
      }
    }
  }
  const catalog = currentCatalog();
  if (force) return refreshCatalog({ force: true });
  const expected = app.globalData.bootstrap && app.globalData.bootstrap.catalogVersion;
  const expectedStale = Boolean(expected && isOlderThanCatalog({ version: expected }, catalog.version));
  const now = Date.now();
  if (now >= catalogRetryAt && (catalogRetryAt > 0 || (expected && !expectedStale && expected !== catalog.version) || now - catalogCheckedAt >= CATALOG_TTL_MS)) {
    // Browse immediately; the server still validates supported SKU and limits.
    refreshCatalog().catch(() => {});
  }
  return catalog;
}

module.exports = { bootstrapNow, observationLeadMs, syncServerClock, observeServerTime, peekFreshBootstrap, compactCatalogRaw, getBootstrap, refreshBootstrap, invalidateBootstrap, currentQuotaOwner, quotaAccountMatches, publishSettings, publishQuota, publishQueryBalance, currentQuota, subscribeQuota, publishSubscriptions, subscribeSubscriptions, getQuotaGeneration, getCatalog, refreshCatalog, currentCatalog, subscribeCatalog, getFollows, invalidateFollows, trackFollowCountWrite, resetSession, CATEGORY_NAME };

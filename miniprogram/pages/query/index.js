const languageUI = require('../../utils/language');
const navigation = require('../../utils/navigation');
const { canQuery, canMonitor } = require('../../utils/product-capabilities');
const { call, newId, showError, toast } = require('../../utils/api');
const { bootstrapNow, syncServerClock, observeServerTime, peekFreshBootstrap, getBootstrap, getCatalog, invalidateBootstrap, currentQuotaOwner, quotaAccountMatches, subscribeCatalog, getFollows, publishQuota, currentQuota, subscribeQuota, publishQueryBalance } = require('../../utils/store');
const fmt = require('../../utils/format');
const { storeLabel, storeLabelWithCity } = require('../../utils/store-label');
const { localKey } = require('../../utils/local-key');
const { readSession, writeSession, QUERY_SELECTION_KEY: SELECTION_KEY, QUERY_RESULT_KEY: RESULT_KEY } = require('../../utils/session');
const operation = require('../../utils/operation');
const { startProgress, stopProgress } = require('../../utils/request-progress');
const { syncTabBar, switchToTab, releaseTabBar } = require('../../utils/tab-bar');
const { shareAppMessage, shareTimeline, readSharedSelection } = require('../../utils/share');
const { hasActiveStockTarget, monitorPollDelay } = require('../../utils/poll');
const { resolveQueryNotice, noticeUnreadCount, nextNoticeChangeAt } = require('../../utils/query-notice');
const { confirmTap } = require('../../utils/haptic');
const { productImageFit, withImageFit, productThumbnailUrl } = require('../../utils/product-image-fit');
const { availableStoreChoices, canOfferLiveChoices } = require('../../utils/observation-insights');
const { resultNextAction, targetEvidence, targetSignature } = require('../../utils/result-next-action');

let _reminderCredits, _alternatives, _checkoutContext, _conversion;
const reminderCredits = () => _reminderCredits || (_reminderCredits = require('../../utils/reminder-credits'));
const alternativesMod = () => _alternatives || (_alternatives = require('../../utils/query-alternatives'));
const checkoutContextMod = () => _checkoutContext || (_checkoutContext = require('../../utils/checkout-context'));
const conversionMod = () => _conversion || (_conversion = require('../../utils/conversion-events'));

function targetKey(target) {
  const numbers = Array.isArray(target && target.storeNumbers) ? target.storeNumbers : [];
  return `${target && target.partNumber || ''}|${Array.from(new Set(numbers)).sort().join(',')}`;
}

// Only the verified Air contact sheet has accessory views in its right third.
// A future hero or rotated source must remain fully visible.
const airSheet = /^https:\/\/store\.storeimages\.cdn-apple\.com\/1\/as-images\.apple\.com\/is\/macbook-air-summary-select-202601-(?:13|15)inch-(?:midnight|silver|skyblue|starlight)(?:\?|$)/;
const visionSheet = /^https:\/\/store\.storeimages\.cdn-apple\.com\/1\/as-images\.apple\.com\/is\/vision-pro-gallery-summary-202510(?:\?|$)/;

// Only the pictured variant crosses the view bridge. Browsing opens an
// uncommitted draft and never asks the inventory service for availability.
function pickupCategories(catalog) {
  const shortcuts = [];
  for (const category of catalog.categories || []) {
    // Select recognizable silhouettes, never manufacture a SKU. A family
    // missing from a newer catalog falls back to its normal display order.
    const cover = category.families.find(f => ['iphone-18-pro', 'ipad', 'macbook-air', 'airpods-max-2', 'homepod'].includes(f.familyKey));
    for (const family of cover ? [cover, ...category.families] : category.families) {
      const product = family.products.find(p => p.targetType !== 'apple_cto' && canQuery(p));
      if (!product) continue;
      shortcuts.push({
        key: category.key, name: category.name, partNumber: product.partNumber,
        imageDisplayUrl: productThumbnailUrl(product.imageUrl, 'card', product.partNumber),
        imageFitClass: family.familyKey === 'macbook-air' && airSheet.test(product.imageUrl) ? 'pickup-mac'
          : visionSheet.test(product.imageUrl) ? 'pickup-vision' : productImageFit(product.imageUrl),
      });
      break;
    }
  }
  return shortcuts;
}

function resultHasDifferentTarget(result, selection) {
  if (!result || !result.product) return false;
  return targetKey({ partNumber: result.product.partNumber, storeNumbers: (result.results || []).map(r => r.storeNumber) }) !== targetKey(selection);
}

function savedSelection(value, catalog) {
  const product = value && catalog.productByPart && Object.prototype.hasOwnProperty.call(catalog.productByPart, value.partNumber) ? catalog.productByPart[value.partNumber] : null;
  const numbers = Array.isArray(value && value.storeNumbers) ? value.storeNumbers.slice() : [];
  const stores = numbers.map(n => typeof n === 'string' && /^R\d{3}$/.test(n) && catalog.storeByNumber && Object.prototype.hasOwnProperty.call(catalog.storeByNumber, n) ? catalog.storeByNumber[n] : null).filter(Boolean);
  // Keep an invalid saved scope visible for explicit repair. Silently dropping
  // removed stores would turn the old intent into a different paid query.
  return { partNumber: value && value.partNumber || null, product: product || null, storeNumbers: numbers, stores };
}

function selectionDetails(selection, catalog, maxStores) {
  const product = selection && catalog && catalog.productByPart && Object.prototype.hasOwnProperty.call(catalog.productByPart, selection.partNumber) ? catalog.productByPart[selection.partNumber] : null;
  const numbers = Array.isArray(selection && selection.storeNumbers) ? selection.storeNumbers : [];
  const stores = numbers.map(n => typeof n === 'string' && /^R\d{3}$/.test(n) && catalog && catalog.storeByNumber && Object.prototype.hasOwnProperty.call(catalog.storeByNumber, n) ? catalog.storeByNumber[n] : null).filter(Boolean);
  const exactScope = Boolean(product && numbers.length && new Set(numbers).size === numbers.length && stores.length === numbers.length);
  const overStoreLimit = exactScope && numbers.length > maxStores && canQuery(product);
  const validScope = exactScope && numbers.length <= maxStores;
  const unavailable = Boolean(validScope && !canQuery(product));
  const valid = validScope && !unavailable;
  const cities = Array.from(new Set(stores.map(s => s.city).filter(Boolean)));
  const notice = product && product.targetType === 'apple_cto'
    ? '官网定制款不支持 Apple Store 店内取货，请选择可查询的标准配置。'
    : overStoreLimit ? `当前单次最多查询 ${maxStores} 家门店，请修改选择后发起新查询。`
    : unavailable ? '配置已保存，尚未开始监测。取货查询和关注暂未开放。' : '请补全或核对配置与门店后查询。';
  const title = product && (product.title || product.model || product.partNumber) || '';
  const model = (product && product.model || '').trim();
  const normalizedTitle = title.replace(/\s+/g, ' ').trim();
  const hasModelPrefix = Boolean(model && normalizedTitle.startsWith(model + ' '));
  return { validScope, valid, overStoreLimit, notice, referenceOnly: Boolean(product && product.targetType === 'apple_cto'), summary: product ? {
    title,
    displayName: hasModelPrefix ? model : title,
    configuration: hasModelPrefix ? normalizedTitle.slice(model.length).trim() : '',
    imageUrl: product.imageUrl || '', imageDisplayUrl: productThumbnailUrl(product.imageUrl, 'card', product.partNumber), imageAlt: product.imageAlt || product.title || '',
    imageFitClass: productImageFit(product.imageUrl),
    cityLabel: cities.length > 1 ? `${stores.length} 家门店` : `${cities[0] || '已选'} · ${stores.length} 家门店`,
    storeLabel: numbers.length !== stores.length || new Set(numbers).size !== numbers.length
      ? '已保存门店信息发生变化，请修改后查询'
      : stores.map(s => cities.length > 1 ? storeLabelWithCity(s.storeNumber, s.name, s.city) : storeLabel(s.storeNumber, s.name)).join('、'),
  } : null };
}

function selectionNeedsReview(selection, valid) {
  return Boolean(selection && (selection.partNumber || selection.storeNumbers && selection.storeNumbers.length) && !valid);
}

function presentResults(response, catalog, now = Date.now()) {
  const rows = (response.results || []).map(r => {
    const store = catalog && catalog.storeByNumber[r.storeNumber];
    const storeName = storeLabel(r.storeNumber, r.storeName || (store && store.name));
    const observation = fmt.stockObservation(r, now);
    return {
      ...r,
      reason: r.reason === undefined ? undefined : fmt.reasonCode(r.reason),
      storeName,
      city: store && store.city && !String(storeName).startsWith(store.city) ? store.city : '',
      ...observation,
      pickupReady: r.status === 'available' && observation.observationState === 'fresh',
      events: (r.events || []).map(e => ({ ...e, ...fmt.eventMeta(e.type) })),
    };
  }).sort((a, b) => Number(b.pickupReady) - Number(a.pickupReady));
  // Group identical warnings without collapsing distinct observation times or states.
  if (rows.length) {
    rows[0].sharedFreshness = rows.length > 1 && rows[0].observationState !== 'fresh'
      && rows.every(row => row.freshnessText === rows[0].freshnessText);
  }
  return rows;
}

function queryNotice(response) {
  const reasonCode = fmt.reasonCode(response.reason);
  const dailyBudget = reasonCode === 'upstream_budget_limited' && response.budgetScope === 'daily';
  const retryHint = dailyBudget ? ' 预计北京时间次日 00:00 可重试。' : response.retryAfterMs > 0
    ? ` 预计约 ${response.retryAfterMs >= 60000 ? Math.ceil(response.retryAfterMs / 60000) + ' 分钟' : Math.ceil(response.retryAfterMs / 1000) + ' 秒'}后可重试。` : '';
  if (!response.ok) {
    if (reasonCode === 'query_cost_changed') return '查询费用已变化，本次未扣次，请刷新账户后重新确认。';
    const mapped = fmt.reasonText(reasonCode);
    const reason = dailyBudget ? '今日实时查询暂时不可用，本次未扣次。'
      : mapped && mapped !== reasonCode ? mapped : '本次查询未完成，请稍后重试。';
    return reason + retryHint;
  }
  return response.partial ? '部分门店暂未查询成功，请查看各店状态。' + retryHint : null;
}

function queryFailureNotice(error) {
  if (error && ['rate_limited', 'query_account_changed', 'query_recovery_unavailable', 'query_recovery_missing', 'query_recovery_account', 'query_cost_changed'].includes(error.code)) return error.message;
  if (error && error.code === 'offline') return '网络已断开，联网后可重试；上次结果保留。';
  if (operation.uncertain(error)) return '本次结果尚未确认。再次查询相同目标会恢复原请求，不重复扣次。';
  const code = fmt.reasonCode(error && error.code), mapped = fmt.reasonText(code);
  return mapped && mapped !== code ? mapped : '本次查询未完成，请稍后重试。';
}

function presentFollowTargets(follows, now = Date.now()) {
  return follows
    .filter(f => f.status === 'active')
    .reduce((targets, f) => targets.concat(f.stores.filter(s => !s.limitPaused).map(s => {
      return {
        key: `${f.followId}|${s.storeNumber}`,
        productTitle: f.productTitle,
        storeName: storeLabel(s.storeNumber, s.storeName),
        storeLabel: storeLabelWithCity(s.storeNumber, s.storeName, s.city),
        city: s.city,
        status: s.status,
        ...fmt.stockObservation(s, now, { restricted: Boolean(f.latestRestricted) }),
      };
    })), []);
}

Page(require('../../utils/language').page('query', {
  data: {
    networkOffline: false,
    ready: false,
    accountReady: false,
    accountError: null,
    loadError: null,
    catalogVersion: '',
    boot: null,
    selectionCanCollapse: false,
    selectionSupportsFollow: false,
    selectionReferenceOnly: false,
    selectionSummary: null,
    pickupCategories: [],
    selectionNotice: '请补全或核对配置与门店后查询。',
    selectionImageFailed: false,
    wideQueryLayout: false,
    sheetVisible: false,
    draftValue: null,
    draftDirty: false,
    draftNeedsProduct: true,
    draftNeedsStore: true,
    querying: false,
    selectionQueryPending: false,
    limitedQueryRecovery: false,
    requestSlow: false,
    requestProgressText: '',
    refreshing: false,
    sharedTargetSource: '',
    result: null,
    resultIsCache: false,
    resultTargetDifferent: false,
    restriction: null,
    queryFailureMessage: '',
    restrictionReason: null,
    queryNotice: null,
    noticeDot: false,
    followTargets: [],
    sharedSelection: false,
    sharedTargetPending: false,
    sharedTargetReady: false,
    sharedTargetError: null,
    loadingSharedTarget: false,
    signing: false,
    signinError: null,
    storeChoices: [],
    acceptedStoreNumbers: [],
    alternativeNotice: '',
    alternativeColorChoices: [],
    alternativeStoreChoices: [],
    alternativeCityNames: [],
    alternativeCityIndex: 0,
    alternativeCity: '',
    alternativeVisibleStores: [],
    alternativeSelectedStores: [],
    alternativeObservationOutOfScope: false,
    alternativeParts: [],
    alternativeStores: [],
    alternativeMatches: [],
    alternativeLoading: false,
    alternativeRead: false,
    alternativeError: '',
    alternativeExpiresText: '',
    alternativePreparedNotice: '',
    alternativeCanRead: false,
    alternativeSelectionSummary: '',
    alternativeSelectedColors: [],
    alternativeQueryPart: '',
    alternativeQueryNote: '',
    alternativesExpanded: false,
    evidenceExpanded: false,
    nextAction: null,
    evidenceCard: null,
    selectionRestricted: false,
    contextualCheckout: false,
    liveResultRestricted: true,
    resultAccessNotice: '库存结果需先核验当前账户权限，请等待连接或重试。',
    resumeSetup: false,
  },

  async onLoad(options) {
    if (this.pageRetired || this.loadingBoot) return;
    // Create mutable logic state per instance before any asynchronous startup.
    // Keeping it out of the Page definition also avoids free-data cloning.
    if (!this.selection) this.selection = { partNumber: null, product: null, storeNumbers: [], stores: [] };
    this.loadingBoot = true;
    const initialBoot = peekFreshBootstrap();
    if (initialBoot) {
      this.accountVerificationPending = false;
      this.stopFollowPolling();
    } else {
      this.beginAccountVerification();
    }
    const shared = readSharedSelection(options);
    if (shared) this.queueSharedTarget(shared);
    this.consumePendingSharedTarget();
    if (!this.unsubscribeCatalog) this.unsubscribeCatalog = subscribeCatalog(catalog => this.applyCatalog(catalog));
    if (!this.unsubscribeQuota) this.unsubscribeQuota = subscribeQuota(quota => this.applyQuota(quota));
    const restoredCache = Promise.all([readSession(localKey(SELECTION_KEY)), readSession(localKey(RESULT_KEY))]);
    try {
      const account = getBootstrap();
      account.catch(() => {});
      const [initialCatalog, [pickerValue, cached]] = await Promise.all([getCatalog(), restoredCache]);
      if (this.pageRetired) return;
      this.querySnapshot = cached && cached.product ? cached : null;
      this.querySnapshotOwner = cached && cached.accountUserKey || null;
      this.querySnapshotNeedsRequery = Boolean(this.querySnapshot && !this.querySnapshotOwner);
      const catalog = getApp().globalData.catalog || initialCatalog;
      this.catalog = catalog;
      const selection = savedSelection(pickerValue, catalog);
      const restored = selectionDetails(pickerValue, catalog, 3);
      const result = cached && cached.product ? { ...cached, product: withImageFit({ ...cached.product, ...(catalog.productByPart[cached.product.partNumber] || {}) }), results: presentResults(cached, catalog, this.snapshotNow()), queriedText: fmt.fmtDateTime(cached.queriedAt) } : null;
      this.selection = selection;
      this.selectionNeedsReview = selectionNeedsReview(selection, restored.valid);
      this.setData({
        catalogVersion: catalog.version,
        ready: true,
        selectionCanCollapse: restored.valid,
        selectionSummary: restored.summary,
        pickupCategories: restored.summary ? [] : pickupCategories(catalog),
        selectionNotice: restored.notice,
        selectionImageFailed: false,
        loadError: null,
        result,
        resultIsCache: Boolean(cached),
        resultTargetDifferent: resultHasDifferentTarget(result, selection),
        sharedSelection: false,
      });
      this.resolveSharedTarget();
      if (initialBoot) this.applyBoot(initialBoot);
      try {
        const boot = await account;
        if (this.pageRetired) return;
        if (boot !== initialBoot) this.applyBoot(boot);
        const latestCatalog = getApp().globalData.catalog || await getCatalog();
        if (latestCatalog && (latestCatalog !== this.catalog || this.data.catalogVersion !== latestCatalog.version)) {
          this.applyCatalog(latestCatalog);
        }
      }
      catch (error) { if (!this.pageRetired) this.setData({ accountReady: false, accountError: '账户连接暂未完成，可以先选商品和门店，再点击重试。' }); }
      if (this.visible) this.startFollowPolling();
    } catch (error) {
      if (!this.pageRetired) this.setData({ loadError: error.message || String(error) });
    } finally {
      this.loadingBoot = false;
    }
  },

  async onShow() {
    if (this.pageRetired) return;
    this.updateQueryLayout();
    syncTabBar(this, '/pages/query/index');
    this.visible = true;
    if (this.accountSnapshot) this.updateQueryNotices();
    this.visibilityEpoch = (this.visibilityEpoch || 0) + 1;
    this.consumePendingSharedTarget();
    if (!this.data.ready) return;
    const freshBoot = peekFreshBootstrap();
    if (freshBoot && this.accountSnapshot && freshBoot.identity && this.accountSnapshot.identity
      && freshBoot.identity.userKey === this.accountSnapshot.identity.userKey) {
      this.applyBoot(freshBoot);
      getCatalog();
      this.startFollowPolling({ skipInitialActions: true });
      return;
    }
    this.beginAccountVerification();
    this.refreshQuerySnapshot();
    try {
      const boot = await getBootstrap();
      if (this.pageRetired) return;
      this.applyBoot(boot);
      getCatalog();
    } catch (e) { if (!this.pageRetired) this.setData({ accountError: '账户连接失败，库存权限尚未核验，请检查网络后重试。' }); }
    this.startFollowPolling({ skipInitialActions: true });
  },

  onResize(event) {
    this.updateQueryLayout(event && event.size && event.size.windowWidth);
  },

  updateQueryLayout(windowWidth) {
    if (this.pageRetired) return;
    if (!Number.isFinite(windowWidth)) {
      try { windowWidth = wx.getWindowInfo().windowWidth; }
      catch (_) { return; }
    }
    if (!Number.isFinite(windowWidth) || windowWidth <= 0) return;
    const wideQueryLayout = windowWidth >= 900;
    if (wideQueryLayout !== this.data.wideQueryLayout) this.setData({ wideQueryLayout });
  },

  onHide() {
    clearTimeout(this.pickupExpiryTimer);
    releaseTabBar(this);
    this.visible = false;
    clearTimeout(this.noticeTimer);
    this.visibilityEpoch = (this.visibilityEpoch || 0) + 1;
    this.stopFollowPolling();
  },

  onUnload() {
    clearTimeout(this.pickupExpiryTimer);
    releaseTabBar(this);
    stopProgress(this);
    this.pageRetired = true;
    this.visible = false;
    clearTimeout(this.noticeTimer);
    this.visibilityEpoch = (this.visibilityEpoch || 0) + 1;
    this.stopFollowPolling();
    if (this.unsubscribeCatalog) this.unsubscribeCatalog();
    if (this.unsubscribeQuota) this.unsubscribeQuota();
  },

  onOpenGuide() {
    navigation.navigateTo({ url: '/pages/guide/index?section=prepare&from=query' });
  },

  onShareAppMessage() {
    return shareAppMessage('/pages/query/index', { ...this.data, selection: this.selection });
  },

  onShareTimeline() {
    return shareTimeline('/pages/query/index', { ...this.data, selection: this.selection });
  },

  onAddToFavorites() {
    return { title: '果小哨 · 门店取货查询' };
  },

  /** Called by the tab bar when the phone reconnects. */
  onNetworkRestored() {
    if (this.pageRetired) return;
    if (this.data.loadError) return this.onRetryLoad();
    if (this.data.ready && !this.data.accountReady) return this.onRetryAccount();
  },

  snapshotNow() {
    const verified = this.verifiedAccount();
    if (verified) return bootstrapNow(verified);
    const owner = this.querySnapshotOwner;
    const cached = this.accountSnapshot || getApp().globalData.bootstrap;
    return owner && cached && cached.identity && cached.identity.userKey === owner ? bootstrapNow(cached) : Date.now();
  },

  refreshQuerySnapshot({ refreshActions = true } = {}) {
    // Re-evaluate a saved observation locally. Reading it must never perform
    // another charged query or replace its original observation timestamp.
    let rows = null;
    if (this.querySnapshot && this.data.result) {
      rows = presentResults(this.querySnapshot, this.catalog, this.snapshotNow());
      this.setData({ 'result.results': rows });
    }
    if (refreshActions && !this.accountVerificationPending) {
      this.refreshStoreChoices();
      this.refreshJourney();
    }
    if (rows) this.schedulePickupExpiry(rows);
  },

  schedulePickupExpiry(rows) {
    clearTimeout(this.pickupExpiryTimer);
    const altExpires = this.data.alternativeCanRead && this.querySnapshot ? Date.parse(this.querySnapshot.alternativesExpiresAt) + 1 : Infinity;
    const next = Math.min(fmt.pickupExpiry(rows), Number.isFinite(altExpires) ? altExpires : Infinity);
    if (this.visible && !this.pageRetired && Number.isFinite(next)) {
      this.pickupExpiryTimer = setTimeout(() => this.refreshQuerySnapshot(), Math.min(2147483647, Math.max(1, next - this.snapshotNow())));
    }
  },

  beginAccountVerification() {
    this.accountVerificationPending = true;
    this.stopFollowPolling();
    this.setData({ accountReady: false, accountError: null, liveResultRestricted: true,
      resultAccessNotice: '库存结果需先核验当前账户权限，请等待连接或重试。',
      nextAction: null, evidenceCard: null, storeChoices: [], acceptedStoreNumbers: [],
      alternativeMatches: [], alternativeCanRead: false, followTargets: [] });
  },

  verifiedAccount() {
    return this.accountVerificationPending || !this.data.accountReady ? null : this.accountSnapshot;
  },

  resultAccess() {
    const snapshot = this.querySnapshot, account = this.verifiedAccount();
    if (!account) return { restricted: true, notice: '库存结果需先核验当前账户权限，请等待连接或重试。' };
    if (!snapshot || !snapshot.product) return { restricted: true, notice: '' };
    const owner = account.identity && account.identity.userKey;
    if (this.querySnapshotNeedsRequery || this.querySnapshotOwner && this.querySnapshotOwner !== owner) {
      return { restricted: true, notice: '已保留原配置与门店，请重新查询以确认当前账户可查看的库存。' };
    }
    const product = this.catalog && this.catalog.productByPart[snapshot.product.partNumber];
    if (!canQuery(product)) return { restricted: true, notice: '该商品尚未开放取货查询，请核对当前配置。' };
    if (this.querySnapshotPermissionDenied || snapshot.latestRestricted || (snapshot.results || []).some(row => row.restricted)) return { restricted: true, notice: '此结果的访问权限待确认，请重新查询；受限的旧观测暂不展示。' };
    if (!canOfferLiveChoices(product, account, bootstrapNow(account))) return { restricted: true, notice: '当前账户暂不可查看此配置的实时库存，可改选其他配置或核对会员权益。' };
    return { restricted: false, notice: '' };
  },

  /** Age local snapshots while visible; only accounts that can be alerted and have follows fetch monitored targets. */
  startFollowPolling({ skipInitialActions = false } = {}) {
    this.stopFollowPolling();
    const epoch = this.followEpoch;
    let skipActions = skipInitialActions;
    const tick = async () => {
      if (!this.visible || epoch !== this.followEpoch) return;
      // Account reads may cross the observation expiry boundary. Always age
      // visible rows; applyBoot already refreshed the initial account actions.
      this.refreshQuerySnapshot({ refreshActions: !skipActions });
      skipActions = false;
      const boot = this.data.boot;
      if (!this.verifiedAccount() || !boot || !boot.member || !boot.followCount) {
        this.followSnapshot = null;
        if (this.data.followTargets.length) this.setData({ followTargets: [] });
        return;
      }
      if (this.followSnapshot) this.setData({ followTargets: presentFollowTargets(this.followSnapshot, bootstrapNow(this.verifiedAccount())) });
      try {
        const data = await getFollows();
        if (this.visible && epoch === this.followEpoch) {
          this.followSnapshot = data.follows;
          this.setData({ followTargets: presentFollowTargets(data.follows, bootstrapNow(this.verifiedAccount())) });
          if (!hasActiveStockTarget(data.follows)) return;
        }
      } catch (e) { /* Keep the last task label; live status is shown on the follow page. */ }
      if (this.visible && epoch === this.followEpoch) this.followTimer = setTimeout(tick, monitorPollDelay(this.collector));
    };
    tick();
  },

  stopFollowPolling() {
    this.followEpoch = (this.followEpoch || 0) + 1;
    if (this.followTimer) clearTimeout(this.followTimer);
    this.followTimer = null;
  },

  onPullDownRefresh() {
    if (this.pageRetired) return wx.stopPullDownRefresh();
    if (this.refreshPending) return this.refreshPending;
    this.setData({ refreshing: true });
    this.beginAccountVerification();
    this.refreshQuerySnapshot();
    const pending = Promise.all([getBootstrap({ force: true }), getCatalog({ force: true })])
      .then(results => { if (this.pageRetired) return; this.applyBoot(results[0]); this.applyCatalog(results[1]); this.setData({ ready: true, loadError: null }); this.startFollowPolling({ skipInitialActions: true }); })
      .catch(error => { if (!this.pageRetired) { this.setData({ accountError: '账户连接失败，库存权限尚未核验，请重试。' }); showError(error); } })
      .finally(() => { if (this.refreshPending === pending) this.refreshPending = null; if (!this.pageRetired) this.setData({ refreshing: false }); wx.stopPullDownRefresh(); });
    this.refreshPending = pending;
    return pending;
  },

  applyBoot(boot) {
    if (this.pageRetired) return;
    const previousKey = this.accountSnapshot && this.accountSnapshot.identity && this.accountSnapshot.identity.userKey;
    const currentKey = boot.identity && boot.identity.userKey;
    if (previousKey && previousKey !== currentKey) {
      stopProgress(this);
      this.accountEpoch = (this.accountEpoch || 0) + 1;
      this.stopFollowPolling();
      this.followSnapshot = null;
      this.alternativeResponse = null;
      this.querySnapshotNeedsRequery = Boolean(this.querySnapshot);
      this.setData({ querying: false, signing: false, signinError: null, alternativeLoading: false, liveResultRestricted: true, nextAction: null, evidenceCard: null, storeChoices: [], followTargets: [],
        alternativeMatches: [], acceptedStoreNumbers: [], restriction: null, queryFailureMessage: '', restrictionReason: null });
    }
    this.accountVerificationPending = false;
    this.accountSnapshot = boot;
    syncServerClock(boot);
    this.features = boot.features || {};
    // Collector state only drives polling cadence and next-action logic; the page does not render it.
    this.collector = { ...boot.collector, ...fmt.collectorMeta(boot.collector && boot.collector.state) };
    this.alternativeAccount = { identity: boot.identity, membership: boot.membership, newProductWindows: boot.newProductWindows, limits: boot.limits };
    const maxStores = boot.limits ? boot.limits.queryMaxStores : 3;
    const summary = this.selectionView(this.selection, maxStores);
    const membershipRestoresAccess = boot.membership.active
      && ['insufficient_credits', 'new_product_restricted'].includes(this.data.restrictionReason);
    this.selectionNeedsReview = selectionNeedsReview(this.selection, summary.selectionCanCollapse);
    this.setData({
      ...summary,
      accountReady: true,
      accountError: null,
      ...(membershipRestoresAccess ? { restriction: null, queryFailureMessage: '', restrictionReason: null } : {}),
      boot: {
        member: boot.membership.active, isTester: boot.membership.isTester === true,
        freeReminder: false,
        balance: boot.quota.balance,
        queryCost: boot.quota.queryCost,
        maxStores,
        alternativeMaxColors: boot.limits && boot.limits.alternativeMaxColors || 3,
        followCount: boot.followCount || 0,
        signedInToday: boot.quota.signedInToday,
      },
    });
    this.updateQueryNotices();
    this.refreshQuerySnapshot({ refreshActions: false });
    this.refreshStoreChoices();
    this.refreshJourney();
  },

  updateQueryNotices() {
    clearTimeout(this.noticeTimer);
    if (!this.accountSnapshot || this.pageRetired) return;
    const now = bootstrapNow(this.accountSnapshot);
    this.setData({
      queryNotice: this.buildQueryNotice(this.accountSnapshot),
      noticeDot: noticeUnreadCount(this.accountSnapshot, now) > 0,
    });
    const next = nextNoticeChangeAt(this.accountSnapshot, now);
    if (this.visible && next !== null) {
      this.noticeTimer = setTimeout(() => this.updateQueryNotices(), Math.min(2147483647, Math.max(1, next - now)));
    }
  },

  onOpenNoticeBoard() {
    if (this.pageRetired) return;
    navigation.navigateTo({ url: '/pages/notice-board/index' });
  },

  buildQueryNotice(boot) {
    const noticeBoot = boot || this.accountSnapshot || {};
    const consent = reminderCredits().buildConsentReport({
      restockId: noticeBoot.notifications && noticeBoot.notifications.templateIds && noticeBoot.notifications.templateIds.restock,
      soldoutId: noticeBoot.notifications && noticeBoot.notifications.templateIds && noticeBoot.notifications.templateIds.soldout,
    });
    return resolveQueryNotice({
      announcement: noticeBoot.announcement,
      notices: noticeBoot.notices,
      consent,
      collector: noticeBoot.collector,
    });
  },

  onOpenSubscribeSetting() {
    reminderCredits().openSubscribeSettings(() => {
      if (this.pageRetired) return;
      this.setData({ queryNotice: this.buildQueryNotice(this.accountSnapshot) });
    });
  },

  applyCatalog(catalog) {
    if (this.pageRetired) return;
    this.catalog = catalog;
    if (!this.data.ready) return;
    // A newer catalog can arrive after restoring a saved SKU from storage.
    // Rebind the committed target as well as the card, leaving any draft alone.
    this.selection = savedSelection(this.selection, catalog);
    const patch = this.selectionView(this.selection);
    if (!patch.selectionSummary) patch.pickupCategories = pickupCategories(catalog);
    this.selectionNeedsReview = selectionNeedsReview(this.selection, patch.selectionCanCollapse);
    if (this.data.catalogVersion !== catalog.version) patch.catalogVersion = catalog.version;
    this.setData(patch);
    this.resolveSharedTarget();
    this.refreshStoreChoices();
    this.refreshJourney();
  },

  refreshJourney() {
    if (this.pageRetired) return;
    const flags = this.features || {}, account = this.verifiedAccount();
    const now = bootstrapNow(account);
    const product = this.catalog && this.selection && this.catalog.productByPart[this.selection.partNumber];
    const restricted = Boolean(flags.resultNextAction && canQuery(product) && account && !account.membership.active
      && Array.isArray(account.newProductWindows) && !canOfferLiveChoices(product, account, now));
    const state = { snapshot: this.querySnapshot && this.lastQueryUncertain ? { ...this.querySnapshot, ok: false } : this.querySnapshot,
      account, collector: this.collector, catalog: this.catalog, now };
    const access = this.resultAccess();
    const next = flags.resultNextAction ? resultNextAction(state) : null;
    const resultProduct = this.data.result && this.data.result.product;
    let resumeSetup = false;
    if (flags.activationJourney && account && account.membership.active && this.catalog) {
      const restored = this.checkoutStore().restore(account.identity, this.catalog);
      resumeSetup = restored.status === 'ready';
    }
    this.setData({ nextAction: next && (!access.restricted || next.knownCount === 0 && ['offer', 'account', 'edit'].includes(next.action)) ? next : null,
      resultSupportsFollow: canMonitor(resultProduct && this.catalog && this.catalog.productByPart[resultProduct.partNumber]),
      evidenceCard: flags.targetEvidence && !access.restricted ? targetEvidence(this.querySnapshot, account, this.catalog, now) : null,
      contextualCheckout: Boolean(flags.contextualCheckout), selectionRestricted: restricted, liveResultRestricted: access.restricted, resultAccessNotice: access.notice, resumeSetup });
  },

  checkoutStore() {
    if (!this.checkoutContext) this.checkoutContext = checkoutContextMod().createCheckoutContext({ wx });
    return this.checkoutContext;
  },

  onContinueSetup() { switchToTab({ url: '/pages/follow/index' }); },
  onToggleAlternatives() { this.setData({ alternativesExpanded: !this.data.alternativesExpanded }); },
  onToggleEvidence() { this.setData({ evidenceExpanded: !this.data.evidenceExpanded }); },
  onGoFollow() { switchToTab({ url: '/pages/follow/index' }); },

  onNextAction() {
    if (this.pageRetired || this.data.querying || this.data.signing || this.data.sheetVisible) return;
    const displayed = this.data.nextAction;
    this.refreshJourney();
    const next = this.data.nextAction;
    if (!next || !displayed || next.targetSignature !== displayed.targetSignature || next.action !== displayed.action) return toast('状态已更新，请查看当前操作');
    if (next.action === 'account') return this.onRetryAccount();
    if (next.action === 'retry') return this.onRequery();
    if (next.action === 'edit') return this.onEditSelection();
    if (next.action === 'guide') {
      const snapshot = this.querySnapshot;
      const stores = snapshot.results.map(row => row.storeNumber).join(',');
      return navigation.navigateTo({ url: `/pages/guide/index?section=pickup&from=query&gxsPart=${encodeURIComponent(snapshot.product.partNumber)}&gxsStores=${encodeURIComponent(stores)}` });
    }
    return this.onAddFollow();
  },

  refreshStoreChoices() {
    if (this.pageRetired || (!this.querySnapshot && !this.data.storeChoices.length && !this.data.alternativeColorChoices.length)) return;
    const account = this.verifiedAccount();
    const choices = this.data.resultIsCache || this.resultAccess().restricted ? [] : availableStoreChoices(this.querySnapshot, this.catalog, account, bootstrapNow(account));
    const accepted = (this.data.acceptedStoreNumbers || []).filter(number => choices.some(item => item.storeNumber === number));
    this.setData({ storeChoices: choices.map(item => ({ ...item, selected: accepted.includes(item.storeNumber) })), acceptedStoreNumbers: accepted });
    this.refreshAlternativeChoices();
  },

  refreshAlternativeChoices() {
    if (this.pageRetired) return;
    const account = this.verifiedAccount(), now = bootstrapNow(account);
    const choices = alternativesMod().options(this.querySnapshot, this.catalog, account, now);
    const choiceKey = this.querySnapshot && `${this.querySnapshot.queryId || this.querySnapshot.queriedAt || ''}|${this.querySnapshot.product && this.querySnapshot.product.partNumber}`;
    if (choices.colors.length && this.alternativeChoiceKey !== choiceKey) {
      this.alternativeChoiceKey = choiceKey;
      this.setData({ alternativeParts: [], alternativeStores: choices.stores.filter(item => item.relation === 'original').slice(0, this.data.boot && this.data.boot.maxStores || 3).map(item => item.storeNumber), alternativeCity: '' });
    }
    const parts = this.data.alternativeParts.filter(part => choices.colors.some(item => item.partNumber === part)).slice(0, this.data.boot && this.data.boot.alternativeMaxColors || 3);
    const stores = this.data.alternativeStores.filter(number => choices.stores.some(item => item.storeNumber === number)).slice(0, this.data.boot && this.data.boot.maxStores || 3);
    const selectedColors = choices.colors.filter(item => parts.includes(item.partNumber));
    const storeChoices = choices.stores.map(item => ({ ...item, selected: stores.includes(item.storeNumber) }));
    const cities = [...new Set(storeChoices.map(item => item.city))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const originalStore = storeChoices.find(item => item.relation === 'original');
    const city = cities.includes(this.data.alternativeCity) ? this.data.alternativeCity : originalStore ? originalStore.city : cities[0] || '';
    const observationOutOfScope = stores.some(number => !choices.readableStores.some(item => item.storeNumber === number));
    const canRead = !this.data.resultIsCache && !this.resultAccess().restricted && choices.canRead && !observationOutOfScope;
    this.setData({ alternativeColorChoices: choices.colors.map(item => ({ ...item, selected: parts.includes(item.partNumber) })),
      alternativeStoreChoices: storeChoices, alternativeCityNames: cities, alternativeCity: city, alternativeCityIndex: Math.max(0, cities.indexOf(city)),
      alternativeVisibleStores: storeChoices.filter(item => item.city === city), alternativeSelectedStores: storeChoices.filter(item => item.selected),
      alternativeObservationOutOfScope: observationOutOfScope,
      alternativeParts: parts, alternativeStores: stores, alternativeExpiresText: choices.expiresText,
      alternativeCanRead: canRead, alternativeSelectedColors: selectedColors,
      alternativeSelectionSummary: parts.length ? `${selectedColors.map(item => item.label).join('、')} · ${stores.length} 家门店` : `先选可接受的颜色 · 已选 ${stores.length} 家门店`,
      alternativeMatches: this.alternativeResponse && canRead ? alternativesMod().matches(this.alternativeResponse, this.querySnapshot, this.catalog, account, now) : [] });
  },

  onAlternativeCityChange(e) {
    if (this.pageRetired || !this.visible || this.data.querying || this.data.signing || this.data.sheetVisible || this.data.alternativeLoading) return;
    const city = this.data.alternativeCityNames[Number(e.detail.value)];
    if (!city) return;
    this.setData({ alternativeCity: city });
    this.refreshAlternativeChoices();
  },

  onToggleAlternative(e) {
    if (this.pageRetired || !this.visible || this.data.querying || this.data.signing || this.data.sheetVisible || this.data.alternativeLoading) return;
    this.refreshAlternativeChoices();
    const { kind, value } = e.currentTarget.dataset;
    const field = kind === 'part' ? 'alternativeParts' : kind === 'store' ? 'alternativeStores' : null;
    const choices = kind === 'part' ? this.data.alternativeColorChoices : this.data.alternativeStoreChoices;
    if (!field || !choices.some(item => (kind === 'part' ? item.partNumber : item.storeNumber) === value)) return toast('配置或门店已更新，请重新选择');
    const selected = this.data[field].slice(), index = selected.indexOf(value);
    if (index >= 0) selected.splice(index, 1);
    else { if (selected.length >= (kind === 'store' ? this.data.boot && this.data.boot.maxStores || 3 : this.data.boot && this.data.boot.alternativeMaxColors || 3)) return toast('已达到可选数量上限'); selected.push(value); }
    this.alternativeResponse = null;
    this.setData({ [field]: selected, alternativeRead: false, alternativeError: '', alternativePreparedNotice: '', alternativeQueryNote: '' });
    this.refreshAlternativeChoices();
  },

  async onReadAlternatives() {
    if (this.pageRetired || !this.visible || this.data.querying || this.data.signing || this.data.sheetVisible || this.data.alternativeLoading) return;
    this.refreshAlternativeChoices();
    if (!this.data.alternativeCanRead) return toast(this.data.alternativeObservationOutOfScope ? '所选门店不在近期记录范围，请直接查询' : '近期记录已不可用，请直接查询所选条件');
    if (!this.data.alternativeParts.length || !this.data.alternativeStores.length) return toast('请勾选可接受的颜色与门店');
    const queryId = this.querySnapshot.queryId;
    const accountEpoch = this.accountEpoch || 0;
    const payload = { queryId, partNumbers: this.data.alternativeParts.slice(), storeNumbers: this.data.alternativeStores.slice() };
    this.setData({ alternativeLoading: true, alternativeError: '', alternativePreparedNotice: '' });
    const readStartedAt = Date.now();
    try {
      const response = await call('query.alternatives', payload);
      if (this.pageRetired || accountEpoch !== (this.accountEpoch || 0) || this.querySnapshot.queryId !== queryId) return;
      observeServerTime(this.accountSnapshot && this.accountSnapshot.identity && this.accountSnapshot.identity.userKey, response && response.readAt, Date.now(), readStartedAt);
      this.alternativeResponse = response;
      this.setData({ alternativeRead: true });
      this.refreshAlternativeChoices();
    } catch (error) {
      if (!this.pageRetired && accountEpoch === (this.accountEpoch || 0) && this.querySnapshot.queryId === queryId) { this.alternativeResponse = null; this.setData({ alternativeMatches: [], alternativeError: error.message || '已有观测读取失败，请重试。' }); }
    } finally { if (!this.pageRetired && accountEpoch === (this.accountEpoch || 0)) this.setData({ alternativeLoading: false }); }
  },

  async onQueryAlternative(e) {
    if (this.pageRetired || !this.visible || this.data.querying || this.data.signing || this.data.sheetVisible || this.data.alternativeLoading) return;
    if (!this.data.accountReady || !this.data.boot) return toast('账户正在连接，请稍后再试');
    this.refreshAlternativeChoices();
    const partNumber = e.currentTarget.dataset.part;
    if (!this.data.alternativeParts.includes(partNumber) || !this.data.alternativeColorChoices.some(item => item.partNumber === partNumber)) return toast('请先选择要查询的颜色');
    const storeNumbers = this.data.alternativeStores.slice();
    if (!storeNumbers.length) return toast('请至少选择一家门店');
    const selection = { partNumber, product: this.catalog.productByPart[partNumber], storeNumbers,
      stores: storeNumbers.map(number => this.catalog.storeByNumber[number]) };
    if (!selectionDetails(selection, this.catalog, this.data.boot.maxStores || 3).valid) return toast('配置或门店已更新，请重新选择');
    this.onPickerChange({ detail: selection });
    this.setData({ alternativeQueryPart: partNumber, alternativeQueryNote: '' });
    // This button is the explicit charged query gesture; checking boxes and
    // reading saved observations never enter this path.
    reminderCredits().topUpReminderCredit();
    try {
      await this.performQuery(selection);
      if (!this.pageRetired && this.data.restriction) this.setData({ alternativeQueryNote: this.data.restriction });
    }
    finally { if (!this.pageRetired) this.setData({ alternativeQueryPart: '' }); }
  },

  async onPrepareAlternative(e) {
    if (this.pageRetired || !this.visible || this.data.querying || this.data.signing || this.data.sheetVisible || this.data.alternativeLoading) return;
    this.refreshAlternativeChoices();
    const row = this.data.alternativeMatches.find(item => item.key === e.currentTarget.dataset.key);
    if (!row) return toast('这条观测已过期，请重新查看或查询');
    const queryId = this.querySnapshot.queryId, interaction = this.selectionInteractionEpoch || 0;
    const accountEpoch = this.accountEpoch || 0;
    this.setData({ alternativeLoading: true, alternativeError: '', alternativePreparedNotice: '' });
    const readStartedAt = Date.now();
    try {
      // This explicit tap checks saved observations again. It never samples or
      // debits, and cannot silently convert a stale match into a paid query.
      const response = await call('query.alternatives', { queryId, partNumbers: [row.partNumber], storeNumbers: [row.storeNumber] });
      if (this.pageRetired || !this.visible || accountEpoch !== (this.accountEpoch || 0) || this.resultAccess().restricted || this.data.querying || this.data.signing || this.data.sheetVisible || this.querySnapshot.queryId !== queryId || interaction !== (this.selectionInteractionEpoch || 0)) return;
      const account = this.verifiedAccount();
      observeServerTime(this.accountSnapshot && this.accountSnapshot.identity && this.accountSnapshot.identity.userKey, response && response.readAt, Date.now(), readStartedAt);
      const match = alternativesMod().matches(response, this.querySnapshot, this.catalog, account || this.alternativeAccount, bootstrapNow(account)).find(item => item.key === row.key);
      if (!match) { this.alternativeResponse = null; this.refreshAlternativeChoices(); return toast('这条观测已过期或发生变化，请重新确认'); }
      const product = this.catalog.productByPart[row.partNumber], store = this.catalog.storeByNumber[row.storeNumber];
      this.onPickerChange({ detail: { partNumber: row.partNumber, product, storeNumbers: [row.storeNumber], stores: [store] } });
      this.setData({ alternativePreparedNotice: '已准备所选配置和门店，尚未查询或扣次。请点「立即查询」重新确认，库存以官网下单页为准。' });
      toast('已准备查询条件，尚未查询');
    } catch (error) { if (!this.pageRetired && accountEpoch === (this.accountEpoch || 0)) this.setData({ alternativeError: error.message || '观测无法确认，请重试。' }); }
    finally { if (!this.pageRetired && accountEpoch === (this.accountEpoch || 0)) this.setData({ alternativeLoading: false }); }
  },

  onToggleAcceptableStore(e) {
    if (this.pageRetired || this.data.querying || this.data.signing || this.data.sheetVisible) return;
    this.refreshStoreChoices();
    const number = e.currentTarget.dataset.store;
    if (!this.data.storeChoices.some(item => item.storeNumber === number)) return toast('观测已更新或过期，请重新查询后确认');
    const accepted = this.data.acceptedStoreNumbers.slice(), index = accepted.indexOf(number);
    if (index >= 0) accepted.splice(index, 1);
    else {
      if (accepted.length >= (this.data.boot && this.data.boot.maxStores || 3)) return toast('已达到本次可选择的门店上限');
      accepted.push(number);
    }
    this.setData({ acceptedStoreNumbers: accepted, alternativeNotice: '', storeChoices: this.data.storeChoices.map(item => ({ ...item, selected: accepted.includes(item.storeNumber) })) });
  },

  onUseAcceptableStores() {
    if (this.pageRetired || this.data.querying || this.data.signing || this.data.sheetVisible) return;
    const accepted = this.data.acceptedStoreNumbers.slice();
    const account = this.verifiedAccount();
    const choices = availableStoreChoices(this.querySnapshot, this.catalog, account || this.alternativeAccount, bootstrapNow(account));
    if (!accepted.length) return toast('请先勾选你能接受的门店');
    if (accepted.length > (this.data.boot && this.data.boot.maxStores || 3)) return toast('门店数量超出当前上限，请重新勾选');
    if (this.data.resultIsCache || accepted.some(number => !choices.some(item => item.storeNumber === number))) {
      this.refreshStoreChoices();
      return toast('观测已过期或暂不可用，请重新查询后确认');
    }
    const partNumber = this.querySnapshot.product.partNumber, product = this.catalog.productByPart[partNumber];
    this.onPickerChange({ detail: { partNumber, product, storeNumbers: accepted, stores: accepted.map(number => this.catalog.storeByNumber[number]) } });
    this.setData({ alternativeNotice: '已按你选择的门店准备查询条件，尚未查询或扣次。请点「立即查询」重新确认，并以官网下单页为准。' });
    toast('已准备查询条件，尚未查询');
  },

  consumePendingSharedTarget() {
    const app = getApp(), target = app && app.globalData.pendingSharedTarget;
    if (!target || this.pageRetired) return;
    app.globalData.pendingSharedTarget = null;
    this.queueSharedTarget(target);
  },

  queueSharedTarget(target) {
    this.sharedTarget = target;
    this.sharedTargetInteractionEpoch = this.selectionInteractionEpoch || 0;
    this.sharedTargetRequiresTap = Boolean(this.data.sheetVisible || this.data.querying || this.data.signing);
    this.setData({ sharedTargetError: null, sharedTargetSource: target.source === 'follow' ? 'follow' : 'share' });
    this.resolveSharedTarget();
  },

  resolveSharedTarget({ explicit = false } = {}) {
    const target = this.sharedTarget;
    if (!target || this.pageRetired || !this.data.ready) return false;
    const valid = selectionDetails(target, this.catalog, this.data.boot && this.data.boot.maxStores || 3).valid;
    const busy = this.visible === false || this.data.sheetVisible || this.data.querying || this.data.signing;
    // Once the user starts another action, late catalog reads must not replace
    // their choice. Keep the share available for a later explicit switch.
    if (busy || this.sharedTargetInteractionEpoch !== (this.selectionInteractionEpoch || 0)) this.sharedTargetRequiresTap = true;
    if (!valid || busy || (!explicit && this.sharedTargetRequiresTap)) {
      this.setData({ sharedTargetPending: true, sharedTargetReady: valid, sharedSelection: false });
      return false;
    }
    this.selection = savedSelection(target, this.catalog);
    this.selectionNeedsReview = false;
    this.sharedTarget = null;
    this.sharedTargetRequiresTap = false;
    this.onSelectionInteraction();
    this.setData({ ...this.selectionView(this.selection), sharedSelection: true, sharedTargetPending: false,
      sharedTargetReady: false, sharedTargetError: null, restriction: null, queryFailureMessage: '', restrictionReason: null });
    return true;
  },

  async onLoadSharedTarget() {
    if (this.pageRetired || this.visible === false || this.data.sheetVisible || this.data.querying || this.data.signing || this.data.loadingSharedTarget || !this.sharedTarget) return;
    if (this.resolveSharedTarget({ explicit: true })) return;
    const target = this.sharedTarget, epoch = this.selectionInteractionEpoch || 0;
    this.sharedTargetRequiresTap = true;
    this.setData({ loadingSharedTarget: true, sharedTargetError: null });
    try {
      const catalog = await getCatalog({ force: true });
      if (this.pageRetired || this.sharedTarget !== target) return;
      this.applyCatalog(catalog);
      if (epoch !== (this.selectionInteractionEpoch || 0) || this.data.sheetVisible || this.data.querying || this.data.signing) return;
      if (!this.resolveSharedTarget({ explicit: true })) this.setData({ sharedTargetError: '分享的配置或门店暂不可用，当前选择已保留。' });
    } catch (error) {
      if (!this.pageRetired && this.sharedTarget === target) this.setData({ sharedTargetError: '商品目录刷新失败，可稍后重试，当前选择已保留。' });
    } finally {
      if (!this.pageRetired) this.setData({ loadingSharedTarget: false });
    }
  },

  onDismissSharedTarget() {
    if (this.pageRetired) return;
    this.sharedTarget = null;
    this.setData({ sharedTargetPending: false, sharedTargetReady: false, sharedTargetError: null });
  },

  applyQuota(quota) {
    if (this.pageRetired || !this.data.boot || !quota) return;
    const restored = quota.balance >= quota.queryCost && this.data.restrictionReason === 'insufficient_credits';
    this.setData({ 'boot.balance': quota.balance, 'boot.queryCost': quota.queryCost, 'boot.signedInToday': quota.signedInToday,
      ...(restored ? { restriction: null, queryFailureMessage: '', restrictionReason: null } : {}) });
  },

  async onSignin() {
    if (this.pageRetired || this.data.signing || this.data.querying || !this.data.accountReady
      || !this.data.boot || this.data.boot.member || this.data.boot.signedInToday) return;
    const owner = this.verifiedAccount()?.identity?.userKey;
    if (!owner || owner !== currentQuotaOwner()) return this.onRetryAccount();
    this.onSelectionInteraction();
    const epoch = this.accountEpoch || 0;
    this.setData({ signing: true, signinError: null });
    try {
      const result = await call('quota.signin', { expectedUserKey: owner });
      if (epoch !== (this.accountEpoch || 0) || owner !== currentQuotaOwner()) return;
      if (!result || !result.quota) throw new Error('签到结果尚未确认，请重试');
      // The shared store rejects stale revisions and updates other open pages too.
      if (!publishQuota(result.quota, owner)) {
        const newer = currentQuota(owner);
        if (!newer) return;
        this.applyQuota(newer);
      }
      if (this.pageRetired) return;
      if (result.granted > 0) confirmTap();
      else if (result.reason === 'already_signed_in') toast('今天已签到');
      else if (result.reason === 'daily_cap_reached') toast('今日获取次数已达上限');
      else if (result.reason === 'balance_cap_reached') toast('查询次数已达余额上限');
    } catch (error) {
      if (!this.pageRetired && epoch === (this.accountEpoch || 0) && owner === currentQuotaOwner()) this.setData({ signinError: '签到暂未确认，请重试；同一天不会重复领取。' });
    } finally {
      if (!this.pageRetired && epoch === (this.accountEpoch || 0)) this.setData({ signing: false });
    }
  },

  async onRetryAccount() {
    if (this.pageRetired || this.connectingAccount || this.refreshPending || this.data.signing || this.data.querying) return;
    this.connectingAccount = true;
    this.beginAccountVerification();
    try { this.applyBoot(await getBootstrap({ force: true })); if (!this.pageRetired) this.startFollowPolling(); }
    catch (error) { if (!this.pageRetired) this.setData({ accountError: '账户连接失败，请检查网络后重试。' }); }
    finally { this.connectingAccount = false; }
  },

  onPickerChange(e, closeEditor = false) {
    const selection = e.detail;
    if (targetKey(selection) !== targetKey(this.selection)) this.onSelectionInteraction();
    this.selection = selection;
    const view = this.selectionView(selection);
    this.selectionNeedsReview = selectionNeedsReview(selection, view.selectionCanCollapse);
    this.setData({ restriction: null, queryFailureMessage: '', restrictionReason: null, sharedSelection: false, ...view,
      ...(closeEditor ? { sheetVisible: false, draftValue: null, draftDirty: false } : {}) });
    this.resolveSharedTarget();
    this.refreshJourney();
    writeSession(localKey(SELECTION_KEY), { partNumber: selection.partNumber, storeNumbers: selection.storeNumbers });
  },

  selectionView(selection, maxStores = this.data.boot ? this.data.boot.maxStores : 3) {
    const details = selectionDetails(selection, this.catalog, maxStores || 3);
    const owner = this.accountSnapshot && this.accountSnapshot.identity && this.accountSnapshot.identity.userKey;
    return {
      limitedQueryRecovery: Boolean(owner && details.overStoreLimit && this.hasPendingQuery(selection)),
      selectionQueryPending: details.valid && this.hasPendingQuery(selection),
      legacyQueryPending: details.valid && !!this.legacyQueryId(selection),
      selectionCanCollapse: details.valid,
      selectionSupportsFollow: canMonitor(selection && this.catalog && this.catalog.productByPart[selection.partNumber]),
      selectionReferenceOnly: details.referenceOnly,
      selectionSummary: details.summary,
      selectionNotice: details.notice,
      selectionImageFailed: details.summary && this.data.selectionSummary && details.summary.imageUrl === this.data.selectionSummary.imageUrl ? this.data.selectionImageFailed : false,
      resultTargetDifferent: resultHasDifferentTarget(this.data.result, selection),
    };
  },

  hasPendingQuery(selection) {
    if (!selection || !selection.partNumber) return false;
    const owner = this.accountSnapshot && this.accountSnapshot.identity && this.accountSnapshot.identity.userKey;
    return operation.hasPending('q', { partNumber: selection.partNumber, storeNumbers: selection.storeNumbers }, owner);
  },

  legacyQueryId(selection) {
    if (!selection || !selection.partNumber) return null;
    const owner = this.accountSnapshot && this.accountSnapshot.identity && this.accountSnapshot.identity.userKey;
    return operation.legacyId('q', { partNumber: selection.partNumber, storeNumbers: selection.storeNumbers }, owner);
  },

  onSelectionInteraction() { this.selectionInteractionEpoch = (this.selectionInteractionEpoch || 0) + 1; },

  onCategoryImageError(event) {
    const part = event.currentTarget.dataset.part;
    const index = this.data.pickupCategories.findIndex(item => item.partNumber === part);
    if (index >= 0) this.setData({ [`pickupCategories[${index}].imageDisplayUrl`]: '' });
  },

  onEditSelection(event) {
    if (this.pageRetired || this.data.sheetVisible) return;
    const part = event?.currentTarget?.dataset?.part;
    let base = this.selection;
    if (part) {
      // Ignore a tap from the previous catalog or a superseded shared link.
      if (this.data.selectionSummary || !this.data.pickupCategories.some(item => item.partNumber === part)
          || !canQuery(this.catalog.productByPart[part])) return;
      base = { partNumber: part, storeNumbers: base.storeNumbers };
    }
    this.onSelectionInteraction();
    this.focusStoresOnOpen = event?.currentTarget?.dataset?.section === 'stores';
    this.draftSelection = part ? base : null;
    this.draftBaseline = targetKey(base);
    this.setData({
      sheetVisible: true, draftDirty: false, draftNeedsProduct: !part && !this.data.selectionSummary,
      draftNeedsStore: !base.storeNumbers.length,
      draftValue: { partNumber: base.partNumber, storeNumbers: base.storeNumbers.slice() },
    });
  },

  onDraftChange(e) {
    if (!this.data.sheetVisible) return;
    this.draftSelection = e.detail;
    const draftDirty = this.draftHasChanges(e.detail);
    const draftNeedsProduct = !e.detail.product;
    const draftNeedsStore = !e.detail.storeNumbers.length;
    if (draftDirty !== this.data.draftDirty || draftNeedsProduct !== this.data.draftNeedsProduct || draftNeedsStore !== this.data.draftNeedsStore) {
      this.setData({ draftDirty, draftNeedsProduct, draftNeedsStore });
    }
    // The picker emits its initial value after the product and store sections
    // have mounted. Jump once only, so subsequent taps keep their scroll offset.
    if (this.focusStoresOnOpen) {
      this.focusStoresOnOpen = false;
      if (!draftNeedsProduct) this.revealDraftStores();
    }
  },

  revealDraftStores() {
    const sheet = this.selectComponent?.('#query-config-sheet');
    const picker = this.selectComponent?.('#query-target-picker');
    if (!picker || typeof sheet?.revealSection !== 'function') return false;
    sheet.revealSection(picker, '.picker-store-heading', '.picker-current-summary');
    return true;
  },

  draftHasChanges(selection) {
    const picker = this.draftBaseline === '|' && this.selectComponent?.('#query-target-picker');
    const baseline = picker && picker.initialPartNumber
      ? targetKey({ partNumber: picker.initialPartNumber }) : this.draftBaseline;
    return targetKey(selection) !== baseline;
  },

  readDraftSelection() {
    const picker = typeof this.selectComponent === 'function' && this.selectComponent('#query-target-picker');
    return picker && typeof picker.getSelection === 'function' ? picker.getSelection() : this.draftSelection || this.selection;
  },

  onRequestCloseSelection() {
    const sheet = typeof this.selectComponent === 'function' && this.selectComponent('#query-config-sheet');
    if (sheet && typeof sheet.requestClose === 'function') sheet.requestClose(this.draftHasChanges(this.readDraftSelection()));
  },

  onCloseSelection() {
    this.draftSelection = null;
    this.setData({ sheetVisible: false, draftValue: null, draftDirty: false });
  },

  onDoneSelection() {
    if (!this.data.sheetVisible || this.pageRetired) return;
    const selection = this.readDraftSelection();
    const details = selectionDetails(selection, this.catalog, this.data.boot ? this.data.boot.maxStores || 3 : 3);
    if (details.summary && !selection.storeNumbers.length && this.revealDraftStores()) return;
    if (!details.validScope) return toast('请选择具体配置及有效门店');
    this.onPickerChange({ detail: selection }, true);
    this.onSelectionInteraction();
    this.draftSelection = null;
    conversionMod().track('target_committed', { partNumber: selection.partNumber, storeNumbers: selection.storeNumbers.slice(), entryPoint: 'query_selection' });
  },


  onSelectionImageError() { this.setData({ selectionImageFailed: true }); },

  readPickerSelection() {
    // The component coalesces change events until nextTick. A tap must use
    // its current choice, including the last SKU/store edit still queued.
    const picker = typeof this.selectComponent === 'function' && this.selectComponent('#query-target-picker');
    if (picker && typeof picker.getSelection === 'function') this.onPickerChange({ detail: picker.getSelection() });
    return this.selection;
  },

  focusQueryResult(context) {
    if (typeof wx.nextTick !== 'function' || typeof wx.pageScrollTo !== 'function') return;
    const canFocus = () => {
      if (this.data.wideQueryLayout || !context.visible || !this.visible || context.visibilityEpoch !== (this.visibilityEpoch || 0)
        || context.interactionEpoch !== (this.selectionInteractionEpoch || 0) || context.queryEpoch !== this.queryFocusEpoch) return false;
      if (typeof getCurrentPages === 'function') {
        try {
          const pages = getCurrentPages(), current = pages[pages.length - 1];
          if (current && current.route && current.route.replace(/^\//, '') !== 'pages/query/index') return false;
        } catch (e) { return false; }
      }
      return true;
    };
    if (!canFocus()) return;
    try {
      wx.nextTick(() => {
        if (!canFocus()) return;
        try { wx.pageScrollTo({ selector: '#query-result', duration: 220, fail() {} }); } catch (e) { /* optional focus must not fail the query */ }
      });
    } catch (e) { /* older runtimes can keep the user's scroll position */ }
  },

  async onQuery() {
    if (this.pageRetired || this.accountVerificationPending || this.data.sheetVisible || this.data.signing || this.data.querying) return;
    const selection = this.readPickerSelection();
    if (this.selectionNeedsReview) {
      if (this.data.limitedQueryRecovery) return this.performQuery(selection);
      return toast(this.data.selectionNotice || '请先修改并核对已保存的配置与门店');
    }
    // Must run inside the tap, before any await (WeChat gesture rule).
    reminderCredits().topUpReminderCredit();
    return this.performQuery(selection);
  },

  onRequery() {
    if (this.pageRetired || this.accountVerificationPending || this.data.signing || this.data.querying || this.data.sheetVisible) return;
    const result = this.data.result;
    if (!result) return;
    reminderCredits().topUpReminderCredit();
    return this.performQuery({ partNumber: result.product.partNumber, product: result.product, storeNumbers: result.results.map(r => r.storeNumber) });
  },

  async performQuery(selection) {
    if (this.pageRetired || this.accountVerificationPending || this.data.querying || this.data.signing) return;
    if (!this.data.boot) return toast('账户正在连接，请稍后再试');
    const boot = this.data.boot;
    const accountEpoch = this.accountEpoch || 0;
    const accountUserKey = this.accountSnapshot && this.accountSnapshot.identity && this.accountSnapshot.identity.userKey;
    if (!quotaAccountMatches(accountUserKey)) return toast('账号已变化，请下拉刷新后再查询。');
    if (this.features && this.features.resultNextAction && this.data.selectionRestricted && targetKey(selection) === targetKey(this.selection)) return this.onFollowSelection();
    if (!selection.partNumber) return toast('请先选择具体配置');
    if (!selection.storeNumbers.length) return toast('请至少选择一家门店');
    const existingOnly = selection.storeNumbers.length > boot.maxStores;
    if (existingOnly && !this.selectionView(selection).limitedQueryRecovery) return toast(`当前单次最多查询 ${boot.maxStores} 家门店，请修改选择。`);
    if (selection.product && !canQuery(selection.product)) {
      return toast(selection.product.targetType === 'apple_cto' ? '官网定制款不支持 Apple Store 店内取货' : '该配置暂不支持查询');
    }
    // Server balance is authoritative. A zero balance may be the debit from
    // the same uncertain request, which must still be allowed to resume.
    this.onSelectionInteraction();
    this.setData({ querying: true, restriction: null, queryFailureMessage: '', restrictionReason: null });
    startProgress(this, '仍在确认门店库存，请勿重复点击；上次结果会保留。');
    const focus = { visible: Boolean(this.visible), visibilityEpoch: this.visibilityEpoch || 0,
      interactionEpoch: this.selectionInteractionEpoch || 0, queryEpoch: this.queryFocusEpoch = (this.queryFocusEpoch || 0) + 1 };
    const payload = { partNumber: selection.partNumber, storeNumbers: selection.storeNumbers.slice() };
    let queryId;
    try {
      const verify = existingOnly || this.legacyQueryId(selection);
      const recovery = verify && await operation.verifyLegacy('q', payload, accountUserKey, { cost: boot.queryCost, member: boot.member, existingOnly,
        isCurrent: () => !this.pageRetired && accountEpoch === (this.accountEpoch || 0) });
      if (verify && !recovery) return;
      const pending = !recovery && operation.beginQuery('q', payload, accountUserKey, boot.member ? 0 : boot.queryCost);
      queryId = recovery ? recovery.queryId : pending.id;
      const queryStartedAt = Date.now();
      const response = recovery ? await call('query.resumeLegacy', recovery)
        : await call('query.pickup', { queryId, ...payload, maxCost: pending.maxCost, ...(accountUserKey ? { expectedUserKey: accountUserKey } : {}) });
      if (accountEpoch !== (this.accountEpoch || 0)) return;
      if (!response || typeof response.ok !== 'boolean' || (response.queryId && response.queryId !== queryId)
        || (response.ok ? !Array.isArray(response.results) : !fmt.reasonCode(response.reason))) {
        throw Object.assign(new Error('服务返回格式异常'), { code: 'bad_response' });
      }
      const responseReason = fmt.reasonCode(response.reason);
      if (responseReason === 'query_in_progress') {
        if (!this.pageRetired) {
          const message = '原查询仍在处理中，请稍后重试；重试不会重复扣次。';
          this.setData({ restriction: message, queryFailureMessage: message });
        }
        return;
      }
      operation.finish('q', queryId, accountUserKey, response.ok || !!response.results);
      if (invalidateBootstrap(accountUserKey) === false) return;
      const quota = publishQueryBalance(response, accountUserKey);
      if (quota.needsRefresh || (response.ok && this.data.queryNotice && this.data.queryNotice.source === 'collector')) {
        getBootstrap({ force: true }).then(boot => this.applyBoot(boot)).catch(() => {});
      }
      if (this.pageRetired) return;
      const balancePatch = quota.balance === null ? {} : { 'boot.balance': quota.balance };
      if (response.ok === false && !response.results) {
        this.lastQueryUncertain = true;
        if (responseReason === 'new_product_restricted' && this.querySnapshot && this.querySnapshot.product.partNumber === selection.partNumber) this.querySnapshotPermissionDenied = true;
        const sameTarget = targetKey(selection) === targetKey(this.selection);
        const message = (sameTarget ? '' : '上次查询：') + queryNotice(response);
        this.setData({ restriction: message, queryFailureMessage: message,
          restrictionReason: sameTarget ? responseReason : null, ...balancePatch });
        this.refreshJourney();
        if (responseReason === 'query_cost_changed' || boot.member && ['insufficient_credits', 'new_product_restricted'].includes(responseReason)) {
          try { this.applyBoot(await getBootstrap({ force: true })); } catch (error) { /* keep the confirmed denial until the account reconnects */ }
        }
        return;
      }
      if (response.replayed !== true) {
        observeServerTime(accountUserKey, response.finishedAt || response.queriedAt, Date.now(), queryStartedAt);
      }
      const catalog = this.catalog;
      const product = withImageFit({ ...(selection.product || {}), ...(response.product || {}), ...((catalog.productByPart || {})[response.product ? response.product.partNumber : selection.partNumber] || {}) });
      const result = { ...response, product, results: presentResults(response, catalog, bootstrapNow(this.verifiedAccount() || this.accountSnapshot)), queriedText: fmt.fmtDateTime(response.queriedAt) };
      this.querySnapshot = response;
      this.querySnapshotOwner = accountUserKey || null;
      this.querySnapshotNeedsRequery = false;
      this.querySnapshotPermissionDenied = false;
      this.lastQueryUncertain = false;
      this.alternativeResponse = null;
      this.setData({
        result, resultIsCache: false, liveResultRestricted: true, nextAction: null, evidenceCard: null,
        resultTargetDifferent: resultHasDifferentTarget(result, this.selection), ...balancePatch,
        restriction: queryNotice(response), queryFailureMessage: '', acceptedStoreNumbers: [], alternativeNotice: '',
        alternativeParts: [], alternativeStores: [], alternativeMatches: [], alternativeRead: false, alternativeError: '',
        alternativePreparedNotice: '', alternativeQueryNote: '', alternativesExpanded: false, evidenceExpanded: false,
      });
      this.refreshStoreChoices();
      this.refreshJourney();
      this.schedulePickupExpiry(result.results);
      writeSession(localKey(RESULT_KEY), { ...response, accountUserKey: accountUserKey || null });
      if (response.refunded) toast(response.ok && (response.allShared || response.billingReason === 'shared_result_no_charge') ? '已展示最近核实的结果，本次未扣次' : '本次未取得有效结果，已返还次数');
      if (response.ok && result.results.length) { confirmTap(); this.focusQueryResult(focus); }
    } catch (error) {
      if (queryId && !operation.uncertain(error)) operation.finish('q', queryId, accountUserKey, false);
      if (this.pageRetired || accountEpoch !== (this.accountEpoch || 0)) return;
      this.lastQueryUncertain = true;
      this.refreshJourney();
      const message = queryFailureNotice(error);
      this.setData({ restriction: message, queryFailureMessage: message });
      if (error?.code === 'query_cost_changed') {
        try { this.applyBoot(await getBootstrap({ force: true })); } catch (_) { /* The next tap retains the displayed ceiling. */ }
      }
    } finally {
      if (!this.pageRetired && accountEpoch === (this.accountEpoch || 0)) {
        stopProgress(this);
        this.setData({ querying: false, requestSlow: false, selectionQueryPending: this.hasPendingQuery(this.selection), legacyQueryPending: !!this.legacyQueryId(this.selection),
          limitedQueryRecovery: this.selectionView(this.selection).limitedQueryRecovery });
      }
    }
  },

  onResultImageError() { if (this.data.result && this.data.result.product) this.setData({ 'result.product.imageDisplayUrl': '' }); },

  onFollowSelection() {
    const { boot } = this.data, selection = this.readPickerSelection();
    if (!boot) return toast('账户正在连接，请稍后再试');
    if (!selection.partNumber) return toast('请先选择具体配置');
    if (!selection.storeNumbers.length) return toast('请至少选择一家门店');
    if (!canMonitor(selection.product)) {
      if (selection.product && selection.product.targetType === 'apple_cto') return toast('官网定制款不支持 Apple Store 店内取货');
      if (canQuery(selection.product) && this.data.selectionRestricted) return this.onGoMine();
      return toast('此配置可手动查询，自动关注暂未开放');
    }
    this.navigateToFollow({ partNumber: selection.partNumber, storeNumbers: selection.storeNumbers, title: selection.product.title });
  },

  onAddFollow() {
    if (this.data.sheetVisible || this.data.querying || this.data.signing) return;
    const { result } = this.data;
    if (!result || !result.product) return;
    // Result cards can be restored from an older snapshot. Prefer the current
    // catalog capability, but never turn a missing cached catalog entry into a
    // false "monitoring unavailable" for a product that was already followed.
    const catalogProduct = this.catalog && this.catalog.productByPart && this.catalog.productByPart[result.product.partNumber];
    if (!canMonitor(catalogProduct || result.product)) return toast('此配置可手动查询，自动关注暂未开放');
    this.navigateToFollow({ partNumber: result.product.partNumber, storeNumbers: result.results.map(r => r.storeNumber), title: result.product.title });
  },

  navigateToFollow(target) {
    if (this.pageRetired || navigation.isNavigating()) return;
    const boot = this.data.boot;
    const identity = this.accountSnapshot && this.accountSnapshot.identity;
    if (!boot || !identity || !identity.userKey || this.accountVerificationPending) return toast('账户正在连接，请稍后再试');
    const userKey = identity.userKey;
    this.onSelectionInteraction();
    if (this.features && this.features.contextualCheckout && this.accountSnapshot && this.catalog) {
      const resultTarget = this.data.result && targetSignature({ partNumber: this.data.result.product.partNumber, storeNumbers: this.data.result.results.map(row => row.storeNumber) });
      const entryPoint = resultTarget === targetSignature(target) ? 'query_result' : 'query_selection';
      const saved = this.checkoutStore().save(this.accountSnapshot.identity, target, this.catalog, { entryPoint });
      if (!saved.ok) return toast('选择未能保存，请核对配置并重试');
      conversionMod().track('target_committed', { partNumber: target.partNumber, storeNumbers: target.storeNumbers.slice(), entryPoint });
      const app = getApp();
      if (boot.member) {
        app.globalData.pendingFollow = { partNumber: target.partNumber, storeNumbers: target.storeNumbers.slice(), checkoutRevision: saved.context.revision, checkoutSignature: saved.context.targetSignature };
        return switchToTab({ url: '/pages/follow/index' });
      }
      app.globalData.pendingMemberFollow = { partNumber: target.partNumber, storeNumbers: target.storeNumbers.slice(), title: target.title || target.partNumber,
        userKey: this.accountSnapshot.identity.userKey, createdAt: Date.now() };
      return switchToTab({ url: '/pages/mine/index' });
    }
    if (!boot.member) {
      // Keep the intent: 「我的」 offers to continue with it once membership is active.
      const app = getApp();
      const intent = { partNumber: target.partNumber, storeNumbers: target.storeNumbers.slice(), title: target.title || target.partNumber,
        userKey, createdAt: Date.now() };
      app.globalData.pendingMemberFollow = intent;
      const discard = () => { if (app.globalData.pendingMemberFollow === intent) app.globalData.pendingMemberFollow = null; };
      const visibility = this.visibilityEpoch;
      languageUI.modal({ title: '关注与到货提醒为会员专属', content: '开通后，请确认门店并保存关注。接收微信提醒还需授权。各套餐名额可在下一页查看。', confirmText: '去开通',
        success: r => {
          if (app.globalData.pendingMemberFollow !== intent) return;
          const current = this.accountSnapshot && this.accountSnapshot.identity;
          if (!r.confirm || this.pageRetired || this.visible === false || visibility !== this.visibilityEpoch
            || this.accountVerificationPending || !current || current.userKey !== userKey) return discard();
          switchToTab({ url: '/pages/mine/index' });
        }, fail: discard });
      return;
    }
    getApp().globalData.pendingFollow = { partNumber: target.partNumber, storeNumbers: target.storeNumbers.slice(), userKey };
    switchToTab({ url: '/pages/follow/index' });
  },

  onGoMine() {
    switchToTab({ url: '/pages/mine/index' });
  },

  onViewQueryBalance() {
    if (this.pageRetired || this.visible === false || navigation.isNavigating()) return;
    const state = getApp().globalData;
    state.pendingMineSection = 'quota-card';
    const clearTarget = () => {
      if (state.pendingMineSection === 'quota-card') state.pendingMineSection = null;
    };
    if (!switchToTab({ url: '/pages/mine/index', fail: () => {
      clearTarget();
      toast('页面切换未完成，请重试');
    } })) clearTarget();
  },

  onRetryLoad() {
    this.setData({ loadError: null });
    this.onLoad();
  },
}));

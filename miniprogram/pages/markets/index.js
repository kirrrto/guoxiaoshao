const language = require('../../utils/language');
const { call } = require('../../utils/api');
const { getRegionalCatalog } = require('../../utils/market-catalog-cache');
const { decodeMarketCatalog } = require('../../utils/market-catalog');
const { plausibleObservation, reasonCode } = require('../../utils/format');
const { bootstrapNow, observationLeadMs, syncServerClock, observeServerTime, getBootstrap, currentQuotaOwner, publishQueryBalance, publishQuota, currentQuota, subscribeQuota } = require('../../utils/store');
const { readSession, writeSession } = require('../../utils/session');
const { getNetworkLossCount } = require('../../utils/network');
const operation = require('../../utils/operation');
const { syncTabBar, releaseTabBar } = require('../../utils/tab-bar');
const { shareAppMessage, shareTimeline, readMarketTarget } = require('../../utils/share');
const { confirmTap } = require('../../utils/haptic');
const { MARKETS, COPY, catalogOptions, matchRegionalProduct, selections, productChoices, messageKey, receiptView, localTime, regionalAccess } = require('./presentation');
const watch = require('./watch');

const ROUTE = '/pages/markets/index';
const REGION_KEY = 'gxs_markets_region_v1';
const STOCK_STATES = ['available', 'unavailable', 'pending', 'ineligible'];
const stamp = () => Date.now();

// Only public products and stores survive a conditional refresh. Station flags,
// template readiness and last observations always come from the current reply.
function restoreMarketRows(response, sites, version) {
  if (!version || response.version !== version || response.format !== 'compact-v1'
      || !Array.isArray(response.markets) || response.markets.length !== sites.length) return null;
  const refreshed = sites.map(site => {
    const market = response.markets.find(row => row && row.code === site.code);
    return market && { ...market, products: site.products, stores: site.stores };
  });
  return refreshed.every(Boolean) ? refreshed : null;
}

Page(require('../../utils/language').page('markets', {
  ...watch.methods,
  data: {
    c: COPY['zh-CN'], lang: 'zh-CN', loading: true, accountReady: false, market: '', sites: [],
    stores: [], storeIndex: 0, watchRows: [],
  },

  onLoad(options = {}) {
    this.failedImages = new Set();
    this.optionCache = new Map();
    this.chosenStores = new Map();
    this.chosenProducts = new Map();
    this.revision = 0;
    this.scope = 0;
    this.lang = language.getLanguage();
    this.launchTarget = readMarketTarget(options);
    readSession(REGION_KEY).then(market => {
      if (this.pageRetired || this.chosenMarket || this.launchTarget || !MARKETS.includes(market)) return;
      if (!this.sites) this.market = market;
      else if (!this.accountReady && this.sites.some(site => site.code === market) && this.market !== market) {
        this.applySelection({ market });
        this.paint();
      }
    });
  },
  onShow() {
    if (!this.unlistenQuota) this.unlistenQuota = subscribeQuota(() => { if (this.visible) this.paint(); });
    this.visit = (this.visit || 0) + 1;
    this.visible = true;
    syncTabBar(this, ROUTE);
    // Hidden tabs miss live callbacks. The latest network state alone cannot distinguish a reconnect.
    if (this.networkLossCountAtHide != null && this.networkLossCountAtHide !== getNetworkLossCount()) this.onNetworkLost();
    this.networkLossCountAtHide = null;
    if (getApp().globalData.pendingMarketTarget) {
      this.launchTarget = getApp().globalData.pendingMarketTarget;
      getApp().globalData.pendingMarketTarget = null;
    }
    if (!this.launchTarget && this.alert) this.launchTarget = { eid: this.alert.eventId };
    this.alert = null;
    return this.refresh();
  },
  onHide() {
    this.networkLossCountAtHide = getNetworkLossCount();
    this.visible = false;
    this.queryPassPrompt = null;
    this.editingWatch = this.watchConfirmation = null;
    this.accountReady = false;
    clearTimeout(this.expiryTimer);
    releaseTabBar(this);
    this.paint();
  },
  onUnload() {
    this.pageRetired = true;
    if (this.unlistenQuota) this.unlistenQuota();
    clearTimeout(this.expiryTimer);
    releaseTabBar(this);
  },
  onShareAppMessage() { return shareAppMessage(ROUTE); },
  onShareTimeline() { return shareTimeline(); },
  onNetworkLost() {
    if (this.snapshot) this.snapshot.supersededByFailure = true;
    if (this.queryToken) this.queryToken.connectionInterrupted = true;
    this.paint();
  },
  onNetworkRestored() { if (this.visible) return this.refresh(true); },
  async onPullDownRefresh() {
    try { await this.refresh(true); }
    finally { if (typeof wx.stopPullDownRefresh === 'function') wx.stopPullDownRefresh(); }
  },

  resetAccountSelection() {
    this.owner = this.boot = null;
    this.chosenStores.clear();
    this.chosenProducts.clear();
    this.part = this.store = '';
    this.clearTarget();
    this.signinToken = this.signinOutcome = null;
    this.queryToken = this.watchToken = this.watchConfirmation = null;
    this.editingWatch = this.watchFeedbackId = this.watchList = null;
    this.watchError = '';
    // Keep the public region or an explicit new link. Never reuse private
    // alert contents, the previous account's SKU, store or query receipt.
    this.applySelection(this.launchTarget && !this.launchTarget.eid ? this.launchTarget : null);
  },

  async refresh(force = false, accountBoundary = false) {
    const revision = ++this.revision;
    const current = () => !this.pageRetired && revision === this.revision;
    this.accountReady = false;
    this.accountError = false;
    // Clear an ended session before rendering public choices. A new tap
    // during sign-in then belongs to this visit and survives the response.
    if (this.owner && !this.isAccount()) this.resetAccountSelection();
    this.loading = !this.sites;
    this.paint();
    // Start both reads together. Public selectors can be used while the private account is pending.
    const account = getBootstrap({ force: force === true || accountBoundary }).catch(() => null);
    if (force || this.catalogError || !this.sites || (!accountBoundary && stamp() - this.catalogAt >= 60000)) {
      await this.readCatalog(current);
    }
    if (!current()) return;
    this.loading = false;
    const entry = this.launchTarget;
    // A notification URL is public input. Only its authenticated receipt can establish the alert target.
    this.applySelection(entry && !entry.eid ? entry : null);
    this.paint();
    const boot = await account;
    if (!current()) return;
    if (!boot?.identity?.userKey || !boot.quota || !boot.membership || boot.identity.userKey !== currentQuotaOwner()) {
      this.accountError = true;
      this.paint();
      return;
    }
    // The response may be the first evidence of a new account.
    if (this.owner && this.owner !== boot.identity.userKey) this.resetAccountSelection();
    this.owner = boot.identity.userKey;
    this.boot = boot;
    syncServerClock(boot);
    this.accountReady = true;
    if (!this.queryOpen(this.site()) && this.snapshot) this.snapshot.supersededByFailure = true;
    this.paint();
    if (this.catalogError || !this.sites || !this.visible) return;
    const alertId = entry && entry === this.launchTarget && entry.eid;
    this.launchTarget = null;
    await Promise.all([this.loadWatches(), alertId ? this.openAlert(alertId) : null]);
  },

  async readCatalog(current) {
    const sites = this.sites, version = sites && this.catalogVersion;
    const payload = { format: 'compact-v1' };
    if (version) payload.ifVersion = version;
    try {
      let response = await getRegionalCatalog(call, payload);
      if (!current()) return;
      let rows;
      if (response?.unchanged) {
        rows = restoreMarketRows(response, sites, version);
        if (!rows && version) {
          response = await getRegionalCatalog(call, { format: 'compact-v1' }, { forceFull: true });
          if (!current()) return;
        }
      }
      if (!rows) {
        if (response?.unchanged) throw Error('Regional catalog version mismatch');
        rows = catalogOptions(decodeMarketCatalog(response));
        if (!rows.length) throw Error('Invalid market catalog');
        this.optionCache.clear();
      }
      this.sites = rows;
      this.catalogVersion = response?.version;
      this.catalogAt = stamp();
      this.catalogError = '';
    } catch (error) {
      if (!current()) return;
      this.catalogFailureRevision = this.revision;
      this.catalogError = error?.code === 'unknown_action' ? 'unavailableVersion' : 'catalogError';
      if (this.snapshot) this.snapshot.supersededByFailure = true;
    }
  },

  async openAlert(eid) {
    const owner = this.owner, revision = this.revision, scope = this.scope;
    const current = () => !this.pageRetired && this.visible && this.isAccount(owner) && scope === this.scope && revision === this.revision;
    this.alert = null; this.alertMissing = false;
    try {
      if (typeof eid !== 'string' || eid.length > 256) throw Error('Invalid alert');
      const detail = await call('notify.detail', { eventId: eid, expectedUserKey: owner });
      if (!current()) return;
      const n = detail && detail.notification;
      const site = n && this.sites.find(s => s.code === n.market);
      if (!site || n.eventId !== eid || !site.products.some(p => p.partNumber === n.partNumber)
        || !site.stores.some(s => s.storeNumber === n.storeNumber)
        || !plausibleObservation(n.detectedAt, bootstrapNow(this.boot), observationLeadMs(this.boot))) throw Error('Invalid alert target');
      this.applySelection({ market: n.market, partNumber: n.partNumber, storeNumber: n.storeNumber });
      this.alert = { eventId: eid, detectedAt: n.detectedAt };
      this.paint();
      if (this.lastOpened !== owner + '|' + eid) {
        this.lastOpened = owner + '|' + eid;
        call('notify.open', { eventId: eid, expectedUserKey: owner }).catch(() => {});
      }
    } catch (_) {
      if (current()) { this.alertMissing = true; this.paint(); }
    }
  },

  site() { return (this.sites || []).find(site => site.code === this.market); },
  optionsFor(site, lang) {
    const key = site.code + '|' + lang;
    if (!this.optionCache.has(key)) {
      const options = selections(site, lang, this.failedImages);
      options.byId = new Map(options.products.map(row => [row.id, row]));
      this.optionCache.set(key, options);
    }
    return this.optionCache.get(key);
  },
  applySelection(target, preferredProductId, preferredStoreId) {
    if (!this.sites) return;
    const requested = target && this.sites.find(site => site.code === target.market);
    const site = requested || this.site() || this.sites.find(item => item.enabled) || this.sites[0];
    const fromLink = Boolean(requested && (target.partNumber || target.storeNumber));
    const prevKey = this.targetKey();
    if (site.code !== this.market) { this.part = preferredProductId || ''; this.store = preferredStoreId || ''; }
    this.market = site.code;
    const options = this.optionsFor(site, this.lang);
    const matchedProduct = options.byId.get(fromLink ? target.partNumber : this.part);
    const matchedStore = site.stores.find(row => row.storeNumber === (fromLink ? target.storeNumber : this.store));
    this.part = (matchedProduct || options.products.find(p => p.querySupported) || options.products[0])?.id || '';
    this.store = (matchedStore || site.stores[0]).storeNumber;
    if (prevKey !== this.targetKey()) this.clearTarget();
    if (fromLink && (!matchedProduct || !matchedStore)) this.queryError = 'invalid';
  },
  clearTarget() {
    this.scope++;
    this.queryPassPrompt = null;
    this.snapshot = null;
    this.alert = null;
    this.alertMissing = false;
    this.queryError = '';
    this.billing = null;
    this.watchMessage = '';
    this.selectionChanged = false;
    clearTimeout(this.expiryTimer);
  },
  targetKey() { return [this.market, this.part, this.store].join('|'); },
  payload() { return { market: this.market, partNumber: this.selectedProduct?.partNumber || '', storeNumbers: [this.store] }; },
  isAccount(owner = this.owner) { return Boolean(owner && owner === this.owner && owner === currentQuotaOwner()); },
  queryOpen(site, access, publicAccess = true) {
    if (!site) return false;
    if (publicAccess && site.enabled) return true;
    if (!this.accountReady || !this.isAccount() || this.boot?.identity?.userKey !== this.owner) return false;
    const rights = access || regionalAccess(this.boot.membership, null, bootstrapNow(this.boot));
    const markets = rights.tester ? this.boot.regionalQueryPreview : rights.memberQuery && this.boot.regionalMemberQueryMarkets;
    return Array.isArray(markets) && markets.includes(site.code);
  },

  paint() {
    if (this.pageRetired) return;
    const lang = this.lang || 'zh-CN', c = COPY[lang];
    const regionsChanged = this.paintedSites !== this.sites || this.paintedLanguage !== lang;
    const sites = regionsChanged && (this.sites || []).map(site => ({
      code: site.code,
      label: (lang === 'en' && (site.shortNameEn || site.nameEn)) || site.name,
      fullLabel: (lang === 'en' && site.nameEn) || site.name,
    }));
    const labelsChanged = sites && (sites.length !== this.data.sites.length || sites.some((site, i) =>
      site.code !== this.data.sites[i].code || site.label !== this.data.sites[i].label || site.fullLabel !== this.data.sites[i].fullLabel));
    const site = this.site();
    const options = site && this.optionsFor(site, lang);
    const { products = [], stores: allStores = [], areas = [], byId } = options || {};
    this.products = products;
    const currentStore = allStores.find(row => row.id === this.store) || allStores[0] || null;
    const areaIndex = areas.length > 1 && currentStore ? Math.max(0, areas.findIndex(row => row.id === currentStore.areaId)) : 0;
    const area = areas.length > 1 ? areas[areaIndex] || null : null;
    const storesChanged = this.paintedOptions !== options || this.paintedArea !== area;
    if (storesChanged) this.areaStores = area ? allStores.filter(row => row.areaId === area.id) : allStores;
    const stores = this.areaStores || allStores;
    const storeIndex = currentStore ? Math.max(0, stores.findIndex(row => row.id === currentStore.id)) : 0;
    const product = byId?.get(this.part) || null, store = stores[storeIndex] || currentStore;
    const targetChanged = this.selectedProduct !== product || !this.activeChoices;
    if (targetChanged) this.activeChoices = productChoices(products, product, lang);
    this.selectedProduct = product;
    const choices = this.activeChoices;
    const accountReady = this.visible && this.accountReady && this.isAccount();
    const quota = accountReady && (currentQuota(this.owner) || this.boot.quota);
    const now = bootstrapNow(this.boot);
    const access = regionalAccess(accountReady && this.boot.membership, product, now, site?.timeZone, store?.timeZone);
    const directoryReady = Boolean(site && !this.catalogError);
    const queryEnabled = directoryReady && this.queryOpen(site, access) && product?.querySupported === true;
    const launchRestricted = Boolean(accountReady && product?.querySupported && access.launchRestricted);
    const costText = quota && (access.tester ? c.tester : access.member ? c.member : c.cost.replace('{balance}', quota.balance));
    const receipt = accountReady && !launchRestricted && (!this.snapshot?.requiresAccountAccess || this.queryOpen(site, access, directoryReady))
      && receiptView(this.snapshot, store, lang, now, !queryEnabled, observationLeadMs(this.boot));
    const opening = launchRestricted && localTime(access.freeQueryStartsAt, store?.timeZone);
    const launchNotice = launchRestricted ? c.launchGate + (opening ? ' ' + c.unlockAt.replace('{date}', opening.slice(0,10)) : '') : '';
    const showSignin = Boolean(directoryReady && quota && !access.member && !quota.signedInToday);
    const outcome = this.signinOutcome;
    const pending = directoryReady && product?.querySupported && accountReady && operation.hasPending('mq', this.payload(), this.owner);
    const queryPassRequired = Boolean(directoryReady && accountReady && typeof this.boot.membership.active === 'boolean'
      && product?.querySupported && site.enabled === false && site.memberQueryAvailable === true
      && !access.hasRegionalPass && !access.tester && !pending && !this.data.networkOffline);
    const busyHere = this.queryToken && this.queryToken.scope === this.scope;
    const { w, editLanguages, ...watchState } = watch.view(this, site, accountReady && directoryReady, accountReady && directoryReady && access.canWatch);
    const copy = this.data.w && lang === this.data.lang ? {} : { c, w, lang, editLanguages };
    const view = {
      ...copy, ...(labelsChanged ? { sites } : {}), market: this.market || '',
      ...(storesChanged ? { areas, area, stores } : {}), areaIndex,
      ...(targetChanged ? { ...choices, product } : {}), ...(store !== this.paintedStore ? { store } : {}),
      selectionNotice: this.selectionChanged ? c.regionChanged : '',
      categoryIndex: product ? choices.categories.findIndex(row => row.id === product.category) : 0,
      variantIndex: product ? choices.variants.findIndex(row => row.id === product.id) : 0,
      modelIndex: product ? choices.models.indexOf(product.model) : 0,
      colorIndex: product ? choices.colors.findIndex(color => color.id === product.color) : 0,
      storeIndex, enabled: queryEnabled, queryPassRequired, pending: !!pending, loading: !!this.loading,
      catalogError: (this.catalogError === 'catalogError' && site ? c.catalogReadOnly : c[this.catalogError]) || '', accountReady: !!accountReady, accountError: !!this.accountError,
      launchNotice, showSignin, signing: !!this.signinToken,
      signinMessage: accountReady && outcome ? c[outcome.key] : quota && !access.member && quota.signedInToday ? c.signed : '',
      signinPrimary: Boolean(showSignin && !launchRestricted && !pending && quota.balance < 1),
      costText: costText || '', maxCost: quota ? (access.member ? 0 : 1) : null,
      queryLabel: busyHere ? c.checking : this.queryToken ? c.finishingPrevious : pending ? c.resume : c.query, busyHere: !!busyHere,
      canQuery: Boolean(directoryReady && accountReady && !this.queryToken && !this.signinToken && !this.data.networkOffline
        && (pending || (queryEnabled && !launchRestricted && (access.member || quota.balance >= 1)))),
      receipt: receipt || null, queryError: accountReady && (queryEnabled || this.queryError !== 'closed') && c[this.queryError] || '',
      billingText: accountReady && this.billing != null ? (this.billing ? c.charged.replace('{charged}', this.billing) : c.noDebit) : '',
      alertTime: accountReady && this.alert && store ? localTime(this.alert.detectedAt, store.timeZone) : '',
      alertMissing: Boolean(accountReady && this.alertMissing),
      ...watchState,
    };
    this.paintedSites = this.sites;
    this.paintedOptions = options;
    this.paintedStore = store;
    this.paintedArea = area;
    this.paintedLanguage = lang;
    // The selected options are already in the render layer. Send only changed fields over its bridge.
    const patch = {};
    for (const [key, value] of Object.entries(view)) {
      const previous = this.data[key];
      if (previous === value || (Array.isArray(value) && value.length === 0 && Array.isArray(previous) && previous.length === 0)) continue;
      if (key === 'receipt' && previous && value && Object.keys(value).length === Object.keys(previous).length
        && Object.keys(value).every(field => previous[field] === value[field])) continue;
      patch[key] = value;
    }
    if (Object.keys(patch).length) this.setData(patch);
    clearTimeout(this.expiryTimer);
    const nextDay = quota && quota.dayKey ? Date.parse(quota.dayKey + 'T00:00:00+08:00') + 86400000 : NaN;
    const accountBoundary = Math.min(access.nextPlanChange, nextDay > now ? nextDay : Infinity);
    const deadline = Math.min(access.nextLaunchChange, accountBoundary, receipt && !receipt.previous ? Date.parse(this.snapshot.observedAt) + 120001 : Infinity);
    if (this.visible && Number.isFinite(deadline)) {
      this.expiryTimer = setTimeout(() => {
        if (deadline === accountBoundary && bootstrapNow(this.boot) >= deadline) {
          this.signinOutcome = null;
          return this.refresh(false, true);
        }
        this.paint();
      }, Math.min(2147483647, Math.max(1, deadline - now)));
    }
  },
  async onSignin() {
    if (!this.visible || !this.accountReady || !this.isAccount() || !this.data.showSignin
      || this.data.networkOffline || this.queryToken || this.signinToken) return;
    const owner = this.owner, token = {};
    this.signinToken = token;
    this.signinOutcome = null;
    this.paint();
    try {
      const result = await call('quota.signin', { expectedUserKey: owner });
      if (this.signinToken !== token || !this.isAccount(owner)) return;
      if (!result?.quota || !Number.isSafeInteger(result.granted) || result.granted < 0) throw Error('Invalid check-in receipt');
      publishQuota(result.quota, owner);
      const reasons = { already_signed_in: 'signed', daily_cap_reached: 'dailyCap', balance_cap_reached: 'balanceCap' };
      this.signinOutcome = result.granted > 0 ? null : { key: reasons[result.reason] || 'signinUnknown' };
      if (result.granted > 0) confirmTap();
    } catch (error) {
      if (this.signinToken === token && this.isAccount(owner)) {
        const changed = ['signin_account_changed', 'query_account_changed'].includes(error?.code);
        this.signinOutcome = { key: changed ? 'sessionChanged' : 'signinUnknown' };
        if (changed) await this.refresh(false, true);
      }
    } finally {
      if (this.signinToken === token) this.signinToken = null;
      this.paint();
    }
  },
  onProductImageError(event) {
    const image = event.currentTarget.dataset.src;
    if (!image || this.failedImages.has(image)) return;
    this.failedImages.add(image);
    this.optionCache.clear();
    this.paint();
  },
  onInterfaceLanguage(lang) {
    this.lang = lang;
    if (this.optionCache && !this.pageRetired) this.paint();
  },
  onMarket(e) {
    const code = e.currentTarget.dataset.market;
    const destination = this.sites?.find(site => site.code === code);
    if (this.market === code || !destination) return;
    confirmTap();
    const product = this.selectedProduct;
    if (product) this.chosenProducts.set(this.market + '|' + product.category, product.id);
    const previous = this.site()?.products.find(row => (row.partNumber || row.id) === this.part);
    const match = matchRegionalProduct(previous, destination.products);
    this.applySelection({ market: code }, match.id, this.chosenStores.get(code));
    this.selectionChanged = match.exact === false;
    this.rememberMarket();
    this.paint();
  },
  rememberMarket() {
    this.launchTarget = null;
    this.chosenMarket = true;
    writeSession(REGION_KEY, this.market);
  },
  chooseOption(field, id) {
    this.launchTarget = null;
    this.chosenMarket = true;
    this[field] = id;
    if (field === 'store') this.chosenStores.set(this.market, id);
    this.clearTarget();
    this.paint();
  },
  onChoice(e) {
    const { field: key, id } = e.currentTarget.dataset;
    const { product, categories, models, colors, variants, areas, stores } = this.data;
    if (!product || this.pageRetired) return;
    // Buttons carry an option ID, while native pickers report an index.
    const buttons = key === 'category' ? categories : key === 'color' ? colors : null;
    const index = buttons && id !== undefined ? buttons.findIndex(row => row.id === id) : Number(e.detail?.value);
    if (!Number.isInteger(index) || index < 0 || index === this.data[key + 'Index']) return;
    const products = this.products;
    if (key === 'area') {
      const chosenArea = areas && areas[index];
      if (chosenArea?.firstStoreId) {
        confirmTap();
        this.chooseOption('store', chosenArea.firstStoreId);
      }
      return;
    }
    let option;
    if (key === 'category' && categories[index]) {
      // Returning to a category restores only a SKU still present in this
      // region. An old receipt or charge can never travel with a selection.
      this.chosenProducts.set(this.market + '|' + product.category, product.id);
      const category = categories[index].id;
      const remembered = this.chosenProducts.get(this.market + '|' + category);
      const rows = products.filter(row => row.category === category);
      option = rows.find(row => row.id === remembered) || rows.find(row => row.querySupported) || rows[0];
    } else if (key === 'variant') option = variants[index];
    else if (key === 'model' && models[index]) {
      const rows = products.filter(row => row.category === product.category && row.model === models[index]);
      const matches = rows.filter(row => row.color === product.color && row.capacity === product.capacity);
      option = matches.find(row => row.configuration === product.configuration) || matches[0] || rows[0];
    } else if (key === 'color' && colors[index]) {
      const rows = products.filter(row => row.category === product.category && row.model === product.model && row.color === colors[index].id);
      const matches = rows.filter(row => row.capacity === product.capacity);
      option = matches.find(row => row.configuration === product.configuration) || matches[0] || rows[0];
    } else if (key === 'store') option = stores[index];
    const field = key === 'store' ? 'store' : 'part';
    if (option && this[field] !== option.id) {
      if (buttons && id !== undefined) confirmTap();
      this.chooseOption(field, option.id);
    }
  },
  onCapacity(e) {
    const id = e.currentTarget.dataset.id;
    if (id !== this.part && this.data.capacities.some(row => row.id === id)) {
      confirmTap();
      this.chooseOption('part', id);
    }
  },
  onQueryPassInfo() {
    this.paint();
    if (!this.visible || this.pageRetired || !this.data.queryPassRequired || this.queryPassPrompt) return;
    const owner = this.owner, token = {};
    this.queryPassPrompt = token;
    const c = this.data.c;
    language.modal({ title: c.query, content: c.passOnly, confirmText: c.viewPass,
      success: result => {
        if (this.queryPassPrompt !== token) return;
        this.queryPassPrompt = null;
        if (result.confirm && this.visible && !this.pageRetired && this.isAccount(owner)) {
          this.paint();
          if (this.data.queryPassRequired) this.onViewMembership();
        }
      },
      fail: () => { if (this.queryPassPrompt === token) this.queryPassPrompt = null; },
    }, { localizedContent: true });
  },
  async onQuery() {
    const owner = this.owner, site = this.site();
    this.paint();
    if (!this.visible || !site || !this.accountReady || !this.isAccount(owner) || !this.data.canQuery) return;
    if (!this.queryOpen(site) && !operation.hasPending('mq', this.payload(), owner)) return;
    const target = this.payload(), token = { scope: this.scope, visit: this.visit, catalogFailureRevision: this.catalogFailureRevision };
    const currentTarget = () => !this.pageRetired && this.scope === token.scope && this.isAccount(owner);
    const maxCost = this.data.maxCost;
    if (!Number.isSafeInteger(maxCost) || maxCost < 0) return this.refresh(true);
    this.queryToken = token;
    this.queryError = '';
    this.billing = null;
    if (this.snapshot) this.snapshot.supersededByFailure = true;
    this.paint();
    const pending = operation.beginQuery('mq', target, owner, maxCost);
    const queryId = pending.id;
    const queryStartedAt = Date.now();
    try {
      const response = await call('market.pickup', { ...target, queryId, expectedUserKey: owner, maxCost: pending.maxCost });
      if (!response || typeof response.ok !== 'boolean' || response.market !== target.market || response.queryId !== queryId) throw { code: 'bad_response' };
      const responseReason = reasonCode(response.reason);
      const row = Array.isArray(response.results) && response.results.find(item => item && item.market === target.market
        && item.partNumber === target.partNumber && item.storeNumber === target.storeNumbers[0]);
      if ((response.ok || (response.results && response.results.length)) && !row) throw { code: 'bad_response' };
      const rowReason = reasonCode(row && row.reason);
      if (response.replayed !== true) observeServerTime(owner, response.finishedAt || response.queriedAt, Date.now(), queryStartedAt);
      if (responseReason !== 'query_in_progress') operation.finish('mq', queryId, owner);
      if (this.isAccount(owner) && Number.isSafeInteger(response.balance)) publishQueryBalance(response, owner);
      if (!currentTarget()) return;
      if (Number.isSafeInteger(response.charged) && Number.isSafeInteger(response.refunded) && responseReason !== 'query_in_progress') {
        this.billing = Math.max(0, response.charged - response.refunded);
      }
      if (response.ok && row && STOCK_STATES.includes(row.status)
        && plausibleObservation(row.observedAt, bootstrapNow(this.boot), observationLeadMs(this.boot))) {
        this.snapshot = { status: row.status, observedAt: row.observedAt,
          supersededByFailure: Boolean(token.connectionInterrupted || this.data.networkOffline || this.catalogFailureRevision !== token.catalogFailureRevision),
          requiresAccountAccess: !site.enabled && response.replayed !== true };
      } else {
        this.queryError = messageKey(responseReason || rowReason);
        if (responseReason === 'new_product_restricted') this.snapshot = null;
        if (['market_disabled', 'new_product_restricted', 'query_cost_changed'].includes(responseReason)) await this.refresh(true);
      }
    } catch (error) {
      if (!operation.uncertain(error)) operation.finish('mq', queryId, owner, false);
      if (!currentTarget()) return;
      const errCode = reasonCode(error && error.code);
      this.queryError = messageKey(errCode);
      if (errCode === 'new_product_restricted') this.snapshot = null;
      if (['query_account_changed', 'market_disabled', 'new_product_restricted', 'query_cost_changed'].includes(errCode)) await this.refresh(true);
    } finally {
      if (this.queryToken === token) this.queryToken = null;
      this.paint();
      if (currentTarget() && this.visible && typeof wx.nextTick === 'function' && typeof wx.pageScrollTo === 'function') {
        wx.nextTick(() => {
          if (!currentTarget() || !this.visible || token.visit !== this.visit || typeof wx.getWindowInfo !== 'function') return;
          try {
            if (wx.getWindowInfo().windowWidth < 900) wx.pageScrollTo({ selector: '#market-result', duration: 180, fail() {} });
          } catch (_) { /* The receipt is still available in page order. */ }
        });
      }
    }
  },
}));

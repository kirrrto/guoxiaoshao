const languageUI = require('./utils/language');
const cloudConfig = require('./config/cloud');
const { readSharedSelection, readMarketTarget } = require('./utils/share');
const { VERSION } = require('./config/version');
const { reLaunch, getNavigationContext } = require('./utils/navigation');
const { isOnline } = require('./utils/network');

// The shared environment's auth hook can stall on a weak network. Give up after
// this long so pages show a retry instead of waiting forever; the next call retries.
const CLOUD_INIT_TIMEOUT_MS = 10000;

function yieldTurn() {
  // nextTick splits the SDK work into separate script tasks. A microtask is
  // only the fallback for runtimes that do not provide nextTick.
  if (typeof wx.nextTick === 'function') return new Promise(resolve => wx.nextTick(resolve));
  return Promise.resolve();
}

function errorText(detail) {
  try { return String(detail && (detail.stack || detail.errMsg || detail.message) || detail); }
  catch (_) { return 'Runtime error details could not be read'; }
}

function errorContext(app, detail) {
  const context = { version: VERSION, route: '', observedAt: new Date().toISOString(),
    appState: app && app.runtimeVisibility || 'unknown' };
  try {
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
    const page = pages[pages.length - 1];
    // Route only: query strings can contain order or notification identifiers.
    context.route = page && typeof page.route === 'string' ? page.route.split(/[?#]/)[0].slice(0, 120) : '';
  } catch (_) { /* Error collection is best effort. */ }
  // Read only our own state here: asking the native bridge for device details
  // while it is failing can produce another error before it has started.
  try {
    const navigation = getNavigationContext();
    if (navigation) context.navigation = navigation;
  } catch (_) { /* Navigation context must not prevent the original report. */ }
  for (const name of ['errCode', 'errno']) {
    try {
      const value = detail && detail[name];
      if (typeof value === 'number' && Number.isFinite(value)) context[name] = value;
    } catch (_) { /* Some native Error properties are inaccessible. */ }
  }
  return context;
}

// Only known platform timeouts with an entirely SDK-owned stack are downgraded.
// Other runtime failures, unknown frames and app.js itself must remain actionable.
const BASE_LIB_FRAME = /(?:^|[/\\])(?:WACloud|WAServiceMainContext|WAWebview|WAServiceContext|appservice|webview|app-config)\.js:\d+(?::\d+)?\)?\s*$/i;
const APP_FRAME = /(?:^|[/\\(\s])(?:app\.js\b|(?:pages|utils|components|config|custom-tab-bar)[/\\])|miniprogram/i;

function isSdkTimeout(detail, text) {
  if (APP_FRAME.test(text)) return false;
  let errCode;
  let message = '';
  try {
    errCode = Number(detail && detail.errCode);
    if (detail && typeof detail.message === 'string') message = detail.message;
  } catch (_) { /* The stack may still identify the error. */ }
  const knownTimeout = errCode === -601008
    || /(?:^|[^\d])-601008(?!\d)|server-side request timed\s*out/i.test(text + '\n' + message);
  if (!knownTimeout) return false;
  const frames = text.split(/\r?\n/).filter(line => /(?:^\s*at\s|@|\.js:\d+)/.test(line));
  return frames.length > 0 && frames.every(line => BASE_LIB_FRAME.test(line));
}

function detectTheme() {
  try {
    if (typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function' && wx.getAppBaseInfo()?.theme === 'dark') return 'dark';
  } catch (_) {}
  try {
    if (typeof wx !== 'undefined' && typeof wx.getSystemInfoSync === 'function' && wx.getSystemInfoSync()?.theme === 'dark') return 'dark';
  } catch (_) {}
  return 'light';
}

App({
  globalData: {
    cloud: null,
    cloudError: null,
    bootstrap: null,
    catalog: null,
    pendingFollow: null,
    pendingSharedTarget: null,
    pendingMarketTarget: null,
    pendingAlert: null,
    handledAlerts: [],
    singlePage: false,
    lastQuery: null,
    themeMode: 'light',
  },

  onLaunch(options) {
    this.runtimeVisibility = 'launching';
    this.globalData.themeMode = detectTheme();
    // Opened from a Moments share (scene 1154): a preview without cloud access.
    this.globalData.singlePage = Boolean(options && options.scene === 1154);
    this.captureAlert(options);
    this.captureSharedTarget(options);
    this.prepareEntryCloud(options, { prewarm: true });
    this.watchForUpdate();
  },

  /** An old shared link may name a page that no longer exists: open the home tab instead. */
  onPageNotFound() {
    reLaunch({ url: '/pages/query/index' });
  },

  // Users can change "总是保持以上选择" in WeChat settings while the app is hidden.
  onShow(options) {
    languageUI.refreshDeviceLanguage();
    this.globalData.themeMode = detectTheme();
    this.runtimeVisibility = 'foreground';
    // A warm entry from the Moments preview must regain normal cloud access.
    // Do not infer a transition from missing options (ordinary native returns).
    if (this.globalData.singlePage && options && Number.isInteger(options.scene) && options.scene !== 1154) {
      this.globalData.singlePage = false;
      this.prepareEntryCloud(options);
    }
    this.captureAlert(options); this.captureSharedTarget(options); this.refreshConsentLater();
  },

  onHide() { this.runtimeVisibility = 'background'; },

  prepareEntryCloud(options, { prewarm = false } = {}) {
    const path = (options?.path || 'pages/query/index').replace(/^\//, '');
    // The guide renders from the bundled catalog. Its first later business
    // action can establish a connection through the usual API client.
    if (this.globalData.singlePage || path === 'pages/guide/index' || !isOnline()) return;
    this.cloudReady = this.ensureCloud();
    this.cloudReady.catch(() => {});
    // Only prefetch data used by this landing page. Deadline and reminder-test
    // detail calls return their own authenticated account and need no catalog.
    const needsCatalog = ['pages/query/index', 'pages/follow/index', 'pages/history/index'].includes(path);
    const needsAccount = needsCatalog || ['pages/markets/index', 'pages/mine/index', 'pages/notice-board/index'].includes(path);
    if (prewarm && needsAccount) {
      this.cloudReady.then(cloud => {
        if (cloud && typeof cloud.callPreviewAction === 'function' && !this.globalData.singlePage) {
          const store = require('./utils/store');
          store.getBootstrap().catch(() => {});
          if (needsCatalog) store.getCatalog().catch(() => {});
          if (path === 'pages/query/index' && typeof wx.getStorage === 'function') {
            // Query.onLoad joins these reads. Other destinations don't need
            // the last local selection or the previous account's receipt.
            const { readSession, QUERY_SELECTION_KEY, QUERY_RESULT_KEY } = require('./utils/session');
            const { localKey } = require('./utils/local-key');
            readSession(localKey(QUERY_SELECTION_KEY));
            readSession(localKey(QUERY_RESULT_KEY));
          }
        }
      }, () => {});
    }
  },

  // Android WebView may not re-evaluate prefers-color-scheme media queries when
  // the system theme changes. Force every live page to re-render so CSS picks up
  // the new theme without requiring a mini-program restart.
  onThemeChange(res) {
    const mode = res && res.theme === 'dark' ? 'dark' : 'light';
    this.globalData.themeMode = mode;
    const pages = getCurrentPages();
    for (const page of pages) {
      if (page && typeof page.setData === 'function') {
        page.setData({ _themeMode: mode });
      }
    }
  },

  refreshConsentLater() {
    if (this.consentRefreshScheduled) return;
    this.consentRefreshScheduled = true;
    const refresh = () => {
      this.consentRefreshScheduled = false;
      // The reminder module also imports the product catalog. Defer loading it
      // until after the current render task instead of making App pay for it.
      require('./utils/reminder-credits').refreshConsentSetting();
    };
    if (typeof wx.nextTick === 'function') wx.nextTick(refresh);
    else refresh();
  },

  /** Existing tab pages receive warm launch parameters through App.onShow. */
  captureSharedTarget(options) {
    if (options && typeof options.path === 'string' && options.path.replace(/^\//, '') === 'pages/markets/index') {
      if (options.query && (options.query.eid || options.query.market)) this.globalData.pendingMarketTarget = readMarketTarget(options.query);
      return;
    }
    if (!options || (options.path && (typeof options.path !== 'string' || options.path.replace(/^\//, '') !== 'pages/query/index'))) return;
    const target = readSharedSelection(options.query);
    if (target) this.globalData.pendingSharedTarget = target;
  },

  /** A restock message opens pages/follow/index?eid=…; the follow page shows that alert once. */
  captureAlert(options) {
    if (options && options.path && (typeof options.path !== 'string' || options.path.replace(/^\//, '') !== 'pages/follow/index')) return;
    if (options && options.query && options.query.market && options.query.market !== 'CN') return;
    const raw = options && options.query && options.query.eid;
    if (typeof raw !== 'string' || !raw) return;
    let eventId = raw;
    try { eventId = decodeURIComponent(raw); } catch (e) { /* already decoded */ }
    // These documented scenes indicate entry from a subscription message.
    // A prior successful display must not permanently disable the message link;
    // ordinary resume/page onLoad options still keep the handled-event guard.
    const messageEntry = options && [1014, 1107].includes(options.scene);
    if (messageEntry || !this.globalData.handledAlerts.includes(eventId)) this.globalData.pendingAlert = eventId;
  },

  /** A newly released package downloads in the background; offer a restart instead of running the old one. */
  watchForUpdate() {
    // Some clients expose the factory but return no manager (older libs, previews).
    if (typeof wx.getUpdateManager !== 'function') return;
    let manager = null;
    try { manager = wx.getUpdateManager(); } catch (e) { return; }
    if (!manager || typeof manager.onUpdateReady !== 'function') return;
    manager.onUpdateReady(() => {
      languageUI.modal({
        title: '发现新版本',
        content: '新版本已下载完成，重启小程序即可使用。',
        confirmText: '立即重启',
        success: result => { if (result.confirm && typeof manager.applyUpdate === 'function') manager.applyUpdate(); },
      });
    });
  },

  // Both runtime hooks may receive a cloud SDK timeout. Keep those warnings in
  // our realtime log; this does not change the platform's own error collection.
  onError(message) { this.reportError('error', message); },
  onUnhandledRejection(event) {
    this.reportError('unhandledrejection', event && event.reason);
  },
  reportError(kind, detail) {
    // A native logger may itself report an error through this hook. Do not
    // recursively invoke it until the JavaScript call stack is exhausted.
    if (this.reportingError) return;
    this.reportingError = true;
    try { this.writeError(kind, detail); }
    finally { this.reportingError = false; }
  },
  writeError(kind, detail) {
    const text = errorText(detail);
    if (isSdkTimeout(detail, text)) {
      try {
        const log = typeof wx.getRealtimeLogManager === 'function' ? wx.getRealtimeLogManager() : null;
        if (log && typeof log.warn === 'function') log.warn('[gxs] sdk_timeout', { kind, detail: text.slice(0, 500), ...errorContext(this, detail) });
      } catch (e) { /* Diagnostics must never raise another error. */ }
      return;
    }
    try {
      const log = typeof wx.getRealtimeLogManager === 'function' ? wx.getRealtimeLogManager() : null;
      if (log && typeof log.error === 'function') log.error(`[gxs] ${kind}`, text.slice(0, 2000), errorContext(this, detail));
    } catch (e) { /* Reporting must never raise another error. */ }
    try { console.error(`[gxs] ${kind}`, text.slice(0, 2000)); }
    catch (_) { /* An unavailable native logger cannot throw from onError. */ }
  },

  ensureCloud() {
    if (this.globalData.cloud) return Promise.resolve(this.globalData.cloud);
    if (this.cloudInitPromise) return this.cloudInitPromise;
    const generation = this.cloudInitGeneration = (this.cloudInitGeneration || 0) + 1;
    // Cloud construction/auth can do synchronous SDK work before init returns
    // its promise. Let the initial page render task finish before paying that
    // cost. Every page still shares this same connection and retry deadline.
    const init = typeof wx.nextTick === 'function'
      ? new Promise(resolve => wx.nextTick(resolve)).then(() => this.initCloud(generation))
      : this.initCloud(generation);
    // A late success still stores the cloud for the next call (initCloud sets it).
    const pending = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (generation === this.cloudInitGeneration) this.globalData.cloudError = '连接云环境超时，请检查网络后重试';
        // The bridge may still finish the original authentication. A local
        // deadline must not automatically open another connection underneath it.
        const error = new Error('cloud_init_timeout');
        error.localDeadline = true;
        reject(error);
      }, CLOUD_INIT_TIMEOUT_MS);
      init.then(cloud => { clearTimeout(timer); resolve(cloud); }, error => { clearTimeout(timer); reject(error); });
    });
    this.cloudInitPromise = pending;
    pending.then(() => { if (this.cloudInitPromise === pending) this.cloudInitPromise = null; }, () => {
      if (this.cloudInitPromise === pending) this.cloudInitPromise = null;
    });
    this.cloudReady = pending;
    return pending;
  },

  /**
   * Consumer releases connect directly to the personal HTTPS server. Only the
   * resource owner's console and explicit legacy builds use CloudBase.
   */
  async initCloud(generation) {
    const previewSettings = require('./config/preview-server');
    if (previewSettings.enabled || previewSettings.developerTunnel) {
      const { miniProgramInfo, originForPreview, createPreviewTransport } = require('./utils/preview-server');
      const info = miniProgramInfo(wx);
      const origin = originForPreview(previewSettings, wx, info);
      if (origin) {
        if (generation !== this.cloudInitGeneration) return this.globalData.cloud;
        this.globalData.cloudError = null;
        const transport = createPreviewTransport(wx, origin, Date.now);
        this.globalData.cloud = transport;
        // prepareEntryCloud starts account and catalog reads together on landing
        // pages that need them. Public-only actions never require a login.
        return transport;
      }
      if (previewSettings.enabled && previewSettings.allowRelease === true) {
        if (info && info.appId === cloudConfig.resourceAppid) return this.initWxCloud(generation, info.appId);
        const msg = '独立云服务器连接未就绪（https://flowermean.com），请重新打开小程序后再试';
        if (generation === this.cloudInitGeneration) this.globalData.cloudError = msg;
        throw new Error(msg);
      }
    }
    return this.initWxCloud(generation);
  },

  async initWxCloud(generation, knownAppid) {
    if (!wx.cloud) {
      this.globalData.cloudError = '请使用 2.23.0 或以上的基础库';
      throw new Error(this.globalData.cloudError);
    }
    // Account lookup, SDK construction and init each resume on their own turn
    // when the client can schedule one. One synchronous slice over about 50ms
    // is reported as a long script task.
    if (typeof wx.nextTick === 'function') await yieldTurn();
    if (generation !== this.cloudInitGeneration) return this.globalData.cloud;
    const account = !knownAppid && wx.getAccountInfoSync ? wx.getAccountInfoSync() : null;
    const selfAppid = knownAppid || (account && account.miniProgram && account.miniProgram.appId);
    if (typeof wx.nextTick === 'function') await yieldTurn();
    if (generation !== this.cloudInitGeneration) return this.globalData.cloud;
    try {
      let cloud;
      if (selfAppid && selfAppid === cloudConfig.resourceAppid) {
        await wx.cloud.init({ env: cloudConfig.resourceEnv, traceUser: true });
        cloud = wx.cloud;
      } else {
        cloud = new wx.cloud.Cloud({ resourceAppid: cloudConfig.resourceAppid, resourceEnv: cloudConfig.resourceEnv });
        if (typeof wx.nextTick === 'function') await yieldTurn();
        if (generation !== this.cloudInitGeneration) return this.globalData.cloud;
        await cloud.init();
      }
      // A timed-out init can finish after its replacement. Only the newest
      // attempt may publish state; a late success without a replacement is useful.
      if (generation === this.cloudInitGeneration) {
        this.globalData.cloud = cloud;
        this.globalData.cloudError = null;
      }
      return cloud;
    } catch (error) {
      if (generation === this.cloudInitGeneration) this.globalData.cloudError = (error && (error.errMsg || error.message)) || String(error);
      if (!isSdkTimeout(error, errorText(error))) console.error('[gxs] cloud init failed', error);
      throw error;
    }
  },
});

const { consumerAppid } = require('../config/cloud');

const STORAGE_KEY_PREFIX = 'gxs_https_session_v1:';
const PUBLIC_ACTIONS = new Set(['system.ping', 'catalog.get', 'market.catalog']);

function originForPreview(config, platform) {
  if (!config || (!config.developerTunnel && config.enabled !== true)) return null;
  let info;
  try { info = platform.getAccountInfoSync().miniProgram; } catch (_) { return null; }
  const isDevtools = (() => {
    try { return Boolean(platform && typeof platform.getDeviceInfo === 'function' && platform.getDeviceInfo().platform === 'devtools'); }
    catch (_) { return false; }
  })();
  const envVersion = info && (info.envVersion || (isDevtools ? 'develop' : ''));
  const allowedEnvs = config.allowRelease === true ? ['develop', 'trial', 'release'] : ['develop', 'trial'];
  if (!info || info.appId !== consumerAppid || !allowedEnvs.includes(envVersion)) return null;
  if (config.developerTunnel && envVersion === 'develop') {
    if (isDevtools) return 'http://127.0.0.1:19458';
  }
  if (config.enabled !== true) return null;
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(config.origin)) {
    throw new Error('独立服务器需要使用固定的 HTTPS 域名');
  }
  return config.origin;
}

function timeoutError() {
  const error = new Error('preview request timeout');
  error.localDeadline = true;
  return error;
}

function nativeCall(start, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (timeoutMs < 1) { reject(timeoutError()); return; }
    let settled = false, task;
    function finish(callback, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    }
    const timer = setTimeout(() => {
      finish(reject, timeoutError());
      if (task && typeof task.abort === 'function') task.abort();
    }, timeoutMs);
    try {
      task = start({
        success: value => finish(resolve, value),
        fail: err => {
          const msg = (err && err.errMsg) || 'network request failed';
          finish(reject, Object.assign(new Error(msg), { errMsg: err && err.errMsg }));
        },
      });
    } catch (_) { finish(reject, new Error('network request failed')); }
  });
}

function isDomainNotConfiguredError(error) {
  const text = String((error && (error.errMsg || error.message)) || '');
  return /url not in domain list|not in domain list|不在.*合法域名/i.test(text);
}

function domainNotConfiguredError(error) {
  return Object.assign(
    new Error('当前小程序尚未完成服务器合法域名配置（flowermean.com）'),
    { code: 'request_domain_not_configured', errMsg: error && error.errMsg ? error.errMsg : (error && error.message) || '' }
  );
}

function createPreviewTransport(wx, origin, now = Date.now, options = {}) {
  const storageKey = STORAGE_KEY_PREFIX + origin;
  let session = loadStoredSession(), loggingIn;
  const loginOrigin = origin === 'http://127.0.0.1:19458' ? 'http://127.0.0.1:19457' : origin;

  function validSession(candidate, minTtlMs = 5000) {
    return Boolean(
      candidate && typeof candidate.token === 'string' && candidate.token
      && Number.isSafeInteger(candidate.expiresAt)
      && now() + Math.max(5000, minTtlMs) < candidate.expiresAt
    );
  }

  function loadStoredSession() {
    if (!wx || typeof wx.getStorageSync !== 'function') return null;
    try {
      const stored = wx.getStorageSync(storageKey);
      return validSession(stored) ? { token: stored.token, expiresAt: stored.expiresAt } : null;
    } catch (_) { return null; }
  }

  function persistSession(next) {
    if (!wx || typeof wx.setStorageSync !== 'function') return;
    try { wx.setStorageSync(storageKey, { token: next.token, expiresAt: next.expiresAt }); }
    catch (_) { /* Storage write failure stays non-fatal; in-memory session remains active. */ }
  }

  function clearStoredSession() {
    if (!wx || typeof wx.removeStorageSync !== 'function') return;
    try { wx.removeStorageSync(storageKey); }
    catch (_) { /* Ignore missing or locked storage. */ }
  }

  function clearSession() {
    session = null;
    clearStoredSession();
  }

  function post(route, data, token, limit) {
    const header = { 'Content-Type': 'application/json' };
    if (token) header.Authorization = 'Bearer ' + token;
    if (route === '/action') header['X-Gxs-Client-Transport'] = 'direct-v2';
    return nativeCall(callbacks => wx.request({
      url: (route === '/login' ? loginOrigin : origin) + '/api/guoxiaoshao' + route,
      method: 'POST',
      data,
      header,
      timeout: limit,
      ...callbacks,
    }), limit);
  }

  async function exchange() {
    const login = await nativeCall(callbacks => wx.login({ timeout: 6500, ...callbacks }), 6500);
    if (!login || typeof login.code !== 'string' || !login.code) throw new Error('微信登录没有返回有效凭证');
    const started = now();
    const res = await post('/login', { code: login.code }, null, 8000);
    const body = res.data;
    if (res.statusCode !== 200 || !body || typeof body.accessToken !== 'string' || !body.accessToken ||
        body.tokenType !== 'Bearer' || !Number.isSafeInteger(body.expiresIn) || body.expiresIn <= 0) {
      throw new Error('微信登录状态确认未完成，请稍后重试');
    }
    return { token: body.accessToken, expiresAt: started + body.expiresIn * 1000 };
  }

  async function ensureSession({ minTtlMs = 5000 } = {}) {
    if (validSession(session, minTtlMs)) return session;
    if (session && !validSession(session, minTtlMs)) clearSession();
    if (!loggingIn) {
      loggingIn = exchange().then(result => {
        session = result;
        persistSession(result);
        return result;
      });
      const done = () => { loggingIn = null; };
      loggingIn.then(done, done);
    }
    return loggingIn;
  }

  async function callPreviewAction(data, timeoutMs, retryRead) {
    try {
      const deadline = now() + timeoutMs;
      const isPublic = Boolean(data && PUBLIC_ACTIONS.has(data.action) && options.authenticatePublicActions !== true);
      for (let attempt = 0; attempt < 2; attempt++) {
        const used = isPublic && attempt === 0 ? null : await ensureSession();
        const remaining = deadline - now();
        if (remaining < 1) throw timeoutError();
        const res = await post('/action', data, used && used.token, remaining);
        if (res.statusCode === 401) {
          if (session === used) clearSession();
          if (retryRead && attempt === 0 && now() < deadline) continue;
          return { result: { ok: false, error: { code: 'unauthorized', message: '微信登录已过期，请重试' } } };
        }
        if (res.data && typeof res.data.ok === 'boolean' && (res.statusCode === 200 || !res.data.ok)) {
          return { result: res.data };
        }
        return { result: { ok: false, error: { code: 'preview_service_unavailable', message: '服务暂时无法处理该请求，请稍后重试' } } };
      }
      throw new Error('登录会话校验未完成，请重试');
    } catch (error) {
      if (isDomainNotConfiguredError(error)) throw domainNotConfiguredError(error);
      throw error;
    }
  }

  return { callPreviewAction, ensureSession, clearSession };
}

module.exports = { originForPreview, createPreviewTransport, isDomainNotConfiguredError, STORAGE_KEY_PREFIX, PUBLIC_ACTIONS };

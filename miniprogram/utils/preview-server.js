const { consumerAppid } = require('../config/cloud');

const STORAGE_KEY_PREFIX = 'gxs_https_session_v1:';
const PUBLIC_ACTIONS = new Set(['system.ping', 'catalog.get', 'market.catalog']);

function miniProgramInfo(platform) {
  try { return platform.getAccountInfoSync().miniProgram || null; } catch (_) { return null; }
}

function originForPreview(config, platform, info = miniProgramInfo(platform)) {
  if (!config || (!config.developerTunnel && config.enabled !== true)) return null;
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
  let session = null, loggingIn, pinnedCheckout = null;
  let restorePending = true;
  let generation = 0, loginRetryAt = 0;
  const loginOrigin = origin === 'http://127.0.0.1:19458' ? 'http://127.0.0.1:19457' : origin;

  function validSession(candidate, minTtlMs = 5000) {
    return Boolean(
      candidate && typeof candidate.token === 'string' && candidate.token
      && Number.isSafeInteger(candidate.expiresAt)
      && now() + Math.max(5000, minTtlMs) < candidate.expiresAt
    );
  }

  async function restoreOrLogin(expected, minTtlMs) {
    if (restorePending) {
      restorePending = false;
      let stored;
      try {
        // The storage bridge can stall. Only the first private request waits
        // for this lookup, and concurrent requests share its eventual login.
        if (typeof wx.getStorage === 'function') {
          const result = await nativeCall(callbacks => wx.getStorage({ key: storageKey, ...callbacks }), 120);
          stored = result.data;
        } else if (typeof wx.getStorageSync === 'function') {
          stored = wx.getStorageSync(storageKey);
        }
      } catch (_) { /* A cache miss or lost callback falls through to login. */ }
      assertCurrent(expected);
      if (validSession(stored, minTtlMs)) {
        session = { token: stored.token, expiresAt: stored.expiresAt };
        return session;
      }
    }
    const result = await exchange(expected);
    assertCurrent(expected);
    session = result;
    persistSession(result);
    return result;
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
    generation++;
    loggingIn = null;
    restorePending = false;
    pinnedCheckout = null;
    session = null;
    clearStoredSession();
  }

  function post(route, data, token, limit) {
    const header = { 'Content-Type': 'application/json' };
    if (token) header.Authorization = 'Bearer ' + token;
    if (route === '/action') header['X-Gxs-Client-Transport'] = 'direct-v2';
    const target = route === '/login' ? loginOrigin : origin;
    return nativeCall(callbacks => wx.request({
      url: target + '/api/guoxiaoshao' + route,
      enableHttp2: target.startsWith('https://'),
      method: 'POST',
      data,
      header,
      timeout: limit,
      ...callbacks,
    }), limit);
  }

  function assertCurrent(expected) {
    if (generation !== expected) {
      throw Object.assign(new Error('账号已变化，请下拉刷新后再查询。'), { code: 'query_account_changed' });
    }
  }

  function loginLimited() {
    return Object.assign(new Error('登录请求较多，请稍后重试。'), {
      code: 'rate_limited',
      details: { retryAt: loginRetryAt, retryAfterSeconds: Math.max(0, Math.ceil((loginRetryAt - now()) / 1000)) },
    });
  }

  async function exchange(expected) {
    const login = await nativeCall(callbacks => wx.login({ timeout: 6500, ...callbacks }), 6500);
    assertCurrent(expected);
    if (!login || typeof login.code !== 'string' || !login.code) throw new Error('微信登录没有返回有效凭证');
    const started = now();
    const res = await post('/login', { code: login.code }, null, 8000);
    assertCurrent(expected);
    if (res.statusCode === 429) {
      const headers = res.header || {};
      const key = Object.keys(headers).find(name => name.toLowerCase() === 'retry-after');
      const value = String(key ? headers[key] : '').trim();
      const current = now();
      const until = /^\d+$/.test(value) ? current + Number(value) * 1000 : Date.parse(value);
      loginRetryAt = Number.isSafeInteger(until) && until > current ? until : current + 5000;
      throw loginLimited();
    }
    const body = res.data;
    if (res.statusCode !== 200 || !body || typeof body.accessToken !== 'string' || !body.accessToken ||
        body.tokenType !== 'Bearer' || !Number.isSafeInteger(body.expiresIn) || body.expiresIn <= 0) {
      throw new Error('微信登录状态确认未完成，请稍后重试');
    }
    return { token: body.accessToken, expiresAt: started + body.expiresIn * 1000 };
  }

  async function ensureSession({ minTtlMs = 5000, pinForMs = 0 } = {}) {
    const expected = generation;
    const maybePin = target => {
      assertCurrent(expected);
      if (pinForMs > 0 && target) pinnedCheckout = { session: target, until: now() + pinForMs };
      return target;
    };
    if (pinForMs <= 0 && minTtlMs <= 5000 && pinnedCheckout && now() < pinnedCheckout.until && validSession(pinnedCheckout.session, 5000)) {
      return pinnedCheckout.session;
    }
    if (validSession(session, minTtlMs)) return maybePin(session);
    if (loggingIn) {
      const inflight = await loggingIn;
      assertCurrent(expected);
      if (validSession(inflight, minTtlMs)) return maybePin(inflight);
    }
    if (now() < loginRetryAt) throw loginLimited();
    if (!loggingIn) {
      const pending = restoreOrLogin(expected, minTtlMs);
      loggingIn = pending;
      const done = () => { if (loggingIn === pending) loggingIn = null; };
      pending.then(done, done);
    }
    return maybePin(await loggingIn);
  }

  async function callPreviewAction(data, timeoutMs, retryRead) {
    const isCreateOrder = Boolean(data && data.action === 'member.createOrder');
    try {
      const expected = generation;
      const deadline = now() + timeoutMs;
      const isPublic = Boolean(data && PUBLIC_ACTIONS.has(data.action) && options.authenticatePublicActions !== true);
      for (let attempt = 0; attempt < 2; attempt++) {
        const usePinned = isCreateOrder && attempt === 0 && pinnedCheckout && now() < pinnedCheckout.until && validSession(pinnedCheckout.session, 1000);
        const used = isPublic && attempt === 0 ? null : (usePinned ? pinnedCheckout.session : await ensureSession());
        assertCurrent(expected);
        const remaining = deadline - now();
        if (remaining < 1) throw timeoutError();
        const res = await post('/action', data, used && used.token, remaining);
        assertCurrent(expected);
        if (res.statusCode === 401) {
          if (used && session === used) { session = null; clearStoredSession(); }
          if (retryRead && attempt === 0 && now() < deadline && !(pinnedCheckout && now() < pinnedCheckout.until)) continue;
          return { result: { ok: false, error: { code: 'unauthorized', message: '微信登录已过期，请重试' } } };
        }
        const { statusCode, data: body } = res;
        const success = statusCode === 200 && body && body.ok === true && Object.prototype.hasOwnProperty.call(body, 'data');
        // The action handler sends business refusals with HTTP 200 as well.
        const refusal = statusCode === 200 && body && body.ok === false && body.error
          && typeof body.error.code === 'string' && body.error.code.trim();
        if (success || refusal) return { result: body };
        // The gateway may have lost the response after the upstream write committed.
        return { result: { ok: false, error: { code: 'bad_response', message: '服务返回格式异常' } } };
      }
      throw new Error('登录会话校验未完成，请重试');
    } catch (error) {
      if (isDomainNotConfiguredError(error)) throw domainNotConfiguredError(error);
      throw error;
    } finally {
      if (isCreateOrder) pinnedCheckout = null;
    }
  }

  return { callPreviewAction, ensureSession, clearSession };
}

module.exports = { miniProgramInfo, originForPreview, createPreviewTransport, isDomainNotConfiguredError, STORAGE_KEY_PREFIX, PUBLIC_ACTIONS };

const { consumerAppid } = require('../config/cloud');

function originForPreview(config, platform) {
  if (!config || (!config.developerTunnel && config.enabled !== true)) return null;
  let info;
  try { info = platform.getAccountInfoSync().miniProgram; } catch (_) { return null; }
  const allowedEnvs = config.allowRelease === true ? ['develop', 'trial', 'release'] : ['develop', 'trial'];
  if (!info || info.appId !== consumerAppid || !allowedEnvs.includes(info.envVersion)) return null;
  if (config.developerTunnel && info.envVersion === 'develop') {
    try {
      if (platform.getDeviceInfo().platform === 'devtools') return 'http://127.0.0.1:19458';
    } catch (_) { /* Other runtimes use their configured HTTPS connection. */ }
  }
  if (config.enabled !== true) return null;
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(config.origin)) {
    throw new Error('体验服务器需要使用固定的 HTTPS 域名');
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

function createPreviewTransport(wx, origin, now = Date.now, options = {}) {
  let session, loggingIn, fallbackCloudClient, fallbackPending;
  const loginOrigin = origin === 'http://127.0.0.1:19458' ? 'http://127.0.0.1:19457' : origin;
  function post(route, data, token, limit) {
    const header = { 'Content-Type': 'application/json' };
    if (token) header.Authorization = 'Bearer ' + token;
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
      throw new Error('体验服务器微信登录失败，请稍后重试');
    }
    return { token: body.accessToken, expiresAt: started + body.expiresIn * 1000 };
  }

  async function currentSession() {
    if (session && now() + 5000 < session.expiresAt) return session;
    if (!loggingIn) {
      loggingIn = exchange().then(result => { session = result; return result; });
      const done = () => { loggingIn = null; };
      loggingIn.then(done, done);
    }
    return loggingIn;
  }

  async function resolveFallbackCloud() {
    if (fallbackCloudClient) return fallbackCloudClient;
    if (typeof options.fallbackCloud !== 'function') return null;
    if (!fallbackPending) {
      fallbackPending = Promise.resolve(options.fallbackCloud()).then(client => {
        if (client && typeof client.callFunction === 'function') fallbackCloudClient = client;
        return fallbackCloudClient || null;
      }).finally(() => { fallbackPending = null; });
    }
    return fallbackPending;
  }

  async function callPreviewAction(data, timeoutMs, retryRead) {
    if (fallbackCloudClient) {
      return fallbackCloudClient.callFunction({ name: options.apiFunction || 'gxs_api', data });
    }
    try {
      const deadline = now() + timeoutMs;
      for (let attempt = 0; attempt < 2; attempt++) {
        const used = await currentSession();
        const remaining = deadline - now();
        if (remaining < 1) throw timeoutError();
        const res = await post('/action', data, used.token, remaining);
        if (res.statusCode === 401) {
          if (session === used) session = null;
          if (retryRead && attempt === 0 && now() < deadline) continue;
          return { result: { ok: false, error: { code: 'unauthorized', message: '微信登录已过期，请重试' } } };
        }
        if (res.data && typeof res.data.ok === 'boolean' && (res.statusCode === 200 || !res.data.ok)) {
          return { result: res.data };
        }
        return { result: { ok: false, error: { code: 'preview_service_unavailable', message: '体验服务器暂时无法处理这个操作' } } };
      }
      throw new Error('体验服务器未能验证会话');
    } catch (error) {
      if (isDomainNotConfiguredError(error)) {
        const cloud = await resolveFallbackCloud();
        if (cloud) {
          return cloud.callFunction({ name: options.apiFunction || 'gxs_api', data });
        }
      }
      throw error;
    }
  }
  return { callPreviewAction };
}

module.exports = { originForPreview, createPreviewTransport, isDomainNotConfiguredError };

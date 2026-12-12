const languageUI = require('./language');
const cloudConfig = require('../config/cloud');
const { isOnline } = require('./network');

class ApiError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.code = code;
    this.details = details || null;
  }
}

// Reads that are safe to repeat: a dropped connection retries once before the page sees it.
const RETRYABLE_READS = new Set(['system.ping', 'user.bootstrap', 'catalog.get', 'market.catalog', 'market.follows', 'follow.list', 'deadline.list', 'notify.list', 'notify.detail', 'member.status', 'member.checkOrder', 'notificationTest.status', 'query.alternatives', 'query.recovery', 'history.page']);
const RETRY_DELAY_MS = 800;
// A platform request can lose both callbacks. Without our own deadline every
// caller shares a permanently pending account/catalog promise, including Retry.
// Reads can recover quickly; writes allow the deployed 30 s function to finish
// and remain uncertain on timeout so their existing operation ID is retained.
const READ_TIMEOUT_MS = 12000;
const WRITE_TIMEOUT_MS = 35000;
const pendingReads = new Map();
let readGeneration = 0;

function resetPendingReads() { readGeneration++; pendingReads.clear(); }

function newClientTraceId() {
  const word = () => Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
  return word() + word();
}

function callWithDeadline(cloud, action, payload, clientTraceId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error('cloud.callFunction timeout');
      // The native request is still running. Starting a second request here
      // doubles server load and makes a slow connection wait for 24.8 seconds.
      error.localDeadline = true;
      reject(error);
    }, timeoutMs);
    let request;
    try {
      const data = { action, payload, clientTraceId };
      const safeRead = RETRYABLE_READS.has(action);
      request = typeof cloud.callPreviewAction === 'function'
        ? cloud.callPreviewAction(data, timeoutMs, safeRead)
        : cloud.callFunction({ name: cloudConfig.apiFunction, data });
    }
    catch (error) { clearTimeout(timer); reject(error); return; }
    Promise.resolve(request)
      .then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/** Call one gxs_api action. Resolves with `data`; rejects with ApiError. */
function call(action, payload = {}) {
  if (!RETRYABLE_READS.has(action)) return callWithRetry(action, payload);
  const key = `${action}|${JSON.stringify(payload)}`;
  if (pendingReads.has(key)) return pendingReads.get(key);
  const pending = callWithRetry(action, payload);
  pendingReads.set(key, pending);
  const release = () => { if (pendingReads.get(key) === pending) pendingReads.delete(key); };
  pending.then(release, release);
  return pending;
}

async function callWithRetry(action, payload) {
  const generation = readGeneration;
  try {
    return await callOnce(action, payload, 1);
  } catch (error) {
    if (!RETRYABLE_READS.has(action) || !error || !error.retryable || generation !== readGeneration) throw error;
    // A native timeout may arrive just before our JS timer. A retry shares
    // the first attempt's budget, including time spent backing off.
    const deadline = Date.now() + READ_TIMEOUT_MS - error.details.durationMs;
    if (Date.now() + RETRY_DELAY_MS >= deadline) throw error;
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
    if (generation !== readGeneration || Date.now() >= deadline) throw error;
    return callOnce(action, payload, 2, { generation, error, deadline });
  }
}

async function callOnce(action, payload, attempt, retry) {
  const app = getApp();
  if (app.globalData && app.globalData.singlePage) throw new ApiError('single_page_mode', '朋友圈中只能预览。点击屏幕下方「前往小程序」即可查询和关注。');
  if (!isOnline()) throw new ApiError('offline', '当前网络已断开，请联网后重试。');
  let startedAt = Date.now();
  let cloud;
  try {
    cloud = await (app.ensureCloud ? app.ensureCloud() : app.cloudReady);
    if (!cloud || (typeof cloud.callFunction !== 'function' && typeof cloud.callPreviewAction !== 'function')) throw Error('云服务连接尚未就绪，请重试');
  } catch (error) {
    const reason = app.globalData.cloudError || errorMessage(error);
    throw transportError('cloud_init_failed', /超时|timeout|timed\s*out|network|request:fail/i.test(reason) ? '网络不太稳定，暂时连不上服务，请检查网络后重试' : `云环境初始化失败：${reason}`,
      error, { action, phase: 'cloud_init', attempt, startedAt });
  }
  if (retry && retry.generation !== readGeneration) throw retry.error;
  // A different tab can verify another account while shared-cloud setup is
  // pending. The server checks the same owner against the actual WX context.
  if (['user.updateSettings', 'follow.upsert', 'member.redeemCode'].includes(action) && payload.expectedUserKey && !require('./store').quotaAccountMatches(payload.expectedUserKey)) {
    throw new ApiError('account_changed', '账户已变化，请刷新后重试');
  }
  if ((action === 'query.pickup' || action === 'quota.signin' || action === 'history.list' || action.startsWith('market.') || action === 'notify.detail' || action === 'notify.open') && payload.expectedUserKey
    && !require('./store').quotaAccountMatches(payload.expectedUserKey)) {
    throw new ApiError('query_account_changed', '账号已变化，请下拉刷新后再查询。');
  }
  let response;
  startedAt = Date.now();
  const timeoutMs = retry ? Math.min(READ_TIMEOUT_MS, retry.deadline - startedAt)
    : RETRYABLE_READS.has(action) ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS;
  if (retry && timeoutMs <= 0) throw retry.error;
  const clientTraceId = newClientTraceId();
  try {
    response = await callWithDeadline(cloud, action, payload, clientTraceId, timeoutMs);
  } catch (error) {
    if (error && ['rate_limited', 'query_account_changed'].includes(error.code)) {
      throw new ApiError(error.code, error.message, error.details);
    }
    const msg = `${transportCode(error) || ''} ${transportMessage(error)}`;
    const code = isDomainError(error, msg) ? 'request_domain_not_configured' : 'call_failed';
    throw transportError(code, friendlyCallError(error), error, { action, phase: 'call_function', attempt, startedAt, clientTraceId });
  }
  const result = response && response.result;
  if (!result || typeof result !== 'object') throw new ApiError('bad_response', '服务返回格式异常');
  if (!result.ok) {
    const err = result.error || {};
    throw new ApiError(err.code || 'unknown_error', err.message || '请求失败', err.details);
  }
  return result.data;
}

function errorMessage(error) { return String((error && (error.errMsg || error.message)) || error); }

function transportMessage(error) {
  // Some SDK errors shorten errMsg to “请求超时” but retain the numeric code
  // and request ID in Error.message or the first line of the native stack.
  return [errorMessage(error), error && error.message, error && typeof error.stack === 'string' && error.stack.split('\n', 1)[0]]
    .filter(value => typeof value === 'string').join(' ');
}

function transportCode(error) {
  const raw = error && error.errCode;
  if (raw !== undefined && raw !== null && /^-?\d+$/.test(String(raw))) return Number(raw);
  const message = transportMessage(error);
  const match = message.match(/\berrCode\s*[:=]\s*(-\d+)\b/i) || message.match(/(?:^|\s)(-\d{4,})\b/);
  return match ? Number(match[1]) : null;
}

function isDomainError(original, msg) {
  return (original && original.code === 'request_domain_not_configured')
    || /url not in domain list|not in domain list|不在.*合法域名/i.test(msg);
}

/** Keep enough context to locate a failing action without recording account data or payloads. */
function transportError(code, message, original, context) {
  const msg = transportMessage(original), errCode = transportCode(original);
  const match = msg.match(/(?:requestID|requestId|request_id)\s*[:=]\s*([a-zA-Z0-9_-]+)/i);
  const requestId = original && (original.requestID || original.requestId) || (match && match[1]);
  const details = { action: context.action, phase: context.phase, attempt: context.attempt,
    durationMs: Math.max(0, Date.now() - context.startedAt), errCode,
    requestId: typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 128 && !/[^a-zA-Z0-9_-]/.test(requestId) ? requestId : null,
    ...(context.clientTraceId ? { clientTraceId: context.clientTraceId } : {}) };
  const error = new ApiError(code, message, details);
  // An authorization/configuration failure is not repaired by repeating it.
  // Unknown failures remain visible for an explicit user retry.
  error.retryable = !(original && original.localDeadline) && errCode !== -601017
    && !isDomainError(original, msg)
    && !/not allowed|permission denied|access denied/i.test(msg)
    && ([-601008, -404006].includes(errCode) || /超时|timeout|timed\s*out|empty poll result base resp|request:fail|network|ERR_INTERNET|ERR_NAME|ERR_CONNECTION|offline/i.test(msg));
  try {
    const log = typeof wx.getRealtimeLogManager === 'function' ? wx.getRealtimeLogManager() : null;
    if (log && typeof log.warn === 'function') log.warn('[gxs] api_failure', details);
  } catch (e) { /* Diagnostics must never prevent a request from settling. */ }
  return error;
}

function friendlyCallError(error) {
  const msg = `${transportCode(error) || ''} ${transportMessage(error)}`;
  if (isDomainError(error, msg)) return '小程序合法域名尚未生效（https://flowermean.com），请在微信后台确认服务器域名配置后重新打开';
  if (/-601017|not allowed/i.test(msg)) return '共享环境拒绝了当前小程序（cloudbase_auth 未放行）';
  if (/-601022|-601023/.test(msg)) return '资源方 cloudbase_auth 调用失败，请检查其部署';
  if (/-404006|empty poll result base resp/i.test(msg)) return '连接暂时中断，结果尚未确认，请重试。';
  if (/-601008\b|超时|timeout|timed\s*out/i.test(msg)) return '请求超时，请稍后重试';
  if (/request:fail|network|ERR_INTERNET|ERR_NAME|ERR_CONNECTION|offline/i.test(msg)) return '网络连接不稳定，请检查网络后重试';
  return `调用失败：${errorMessage(error)}`;
}

/** Client-generated idempotency key: [A-Za-z0-9_-]{8,64}. */
function newId(prefix) {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function toast(message, icon = 'none') {
  languageUI.toast({ title: message, icon, duration: 2200 });
}

function showError(error) {
  const message = error && error.message ? error.message : '操作失败';
  if (message.length > 24) languageUI.modal({ title: '操作未完成', content: message, showCancel: false });
  else languageUI.toast({ title: message, icon: 'none', duration: 2600 });
}

module.exports = { call, ApiError, newId, toast, showError, resetPendingReads };

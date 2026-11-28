// The server owns prices, signatures and membership fulfilment. This module
// persists an account-scoped order reference and confirmed public quote, never login codes/signatures.
const STORAGE_PREFIX = 'gxs_member_payment_v1:';
const { planId } = require('./member-products');
const ORDER_ID = /^[A-Za-z0-9_-]{8,64}$/;
const POLL_DELAYS = [1500, 3000, 5000];
const INITIAL = { paymentBusy: false, paymentChecking: false, paymentPendingId: '', paymentPendingPlanId: '', paymentOrderSummary: '', paymentCanRetry: false, paymentMessage: '', paymentError: '', paymentDiagnosticCode: '' };
const DEFAULT_PURCHASE_NOTICE = '该产品为一次性虚拟服务，一经售出不予退款。一次购买 7 天，已有会员按剩余有效期顺延，不自动续费。';

function purchaseNotice(product = {}) {
  const note = typeof product.note === 'string' ? product.note.trim() : '';
  return note || (Number.isInteger(product.days) && product.days > 0
    ? DEFAULT_PURCHASE_NOTICE.replace('一次购买 7 天', `一次购买 ${product.days} 天`) : DEFAULT_PURCHASE_NOTICE);
}

function knownVersionBelow(value, minimum) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)*$/.test(value)) return false;
  const actual = value.split('.').map(Number), expected = minimum.split('.').map(Number);
  for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
    if ((actual[i] || 0) !== (expected[i] || 0)) return (actual[i] || 0) < (expected[i] || 0);
  }
  return false;
}

/** Global blocks stop every cashier path, including retrying an existing order. */
const GLOBAL_PAYMENT_REASON = new Set(['payment_not_enabled', 'payment_server_not_ready']);
/** Plan-level blocks hide that SKU from new checkout but keep order lookup alive. */
const PLAN_PAYMENT_REASON = new Set(['payment_product_id_missing', 'payment_plan_disabled', 'payment_product_terms_mismatch', 'payment_ios_disabled']);

function deviceCashierCapability(wxApi = {}) {
  let info = {}, base = {}, capabilityError = false;
  try {
    info = (wxApi.getDeviceInfo ? wxApi.getDeviceInfo() : wxApi.getSystemInfoSync ? wxApi.getSystemInfoSync() : {}) || {};
    base = (wxApi.getAppBaseInfo ? wxApi.getAppBaseInfo() : wxApi.getSystemInfoSync ? wxApi.getSystemInfoSync() : info) || {};
  } catch (_) { capabilityError = true; }
  const safeVersion = value => typeof value === 'string' && /^\d+(?:\.\d+){0,3}$/.test(value) ? value : '';
  const capabilities = { platform: ['ios', 'android', 'windows', 'mac', 'devtools', 'ohos'].includes(info.platform) ? info.platform : 'unknown',
    clientVersion: safeVersion(base.version), sdkVersion: safeVersion(base.SDKVersion), apiAvailable: typeof wxApi.requestVirtualPayment === 'function' };
  const systemMatch = String(info.system || '').match(/^(?:iOS|iPhone OS|Android|Windows|macOS|HarmonyOS)\s+(\d+(?:[._]\d+)*)/i);
  capabilities.systemVersion = systemMatch ? safeVersion(systemMatch[1].replace(/_/g, '.')) : '';
  const blocked = (code, reason) => ({ ready: false, code, reason, capabilities });
  if (info.platform === 'devtools') return blocked('payment_devtools', '开发者工具无法验证付款，请在手机微信中打开小程序。');
  if (capabilityError) return blocked('payment_capability_unknown', '暂时无法确认当前设备的支付能力，请重新打开小程序后再试。');
  let supported = typeof wxApi.requestVirtualPayment === 'function';
  try {
    if (info.platform === 'ios') {
      const system = String(info.system || '').match(/^(?:iOS|iPhone OS)\s+(\d+(?:[._]\d+)*)/i);
      // Preserve the existing gate until official mini-program documentation and
      // device acceptance can be verified. Missing versions are not guessed.
      if (system && knownVersionBelow(system[1].replace(/_/g, '.'), '15')) return blocked('payment_ios_version_low', '请将 iPhone 更新到 iOS 15 或更高版本后再购买。');
      if (knownVersionBelow(base.version, '8.0.68')) return blocked('payment_wechat_version_low', '请将微信更新到 8.0.68 或更高版本后再购买。');
    }
    const version = String(base.SDKVersion || '').split('.').map(Number);
    const modernSdk = version[0] > 2 || (version[0] === 2 && (version[1] > 19 || (version[1] === 19 && version[2] >= 2)));
    // canIUse only proves the API exists on this client. Merchant/platform
    // payment rights still require the server product readiness below.
    if (!modernSdk && wxApi.canIUse && !wxApi.canIUse('requestVirtualPayment')) supported = false;
  } catch (_) { return blocked('payment_capability_unknown', '暂时无法确认当前设备的支付能力，请重新打开小程序后再试。'); }
  if (!supported) return blocked('payment_api_unavailable', ['windows', 'mac'].includes(info.platform)
    ? '当前电脑微信未提供此付款能力，所选配置可保留；请在手机微信中重新打开小程序确认。'
    : '当前微信未提供此付款能力，请更新微信后重新打开小程序。');
  return { ready: true, code: '', reason: '', capabilities };
}

function productPurchaseBlocked(product = {}) {
  if (product.enabled === false || product.paymentReady === false) {
    const reason = typeof product.paymentReason === 'string' ? product.paymentReason : '';
    const code = PLAN_PAYMENT_REASON.has(reason) ? reason
      : reason === 'payment_not_enabled' || product.enabled === false ? 'payment_not_enabled' : 'payment_server_not_ready';
    return { ready: false, code,
      reason: PLAN_PAYMENT_REASON.has(code) ? '此套餐暂未开放购买，请选择其他套餐。' : '会员购买暂不可用，现有会员权益不受影响。' };
  }
  return null;
}

/** Platform/global payment suspension must never open a cashier, even to retry. */
function platformPaymentSuspended(product = {}) {
  if (product.paymentReady !== false && product.enabled !== false) return false;
  const reason = typeof product.paymentReason === 'string' ? product.paymentReason : '';
  if (GLOBAL_PAYMENT_REASON.has(reason)) return true;
  if (reason && !PLAN_PAYMENT_REASON.has(reason)) return true;
  // Legacy payloads without a reason still treat a hard disable as a platform stop.
  return product.enabled === false && !PLAN_PAYMENT_REASON.has(reason);
}

/**
 * mode: 'purchase' (default) — new checkout for this plan.
 * mode: 'continue' — retry an already-created order. Plan-level disable does not
 * rewrite frozen order terms, but platform suspension still blocks the cashier.
 * Order lookup is intentionally independent and must not use this helper.
 */
function paymentAvailability(product = {}, wxApi = {}, options = {}) {
  const mode = options && options.mode === 'continue' ? 'continue' : 'purchase';
  const device = deviceCashierCapability(wxApi);
  if (!device.ready) return device;
  if (mode === 'continue') {
    if (platformPaymentSuspended(product)) return { ready: false, code: 'payment_not_enabled',
      reason: '会员购买暂不可用，现有会员权益不受影响。', capabilities: device.capabilities };
    return device;
  }
  const blocked = productPurchaseBlocked(product);
  if (blocked) return { ...blocked, capabilities: device.capabilities };
  if (product.iosEnabled === false && device.capabilities.platform === 'ios') {
    return { ready: false, code: 'payment_ios_disabled', reason: 'iPhone 购买暂未开放，兑换码开通仍可使用。', capabilities: device.capabilities };
  }
  return device;
}

/** True only for plans that may show a new purchase entry on this device. */
function planPurchasable(product = {}, wxApi = {}) {
  return paymentAvailability(product, wxApi, { mode: 'purchase' }).ready === true;
}

/** Purchase UI must list only purchasable plans and disappear when none remain. */
function purchaseGate(products = [], wxApi = {}) {
  const list = Array.isArray(products) ? products.filter(Boolean) : [];
  const purchasable = list.filter(product => planPurchasable(product, wxApi));
  return {
    showShop: purchasable.length > 0,
    purchasable,
    blockedCount: list.length - purchasable.length,
    reason: purchasable.length ? '' : '会员购买暂不可用，现有会员权益不受影响。',
  };
}

function paymentErrorText(error) {
  const code = error && error.code;
  if (code === 'payment_not_enabled') return '会员付费购买暂未开放。已有订单仍可查询结果。';
  if (code === 'payment_storage_failed') return '无法保存订单信息，本次未发起支付。请检查手机存储后重试。';
  if (code === 'payment_login_failed') return '微信身份确认未完成，请重试这笔订单。';
  if (code === 'payment_runtime_unsupported') return '当前微信或系统版本暂不支持购买，请更新后重试。';
  if (code === 'payment_price_changed') return '套餐价格已更新，本次未发起付款。请核对当前金额后重新确认购买。';
  if (code === 'unknown_order') return '这笔订单尚未查询到，可以继续查询，或点击继续支付重试同一笔订单。';
  if (code === 'payment_check_pending' || code === 'payment_pending') return '支付正在确认中，请稍后查询，勿重复下单。';
  return '支付结果暂未确认。请查询这笔订单的结果，勿重复下单。';
}

/** A generic callback cannot prove an Apple ID region or the final payment state. */
function cashierFailureText() {
  return '付款结果尚未确认，请查询原订单。若已扣款，请勿重复购买；会员状态以服务端核实为准。';
}

function membershipValid(value) {
  if (value?.isTester === true) return value.active === true && value.planId === null && value.remainingMs === 0 && value.expiresAt === null;
  return value && typeof value.active === 'boolean' && Number.isFinite(value.remainingMs) && value.remainingMs >= 0 && (!value.active || value.remainingMs > 0)
    && (Number.isFinite(Date.parse(value.expiresAt)) || (!value.active && value.expiresAt === null));
}

function fulfilledOrderMessage(order, membership, paidMessage) {
  if (membership.isTester) return order.status === 'partially_refunded' ? '这笔订单已部分退款。' : '这笔订单已付款。';
  if (!membership.active) return '这笔订单已处理，当前会员未生效或已到期。';
  return order.status === 'partially_refunded' ? '订单已部分退款，会员有效期已按服务端结果更新。' : paidMessage;
}

function createPaymentController({ wx: wxApi, call, prepareSession = null, onUpdate, onResolved, onDiagnostic = () => {}, onPriceChanged = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, makeId = () => `pay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}` }) {
  let account = '', pendingId = '', pendingPlanId = '', generation = 0, pollGeneration = 0, disposed = false, visible = false;
  let pendingPriceFen = null;
  let busy = false, checking = false, timer = null, product = {}, state = { ...INITIAL };
  const emit = patch => { if (!disposed) { state = { ...state, ...patch }; onUpdate({ ...state }); } };
  const diagnose = (eventName, fields) => { try { onDiagnostic(eventName, fields); } catch (_) { /* Analytics never owns payment. */ } };
  const current = version => !disposed && generation === version;
  const key = () => STORAGE_PREFIX + encodeURIComponent(account);
  const stopPolling = () => { pollGeneration++; if (timer !== null) clearTimer(timer); timer = null; checking = false; emit({ paymentChecking: false }); };
  const restoreOrder = stored => {
    if (!stored || typeof stored.orderId !== 'string' || !ORDER_ID.test(stored.orderId)) return false;
    pendingId = stored.orderId;
    pendingPlanId = ['member_30d', 'member_365d'].includes(stored.planId) ? stored.planId : 'member_7d';
    pendingPriceFen = Number.isSafeInteger(stored.expectedPriceFen) && stored.expectedPriceFen > 0 ? stored.expectedPriceFen : null;
    emit({ paymentPendingId: pendingId, paymentPendingPlanId: pendingPlanId, paymentMessage: '发现一笔待确认订单，可以查询支付结果。' });
    return true;
  };
  const forget = () => {
    try { wxApi.removeStorageSync(key()); } catch (_) { /* A restored terminal order is safely checked again. */ }
    pendingId = ''; pendingPlanId = ''; pendingPriceFen = null; emit({ paymentPendingId: '', paymentPendingPlanId: '', paymentOrderSummary: '', paymentCanRetry: false });
  };
  const save = (orderId, selectedPlanId) => {
    try {
      const expectedPriceFen = selectedPlanId !== 'member_7d' && Number.isSafeInteger(product.priceFen) && product.priceFen > 0 ? product.priceFen : null;
      wxApi.setStorageSync(key(), { orderId, ...(selectedPlanId !== 'member_7d' ? { planId: selectedPlanId, ...(expectedPriceFen ? { expectedPriceFen } : {}) } : {}) });
      const saved = wxApi.getStorageSync(key());
      if (!saved || saved.orderId !== orderId || (saved.planId || 'member_7d') !== selectedPlanId || expectedPriceFen && saved.expectedPriceFen !== expectedPriceFen) throw Error('not_saved');
      pendingPriceFen = expectedPriceFen;
    } catch (_) { throw { code: 'payment_storage_failed' }; }
    pendingId = orderId; pendingPlanId = selectedPlanId;
    emit({ paymentPendingId: orderId, paymentPendingPlanId: selectedPlanId });
  };
  const observeOrder = order => {
    // A restored reference is only a hint; the checked server order is authoritative.
    if (order.planId && ['member_7d', 'member_30d', 'member_365d'].includes(order.planId)) pendingPlanId = order.planId;
    if (Number.isSafeInteger(order.amountFen) && order.amountFen > 0) pendingPriceFen = order.amountFen;
    try { wxApi.setStorageSync(key(), { orderId: pendingId, ...(pendingPlanId !== 'member_7d' ? { planId: pendingPlanId, ...(pendingPriceFen ? { expectedPriceFen: pendingPriceFen } : {}) } : {}) }); } catch (_) { /* Existing reference still permits a safe server lookup. */ }
    emit({ paymentPendingPlanId: pendingPlanId, paymentOrderSummary: Number.isInteger(order.days) && order.days > 0 && Number.isInteger(order.amountFen) && order.amountFen > 0
      ? `${order.days} 天会员 · ¥${(order.amountFen / 100).toFixed(2)}` : '' });
  };

  async function check({ automatic = false, attempt = 0 } = {}) {
    if (disposed || !account || !pendingId || checking || busy || (automatic && !visible)) return 'blocked';
    const version = generation, readVersion = pollGeneration, orderId = pendingId;
    checking = true; emit({ paymentChecking: true, paymentError: '', paymentCanRetry: false });
    let outcome = 'pending';
    try {
      const result = await call('member.checkOrder', { orderId });
      if (!current(version) || readVersion !== pollGeneration || orderId !== pendingId) return 'stale';
      const order = result && result.order, membership = result && result.membership;
      if (!order || order.orderId !== orderId) throw { code: 'payment_check_pending' };
      observeOrder(order);
      if (!current(version) || readVersion !== pollGeneration || orderId !== pendingId) return 'stale';
      const delivered = ['fulfilled', 'partially_refunded'].includes(order.status) && Number.isFinite(Date.parse(order.fulfilledAt));
      if (delivered && membershipValid(membership)) {
        const activated = membership.active && membership.remainingMs > 0 && Number.isFinite(Date.parse(membership.expiresAt));
        forget();
        emit({ paymentMessage: fulfilledOrderMessage(order, membership, '支付已确认，会员已开通。'), paymentError: '' });
        outcome = 'resolved';
        await onResolved({ order, membership, activated });
      } else if (['refunded', 'cancelled', 'failed'].includes(order.status) || order.abandoned === true) {
        forget();
        emit({ paymentMessage: order.status === 'refunded' ? '这笔订单已退款，会员状态以当前账户为准。' : order.abandoned === true ? '这笔订单已放弃，可重新购买。' : order.status === 'cancelled' ? '这笔订单已关闭，可重新购买。' : '这笔订单支付失败，可重新购买。', paymentError: '' });
        outcome = 'terminal';
        if (order.status === 'refunded' && membershipValid(membership)) await onResolved({ order, membership, activated: false });
      } else {
        const providerPending = order.paymentPending === true || order.providerStatus === 0 || order.providerStatus === 1;
        // paymentCanRetry means "this local intent can still request a cashier".
        // Once the platform reports status 0/1 the signature must not be reissued;
        // the user exits through abandon + a new purchase instead.
        outcome = order.status === 'created' && !providerPending ? 'created' : 'pending';
        emit({ paymentCanRetry: outcome === 'created', paymentMessage: outcome === 'created' ? '这笔订单尚未确认支付。可查询结果，或继续支付同一笔订单。' : '支付正在确认中，会员开通结果以服务端确认为准。若一直未付款，可放弃这笔订单后重新购买。' });
      }
    } catch (error) {
      if (!current(version) || readVersion !== pollGeneration || orderId !== pendingId) return 'stale';
      outcome = error && error.code === 'unknown_order' ? 'unknown' : 'error';
      emit({ paymentError: paymentErrorText(error), paymentCanRetry: outcome === 'unknown' });
    } finally {
      if (current(version) && readVersion === pollGeneration) { checking = false; emit({ paymentChecking: false }); }
    }
    if (current(version) && readVersion === pollGeneration && pendingId === orderId && automatic && visible && ['pending', 'created'].includes(outcome) && attempt < POLL_DELAYS.length) {
      timer = setTimer(() => { timer = null; check({ automatic: true, attempt: attempt + 1 }); }, POLL_DELAYS[attempt]);
    }
    return outcome;
  }

  async function buy() {
    if (disposed || !account || busy || checking) return;
    const version = generation;
    if (!pendingId) {
      // A missing/failed startup read is not proof that the order slot is empty.
      // Recheck on an explicit purchase before replacing the only recovery reference.
      let stored;
      try { stored = wxApi.getStorageSync(key()); }
      catch (_) { emit({ paymentError: '暂时无法读取本机订单，请稍后重试。' }); return; }
      if (restoreOrder(stored)) { await check({ automatic: true }); return; }
    }
    const selectedPlanId = planId(product);
    // Existing orders keep their frozen terms. Never fake product readiness:
    // platform suspension still blocks the cashier, while plan-level disable
    // does not rewrite a pending order's amount/plan. Order lookup stays open.
    const availability = paymentAvailability(product, wxApi, { mode: pendingId ? 'continue' : 'purchase' });
    if (!availability.ready) {
      emit({ paymentError: availability.reason, paymentDiagnosticCode: availability.code, paymentCanRetry: Boolean(pendingId) && availability.code !== 'payment_not_enabled' });
      diagnose('checkout_blocked', { planId: selectedPlanId, reasonCode: availability.code, result: 'blocked' });
      return;
    }
    stopPolling();
    // A retry always checks the same order first; a paid/unknown-result order
    // must never reopen the cashier or silently become another purchase.
    if (pendingId) {
      const confirmedPlanId = pendingPlanId;
      const confirmedPriceFen = pendingPriceFen;
      const outcome = await check();
      if (!current(version) || !['created', 'unknown'].includes(outcome) || busy || checking) return;
      if (pendingPlanId !== confirmedPlanId || pendingPriceFen !== confirmedPriceFen) {
        emit({ paymentMessage: '原订单套餐已核实，请查看上方金额与时长后重新确认继续支付。', paymentCanRetry: true });
        return;
      }
    }
    busy = true; emit({ paymentBusy: true, paymentError: '', paymentDiagnosticCode: '', paymentCanRetry: false, paymentMessage: '正在准备订单…' });
    let confirmAfter = true;
    try {
      if (!pendingId) {
        const id = makeId();
        if (!ORDER_ID.test(id)) throw { code: 'payment_storage_failed' };
        save(id, selectedPlanId);
      }
      if (!current(version)) return;
      const orderId = pendingId;
      // Lock the gateway Bearer session BEFORE wxApi.login() so the subsequent
      // member.createOrder request never triggers a second wx.login() that overwrites session_key.
      if (typeof prepareSession === 'function') {
        try { await prepareSession(); }
        catch (_) { throw { code: 'payment_login_failed' }; }
        if (!current(version)) return;
      }
      const login = await new Promise((resolve, reject) => {
        if (typeof wxApi.login !== 'function') { reject({ code: 'payment_login_failed' }); return; }
        wxApi.login({ timeout: 10000, success: value => value && value.code ? resolve(value.code) : reject({ code: 'payment_login_failed' }), fail: () => reject({ code: 'payment_login_failed' }) });
      });
      if (!current(version)) return;
      if (!visible) { emit({ paymentMessage: '操作已暂停，订单号已保留。返回后请先查询订单状态。', paymentCanRetry: false }); return; }
      const requestedPlanId = pendingPlanId;
      // Month/year checkouts must confirm the exact stored quote. Never invent
      // expectedPriceFen from the currently displayed offer price.
      const expectedPriceFen = pendingPlanId === 'member_7d' ? null : pendingPriceFen;
      const result = await call('member.createOrder', { orderId, loginCode: login,
        ...(pendingPlanId !== 'member_7d' ? { planId: pendingPlanId, ...(Number.isSafeInteger(expectedPriceFen) && expectedPriceFen > 0 ? { expectedPriceFen } : {}) } : {}) });
      if (!current(version)) return;
      if (result && result.ok === false && result.reason === 'payment_pending') {
        emit({ paymentMessage: '支付正在确认中，请查询这笔订单的结果，勿重复下单。', paymentError: '', paymentCanRetry: false });
        return;
      }
      if (!result || !result.ok) throw { code: result && result.reason || 'payment_not_enabled' };
      if (!result.order || result.order.orderId !== orderId) throw { code: 'payment_check_pending' };
      observeOrder(result.order);
      if (!current(version) || orderId !== pendingId) return;
      if (result.payment === null || result.order.paymentPending === true || result.order.providerStatus === 0 || result.order.providerStatus === 1
        || ['paid', 'fulfilled', 'partially_refunded', 'refunded', 'cancelled', 'failed'].includes(result.order.status)) {
        emit({ paymentMessage: '订单已受理，正在确认会员状态…' }); return;
      }
      if (pendingPlanId !== requestedPlanId) {
        emit({ paymentMessage: '原订单套餐已核实，请查看上方金额与时长后重新确认继续支付。', paymentCanRetry: true });
        return;
      }
      if (requestedPlanId !== 'member_7d' && (expectedPriceFen === null || result.order.amountFen !== expectedPriceFen)) {
        emit({ paymentMessage: '订单金额与刚才确认的金额不同，请核对原订单后重新确认。', paymentCanRetry: true });
        return;
      }
      if (!visible) { emit({ paymentMessage: '操作已暂停，订单号已保留。返回后请先查询订单状态。', paymentCanRetry: false }); return; }
      const payment = result.payment;
      if (!payment || ['mode', 'signData', 'paySig', 'signature'].some(name => typeof payment[name] !== 'string' || !payment[name])) throw { code: 'payment_check_pending' };
      emit({ paymentMessage: '请在微信支付窗口确认。' });
      diagnose('cashier_invoked', { planId: pendingPlanId });
      await new Promise((resolve, reject) => {
        wxApi.requestVirtualPayment({ mode: payment.mode, signData: payment.signData, paySig: payment.paySig, signature: payment.signature,
          success: resolve, fail: error => reject({ ...error, cashier: true }) });
      });
      if (current(version)) { diagnose('cashier_result', { planId: pendingPlanId, result: 'success' }); emit({ paymentMessage: '微信已返回支付结果，正在等待服务端确认…' }); }
    } catch (error) {
      if (!current(version)) return;
      if (error && error.code === 'payment_price_changed') {
        confirmAfter = false;
        const details = error.details || {};
        if (details.canDiscardIntent === true && details.orderId === pendingId) {
          forget();
          if (details.product) { try { onPriceChanged(details.product); } catch (_) { /* Quote refresh cannot resume payment. */ } }
        }
        emit({ paymentMessage: '', paymentError: paymentErrorText(error), paymentCanRetry: false });
        return;
      }
      const message = error && error.errMsg || '';
      const cancelled = /cancel/i.test(message) || (error && error.errCode === -2);
      const unsupported = /not support|unsupported|低版本|不支持/i.test(message);
      const reasonCode = cancelled ? 'cashier_cancelled' : unsupported ? 'payment_runtime_unsupported' : 'cashier_result_unknown';
      if (error && error.cashier) diagnose('cashier_result', { planId: pendingPlanId, reasonCode, result: cancelled ? 'cancel' : unsupported ? 'blocked' : 'unknown' });
      if (cancelled) { confirmAfter = false; emit({ paymentMessage: '已取消本次支付，请查询订单状态。订单号已保留。', paymentError: '', paymentDiagnosticCode: reasonCode, paymentCanRetry: false }); }
      else if (unsupported) emit({ paymentError: paymentErrorText({ code: 'payment_runtime_unsupported' }), paymentDiagnosticCode: reasonCode, paymentCanRetry: false });
      else if (error && error.cashier) emit({ paymentError: cashierFailureText(), paymentDiagnosticCode: reasonCode, paymentCanRetry: false });
      else emit({ paymentError: paymentErrorText(error), paymentCanRetry: false });
    } finally {
      if (current(version)) {
        busy = false; emit({ paymentBusy: false });
        // Querying is safe after either payment callback. No callback grants
        // membership, and no lifecycle path is allowed to invoke the cashier.
        if (confirmAfter && visible && pendingId && !state.paymentError && !state.paymentCanRetry) await check({ automatic: true });
      }
    }
  }

  /** Give up an unpaid order. The server checks the platform first and keeps a late payment fulfillable. */
  async function abandon() {
    if (disposed || !account || !pendingId || busy || checking) return;
    const version = generation, orderId = pendingId;
    stopPolling();
    busy = true; emit({ paymentBusy: true, paymentError: '', paymentCanRetry: false, paymentMessage: '正在向微信核对这笔订单…' });
    try {
      const result = await call('member.abandonOrder', { orderId });
      if (!current(version) || orderId !== pendingId) return;
      const order = result && result.order, membership = result && result.membership;
      if (!order || order.orderId !== orderId) throw { code: 'payment_check_pending' };
      if (['fulfilled', 'partially_refunded'].includes(order.status) && Number.isFinite(Date.parse(order.fulfilledAt)) && membershipValid(membership)) {
        forget();
        emit({ paymentMessage: fulfilledOrderMessage(order, membership, '这笔订单已付款，会员已开通。'), paymentError: '' });
        await onResolved({ order, membership, activated: membership.active && !membership.isTester });
      } else if (order.status === 'paid') {
        emit({ paymentMessage: '这笔订单已付款，正在开通会员，请稍后查询。', paymentError: '' });
      } else if ((order.status === 'created' && order.abandoned === true) || ['refunded', 'cancelled', 'failed'].includes(order.status)) {
        forget();
        emit({ paymentMessage: order.status === 'refunded' ? '这笔订单已退款，会员状态以当前账户为准。'
          : order.status === 'cancelled' ? '这笔订单已关闭，可重新购买。' : order.status === 'failed' ? '这笔订单支付失败，可重新购买。'
            : '已放弃这笔订单，可以重新购买。如果之后确认已付款，会员会自动开通。', paymentError: '' });
        if (order.status === 'refunded' && membershipValid(membership)) await onResolved({ order, membership, activated: false });
      } else {
        // Keep both recovery paths visible after a non-terminal server answer.
        emit({ paymentMessage: '这笔订单还未关闭。可继续支付，或稍后再次放弃。', paymentError: '', paymentCanRetry: order.status === 'created' });
        throw { code: 'payment_check_pending' };
      }
    } catch (error) {
      if (current(version)) {
        // Never strand the buyer: keep the order and restore continue-pay.
        emit({ paymentMessage: '', paymentError: '暂时无法确认这笔订单，订单号已保留。请稍后查询、继续支付或重试放弃，勿重复付款。', paymentCanRetry: true });
      }
    } finally {
      if (current(version)) { busy = false; emit({ paymentBusy: false }); }
    }
  }

  return {
    sync(identity, nextProduct) {
      product = nextProduct || {};
      const nextAccount = identity && typeof identity.userKey === 'string' ? identity.userKey : '';
      if (nextAccount === account || disposed) return;
      stopPolling(); generation++; account = nextAccount; busy = Boolean(account); pendingId = ''; pendingPlanId = ''; pendingPriceFen = null;
      emit({ ...INITIAL, paymentBusy: busy });
      const version = generation;
      const apply = stored => {
        if (disposed || version !== generation) return;
        restoreOrder(stored);
        busy = false;
        emit({ paymentBusy: false });
        if (visible && pendingId && !checking) check({ automatic: true });
      };
      if (!account) { apply(null); return; }
      // Startup must not block on getStorageSync. Callers without the async API keep the immediate read.
      if (typeof wxApi.getStorage === 'function') {
        try {
          wxApi.getStorage({ key: key(), success: result => apply(result && result.data), fail: () => apply(null) });
        } catch (_) { apply(null); }
        return;
      }
      let stored = null;
      try { stored = wxApi.getStorageSync(key()); } catch (_) { stored = null; }
      apply(stored);
    },
    show() { if (disposed) return; visible = true; if (pendingId && !busy && !checking) { stopPolling(); return check({ automatic: true }); } },
    hide() { visible = false; stopPolling(); },
    dispose() { visible = false; stopPolling(); disposed = true; generation++; },
    buy,
    abandon,
    check() { if (disposed || busy || checking) return; stopPolling(); return check({ automatic: true }); },
    getState() { return { ...state }; },
  };
}

module.exports = {
  paymentAvailability, deviceCashierCapability, planPurchasable, purchaseGate, platformPaymentSuspended,
  paymentErrorText, createPaymentController, purchaseNotice, DEFAULT_PURCHASE_NOTICE, STORAGE_PREFIX,
};

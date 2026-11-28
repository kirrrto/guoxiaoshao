'use strict';

const PAYMENT_OPERATIONS = new Set(['stable_token', 'code2session', 'query_order', 'notify_provide_goods']);

const SAFE_DIAGNOSTIC_CODES = {
  payment_disabled: 'configuration',
  payment_consumer_appid_mismatch: 'configuration',
  payment_consumer_secret_missing: 'configuration',
  payment_appkey_missing: 'configuration',
  payment_offer_id_missing: 'configuration',
  payment_product_id_missing: 'configuration',
  payment_product_terms_mismatch: 'configuration',
  payment_callback_token_missing: 'configuration',
  payment_callback_aes_key_missing: 'configuration',
  payment_transport_unavailable: 'configuration',
  payment_invalid_openid: 'validation',
  payment_invalid_order_id: 'validation',
  payment_login_code_missing: 'validation',
  payment_invalid_session: 'auth',
  payment_openid_mismatch: 'auth',
  payment_callback_invalid_signature: 'auth',
  payment_callback_decrypt_failed: 'auth',
  payment_wechat_error: 'upstream_wechat',
  payment_http_error: 'upstream_http',
  payment_response_too_large: 'upstream_protocol',
  payment_invalid_response: 'upstream_protocol',
  payment_invalid_token_response: 'upstream_protocol',
  payment_invalid_order_response: 'upstream_protocol',
  payment_timeout: 'upstream_timeout',
  payment_transport_error: 'upstream_network',
  payment_evidence_mismatch: 'evidence_conflict',
  payment_pending: 'lease_busy',
  payment_check_pending: 'reconcile_pending',
  payment_price_changed: 'quote_changed',
  user_missing: 'data_integrity',
  unexpected_error: 'internal',
};

function safeWechatCode(value) {
  return Number.isSafeInteger(value) && Math.abs(value) < 1000000000 ? value : null;
}

function safeHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

function attachPaymentMeta(error, patch = {}) {
  if (!error || typeof error !== 'object' || !patch || typeof patch !== 'object') return error;
  const prev = error.paymentMeta && typeof error.paymentMeta === 'object' ? error.paymentMeta : {};
  const code = Object.prototype.hasOwnProperty.call(SAFE_DIAGNOSTIC_CODES, patch.code) ? patch.code
    : Object.prototype.hasOwnProperty.call(SAFE_DIAGNOSTIC_CODES, prev.code) ? prev.code : null;
  const operation = PAYMENT_OPERATIONS.has(prev.operation) ? prev.operation
    : PAYMENT_OPERATIONS.has(patch.operation) ? patch.operation : null;
  const wechatCode = safeWechatCode(patch.wechatCode) ?? safeWechatCode(prev.wechatCode);
  const httpStatus = safeHttpStatus(patch.httpStatus) ?? safeHttpStatus(prev.httpStatus);
  Object.defineProperty(error, 'paymentMeta', {
    value: { code, operation, wechatCode, httpStatus },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return error;
}

// Only fixed, local messages and numeric provider codes may cross this boundary.
// Never retain an upstream error cause: fetch errors can include signed URLs.
class PaymentProtocolError extends Error {
  constructor(code, details = null, meta = null) {
    super(code);
    this.name = 'PaymentProtocolError';
    this.code = code;
    this.details = details;
    if (meta || (details && details.wechatCode !== undefined) || Object.prototype.hasOwnProperty.call(SAFE_DIAGNOSTIC_CODES, code)) {
      attachPaymentMeta(this, {
        ...(meta && typeof meta === 'object' ? meta : {}),
        code,
        wechatCode: details && details.wechatCode,
      });
    }
  }
}

function classifyPaymentError(error, stage = 'unknown') {
  const safeStage = typeof stage === 'string' && /^[a-z0-9_]{1,40}$/.test(stage) ? stage : 'unknown';
  const meta = error && typeof error === 'object' && error.paymentMeta && typeof error.paymentMeta === 'object'
    ? error.paymentMeta : {};
  const candidates = [meta.code, error && typeof error === 'object' ? error.code : null];
  const code = candidates.find(c => typeof c === 'string' && Object.prototype.hasOwnProperty.call(SAFE_DIAGNOSTIC_CODES, c))
    || 'unexpected_error';
  const category = SAFE_DIAGNOSTIC_CODES[code] || 'internal';
  const operation = PAYMENT_OPERATIONS.has(meta.operation) ? meta.operation : null;
  const wechatCode = safeWechatCode(meta.wechatCode) ?? safeWechatCode(error && error.details && error.details.wechatCode);
  const httpStatus = safeHttpStatus(meta.httpStatus);
  return { stage: safeStage, category, code, operation, wechatCode, httpStatus };
}

const fail = (code, details, meta) => { throw new PaymentProtocolError(code, details, meta); };
module.exports = { PaymentProtocolError, fail, attachPaymentMeta, classifyPaymentError, PAYMENT_OPERATIONS, SAFE_DIAGNOSTIC_CODES };

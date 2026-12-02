'use strict';
const { fetchPickup } = require('../apple-pickup');
const { isCtoPartNumber } = require('../rules/product-target');
const { canPreviewMarket } = require('../rules/regional-query-access');
const { findMarket, findMarketProduct } = require('../markets');
const { isRetiredPartNumber } = require('../rules/follow-access');

// Only requests for the same storefront contend on the same budget documents.
// A slow regional transaction must not delay other storefronts in this instance.
const admissionTails = new WeakMap();
function serialiseAdmission(repo, market, task, waitMs) {
  let queues = admissionTails.get(repo);
  if (!queues) { queues = new Map(); admissionTails.set(repo, queues); }
  let started = false, cancelled = false, timer;
  const expired = Number.isFinite(waitMs) ? new Promise(resolve => {
    timer = setTimeout(() => {
      if (!started) { cancelled = true; resolve(null); }
    }, Math.max(0, waitMs));
  }) : null;
  const next = (queues.get(market) || Promise.resolve()).then(() => {
    started = true;
    clearTimeout(timer);
    return cancelled ? null : task();
  });
  // A waiting caller may finish early, but its queue slot stays behind the
  // running transaction. Never race the tail or cancel an admission in flight.
  const tail = next.then(() => {}, () => {});
  queues.set(market, tail);
  tail.then(() => {
    if (queues.get(market) === tail) queues.delete(market);
    if (!queues.size) admissionTails.delete(repo);
  });
  return expired ? Promise.race([next, expired]) : next;
}

async function guardedPickup({ repo, config, clock, fetchImpl, storeNumber, partNumbers, products = null, timeoutMs, market = null, requireFresh = false, source = 'manual', previewUser = null, regionalQuery = null, beforeRequest = async () => true, watchDemand, onBudget = () => {}, remainingMs = () => Infinity }) {
  const denied = (reason, retryAt, extra = null) => ({ record: { httpStatus: null, budgetDenied: true, retryAt, ...(extra || {}), error: { message: reason }, elapsedMs: 0 }, observations: partNumbers.map(partNumber => ({ storeNumber, partNumber, status: 'unknown', quote: null, storeName: null, productTitle: null, observedAt: clock().toISOString(), reason: { code: reason, message: '暂缓查询，请稍后重试' } })) });
  if (remainingMs() <= 1000) return denied('request_cancelled', clock().getTime() + 1000);
  if (market === null && partNumbers.some(isRetiredPartNumber)) return denied('product_retired', 0);
  if (market !== null) {
    const site = findMarket(market);
    const flags = source === 'auto' ? config.internationalMonitoring : config.internationalMarkets;
    const enabled = previewUser ? source === 'manual' && canPreviewMarket(market, previewUser, config) : flags?.[market] === true || (source === 'manual' && regionalQuery);
    if (!site || !enabled) return denied('market_disabled', 0);
    if (!site.stores.some(store => store.storeNumber === storeNumber) || !Array.isArray(partNumbers) || !partNumbers.length
      || partNumbers.some(part => !findMarketProduct(market, part)?.[source === 'auto' ? 'monitorSupported' : 'querySupported'])) return denied('invalid_market_target', 0);
  }
  const demand = watchDemand?.(storeNumber, partNumbers, market);
  if (source === 'auto' && typeof demand?.select !== 'function') return denied('watch_check_unavailable', clock().getTime() + 1000);
  if (!products && partNumbers.some(isCtoPartNumber)) products = await repo.getProducts(partNumbers.filter(isCtoPartNumber));
  const autoShare = Math.min(0.95, Math.max(0.01, (config.collector.autoSharePercent || 80) / 100));
  const reserve = async () => {
    if (demand && !await beforeRequest()) return null;
    // Waiting consumes the invocation/lease budget too. Do not reserve an
    // expired request, and choose its calendar day only when it reaches the head.
    if (remainingMs() <= 1000) return null;
    const limits = market ? config.internationalQueryLimits : config.collector;
    return repo.consumeCollectorBudget({ now: clock().toISOString(), maxRequestsPerMinute: limits.maxRequestsPerMinute, maxRequestsPerDay: limits.maxRequestsPerDay, budgetMode: market ? 'daily' : config.collector.budgetMode, source, autoShare, market, previewUser, regionalQuery, selectWatchedParts: demand?.select });
  };
  let budget;
  try {
    budget = await serialiseAdmission(repo, market, reserve, remainingMs() - 1000);
    if (demand && budget?.reason === 'watch_candidates_changed') {
      if (!await demand.refresh()) return denied('no_active_watch', clock().getTime() + 1000);
      budget = await serialiseAdmission(repo, market, reserve, remainingMs() - 1000);
    }
  } catch (error) {
    if (!demand) throw error;
    return denied('watch_check_unavailable', clock().getTime() + 1000);
  }
  if (!budget) return denied('request_cancelled', clock().getTime() + 1000);
  const { watchedParts, ...usage } = budget;
  if (!['no_active_watch', 'collector_disabled'].includes(budget.reason)) onBudget(watchedParts ? usage : budget);
  if (!budget.allowed) return denied(budget.reason, budget.retryAt, budget.probeInFlight ? { probeInFlight: true } : null);
  if (!demand && !await beforeRequest()) return denied('request_cancelled', clock().getTime() + 1000);
  if (demand) {
    if (!Array.isArray(watchedParts) || !watchedParts.length) return denied('watch_check_unavailable', clock().getTime() + 1000);
    partNumbers = watchedParts;
  }
  if (budget.token.probe && budget.token.expiresAt <= clock().getTime()) return denied('request_cancelled', clock().getTime() + 1000);
  // Transactions above consume invocation time too. Bound the actual network
  // request only now and leave a second for outcome/observation persistence.
  timeoutMs = Math.min(timeoutMs, Math.floor(remainingMs()) - 1000);
  if (timeoutMs < 1) return denied('request_cancelled', clock().getTime() + 1000);
  let timer;
  const fallback = () => ({ record: { httpStatus: null, elapsedMs: timeoutMs, error: { message: '查询超时' } }, observations: partNumbers.map(partNumber => ({ storeNumber, partNumber, storeName: null, productTitle: null, status: 'unknown', quote: null, observedAt: clock().toISOString(), reason: { code: 'transport_error', message: '查询超时' } })) });
  let result;
  try {
    result = await Promise.race([
      fetchPickup({ storeNumber, partNumbers, products: products || [], market, requireFresh: requireFresh || budget.token.probe === true, fetchImpl, now: clock, timeoutMs }),
      new Promise(resolve => { timer = setTimeout(() => resolve(fallback()), timeoutMs + 10); }),
    ]);
  } finally { clearTimeout(timer); }
  if (market) result.observations = result.observations.map(observation => ({ ...observation, market }));
  // Serving stored bytes tells us nothing about current upstream health.
  if (result.record.shared) return result;
  const outcome = await repo.recordUpstreamOutcome({ token: budget.token, record: result.record, success: result.observations.length > 0 && result.observations.every(item => item.status !== 'unknown'), now: clock().toISOString() });
  if (outcome.paused) result.record.retryAt = outcome.retryAt;
  return result;
}
module.exports = { guardedPickup };

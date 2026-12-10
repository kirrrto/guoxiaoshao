'use strict';
const { randomUUID } = require('node:crypto');
const { ApiError } = require('../errors');
const { sharedQueryPickup } = require('../engine/shared-query');
const { ensureUser } = require('./users');
const { queryCostLimit } = require('../rules/access');
const { MEMBER_QUERY_MARKETS, canReadMarket, canPreviewMarket } = require('../rules/regional-query-access');
const { accountLimits, ANNUAL_LIMITS } = require('../rules/membership');
const { isRetiredPartNumber, retiredProductMessage } = require('../rules/follow-access');
const { recordObservations } = require('../engine/observations');
const { isProductIdentity } = require('../rules/product-target');
const { MARKETS, findMarket, findMarketProduct, catalog, catalogVersion } = require('../markets');
const { storeFreeQueryStartsAt } = require('../market-catalog');
const { isValidTemplateId } = require('../config');
const { collectorLiveness } = require('../monitor-readiness');
const { observationStaleAfterMs } = require('../engine/observation-health');
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
function validatePayload(ctx, payload, user, existingOnly = false) {
  const queryId = typeof payload.queryId === 'string' && ID_PATTERN.test(payload.queryId) ? payload.queryId : null;
  if (!queryId) throw new ApiError('invalid_query_id', 'queryId 需为 8–64 位字母数字标识');
  const partNumber = typeof payload.partNumber === 'string' ? payload.partNumber.trim() : '';
  if (!isProductIdentity(partNumber)) throw new ApiError('invalid_part_number', '商品编号格式无效');
  // Cap catalog reads at the largest supported scope. The transaction enforces
  // the current user's limit for new IDs after checking for a matching old ID.
  const maxStores = accountLimits(user, ctx.now, ctx.config).queryMaxStores;
  const storeNumbers = Array.isArray(payload.storeNumbers) ? [...new Set(payload.storeNumbers.filter(s => typeof s === 'string' && /^R\d{3}$/.test(s)))] : [];
  if (storeNumbers.length === 0) throw new ApiError('no_stores', '请至少选择一家门店');
  if ((existingOnly || storeNumbers.length > maxStores) && storeNumbers.length !== payload.storeNumbers.length) throw new ApiError('invalid_query_id', '旧查询门店不匹配，请核对原配置。');
  if (storeNumbers.length > ANNUAL_LIMITS.maxStoresPerFollow) throw new ApiError('too_many_stores', `单次最多查询 ${maxStores} 家门店`);
  return { queryId, partNumber, storeNumbers };
}
async function mapLimit(items, concurrency, fn) {
  const result = new Array(items.length); let index = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, async () => {
    while (index < items.length) { const at = index++; result[at] = await fn(items[at], at); }
  }));
  return result;
}
function normalizeReasonCode(reason, fallback = 'upstream_unavailable') {
  if (reason == null) return fallback;
  if (typeof reason === 'string') {
    const trimmed = reason.trim();
    return trimmed && trimmed !== '[object Object]' ? trimmed : fallback;
  }
  if (typeof reason === 'object') {
    const raw = typeof reason.code === 'string' ? reason.code.trim()
      : typeof reason.reason === 'string' ? reason.reason.trim() : '';
    return raw && raw !== '[object Object]' ? raw : fallback;
  }
  return fallback;
}

function normalizeResultReason(reason) {
  if (reason == null) return null;
  const code = normalizeReasonCode(reason, 'upstream_unavailable');
  const message = reason && typeof reason === 'object' && typeof reason.message === 'string' && reason.message.trim()
    ? reason.message.trim() : null;
  return { code, message };
}

function presentResult({ observation, latest, events, outcome, reused }, nowMs) {
  // Corrupt future timestamps cannot overrule a real response obtained now.
  const validLatest = latest && Number.isFinite(Date.parse(latest.observedAt)) && Date.parse(latest.observedAt) <= nowMs;
  const superseded = (outcome === 'stale' || outcome === 'duplicate') && validLatest;
  const current = superseded ? { ...observation, status: latest.unknownSince ? 'unknown' : latest.status,
    quote: latest.unknownSince ? null : latest.quote, observedAt: latest.observedAt, reason: latest.lastReason || null } : observation;
  return {
    storeNumber: observation.storeNumber, storeName: observation.storeName || (latest && latest.storeName) || null,
    partNumber: observation.partNumber, status: current.status, quote: current.quote,
    productTitle: observation.productTitle || (latest && latest.productTitle) || null,
    observedAt: current.observedAt, reason: normalizeResultReason(current.reason), statusSince: validLatest ? latest.statusSince : null,
    superseded: Boolean(superseded),
    reused: Boolean((reused || superseded) && current.status !== 'unknown'),
    events: events.map(e => ({ type: e.type, detectedAt: e.detectedAt })),
  };
}
// Read only. Look up the exact historical key inside the authenticated user's
// namespace. Missing, foreign and mismatched requests disclose the same status.
async function recovery(ctx, payload) {
  if (payload.expectedUserKey !== ctx.identity.userKey) throw new ApiError('query_recovery_account', '账号已变化，请重新核对旧查询。');
  const { queryId, kind, partNumber, storeNumbers, dayKey } = payload;
  if (!['live', 'history'].includes(kind) || typeof queryId !== 'string' || !ID_PATTERN.test(queryId)
      || !isProductIdentity(partNumber) || !Array.isArray(storeNumbers) || storeNumbers.length > 100
      || storeNumbers.some(s => typeof s !== 'string' || !/^R\d{3}$/.test(s)) || new Set(storeNumbers).size !== storeNumbers.length
      || (kind === 'live' ? !storeNumbers.length || dayKey !== undefined : !/^\d{4}-\d{2}-\d{2}$/.test(dayKey))) {
    throw new ApiError('invalid_query_id', '旧查询条件无效，请核对原配置。');
  }
  const id = kind === 'history' ? `${ctx.identity.userKey}|history|${queryId}` : `${ctx.identity.userKey}|${queryId}`;
  const record = await ctx.repo.getQuery(id);
  const matched = record && record.userKey === ctx.identity.userKey && record.kind === kind && record.queryId === queryId
    && record.partNumber === partNumber && (kind !== 'history' || record.dayKey === dayKey)
    && Array.isArray(record.storeNumbers) && JSON.stringify([...record.storeNumbers].sort()) === JSON.stringify([...storeNumbers].sort());
  return { userKey: ctx.identity.userKey, status: matched ? 'matched' : 'missing' };
}

async function resumeLegacy(ctx, payload) {
  if (payload.expectedUserKey !== ctx.identity.userKey) throw new ApiError('query_recovery_account', '账号已变化，请重新核对旧查询。');
  if (!['live', 'history'].includes(payload.kind) || !['resume', 'start'].includes(payload.mode)) throw new ApiError('invalid_query_id', '旧查询操作无效。');
  const existingOnly = payload.mode === 'resume';
  if (!existingOnly && (!Number.isSafeInteger(payload.maxCost) || payload.maxCost < 0)) throw new ApiError('invalid_query_id', '请重新确认查询费用。');
  const limits = { existingOnly };
  return payload.kind === 'live' ? pickup(ctx, payload, limits)
    : require('./history').list(ctx, { ...payload, historyQueryId: payload.queryId }, limits);
}

async function pickup(ctx, payload, { existingOnly = false } = {}) {
  const maxCost = queryCostLimit(payload.maxCost);
  if (payload.expectedUserKey !== undefined && payload.expectedUserKey !== ctx.identity.userKey) {
    throw new ApiError('query_account_changed', '账号已变化，请下拉刷新后再查询。');
  }
  const startedAt = Date.now();
  const user = await ensureUser(ctx);
  const { queryId, partNumber, storeNumbers } = validatePayload(ctx, payload, user, existingOnly);
  const target = { queryId, partNumber, storeNumbers: payload.storeNumbers };
  if (isRetiredPartNumber(partNumber)) return settleUnavailablePickup(ctx, target, new ApiError('product_retired', retiredProductMessage(partNumber)));
  const [product, stores] = await Promise.all([ctx.repo.getProduct(partNumber), ctx.repo.getStores(storeNumbers)]);
  if (!product) return settleUnavailablePickup(ctx, target, new ApiError('unknown_product', '该商品不在目录中'));
  if (stores.length !== storeNumbers.length) return settleUnavailablePickup(ctx, target, new ApiError('unknown_store', '存在未知门店编号'));
  return executePickup(ctx, { user, product, queryId, partNumber, storeNumbers, startedAt, existingOnly, maxCost });
}

async function marketCatalog(ctx, payload = {}) {
  const config = ctx.config;
  const ids = config.notifications.templateIds || {};
  let status = null;
  if (config.collector.enabled && MARKETS.some(site => config.internationalMonitoring?.[site.code] === true)) {
    try { status = await ctx.repo.getCollectorStatus(); }
    catch { ctx.log?.warn?.('[markets] monitoring status unavailable'); }
  }
  const worker = status && collectorLiveness(config, status, ctx.now);
  const workerReady = worker && !worker.stale && !['error', 'not_deployed', 'no_lease', 'stopped', 'disabled'].includes(worker.state);
  const compact = payload.format === 'compact-v1';
  const unchanged = compact && payload.ifVersion === catalogVersion;
  const header = compact ? { format: catalog.format, version: catalogVersion, ...(unchanged ? { unchanged: true } : { values: catalog.values }) } : {};
  return { ...header, markets: MARKETS.map(site => {
    const monitorEnabled = config.collector.enabled === true && config.internationalMonitoring?.[site.code] === true;
    const notify = monitorEnabled && config.notifications.enabled === true && config.internationalNotifications?.[site.code] === true;
    const region = monitorEnabled && status?.markets?.[site.code];
    const monitorIntervalMs = region && Number.isSafeInteger(region.intervalMs) && region.intervalMs >= 60000 ? region.intervalMs : null;
    const observed = region ? Date.parse(region.lastSuccessAt) : NaN;
    const oldest = region?.health?.oldestSuccessAt === undefined ? observed : Date.parse(region.health.oldestSuccessAt);
    const monitorStale = !(workerReady && monitorIntervalMs && region.state === 'running' && region.health?.state === 'healthy'
      && oldest <= observed && observed <= ctx.now.getTime() && !(region.admissionUntil > ctx.now.getTime())
      && ctx.now.getTime() - oldest <= observationStaleAfterMs(monitorIntervalMs, worker.mode, config.query.upstreamTimeoutMs));
    const { products, stores, ...metadata } = site;
    const directory = unchanged ? {} : { stores, ...(compact ? { productRows: catalog.regions[site.code] } : { products }) };
    return { ...metadata, ...directory,
      enabled: config.internationalMarkets?.[site.code] === true, memberQueryAvailable: MEMBER_QUERY_MARKETS.includes(site.code), monitorEnabled,
      monitorIntervalMs, monitorStale, monitorLastSuccessAt: Number.isFinite(observed) && observed <= ctx.now.getTime() ? new Date(observed).toISOString() : null,
      notificationsEnabled: notify && isValidTemplateId(ids.restock),
      notificationsEnabledEn: notify && isValidTemplateId(ids.restockEn) && ![ids.restock, ids.soldout, ids.soldoutEn, config.deadlineReminders.templateId].includes(ids.restockEn) };
  }) };
}

async function marketPickup(ctx, payload) {
  const startedAt = Date.now();
  const { market, partNumber, storeNumbers, queryId } = payload;
  const site = findMarket(market);
  if (!site) throw new ApiError('unknown_market', '该站点不在支持范围内。');
  if (payload.expectedUserKey !== ctx.identity.userKey) throw new ApiError('query_account_changed', '账号已变化，请重新确认查询。');
  if (typeof queryId !== 'string' || !ID_PATTERN.test(queryId)) throw new ApiError('invalid_query_id', '查询编号无效。');
  const maxCost = queryCostLimit(payload.maxCost);
  if (typeof partNumber !== 'string' || !/^[A-Z0-9]{5,16}\/A$/.test(partNumber) || !Array.isArray(storeNumbers)
    || storeNumbers.length !== 1 || typeof storeNumbers[0] !== 'string' || !/^R\d{3}$/.test(storeNumbers[0])) {
    throw new ApiError('invalid_market_target', '请在当前站点重新选择商品与门店。');
  }
  const product = findMarketProduct(market, partNumber);
  const store = site.stores.find(store => store.storeNumber === storeNumbers[0]);
  const target = { market, queryId, partNumber, storeNumbers };
  if (!product?.querySupported || !store) return settleUnavailablePickup(ctx, target, new ApiError('invalid_market_target', '请在当前站点重新选择商品与门店。'));
  const user = await ensureUser(ctx);
  const publicQuery = ctx.config.internationalMarkets?.[market] === true;
  const preview = !publicQuery && canPreviewMarket(market, user, ctx.config);
  if (!preview && !canReadMarket(market, user, ctx.config, ctx.clock())) {
    return settleUnavailablePickup(ctx, target, new ApiError('market_disabled', '该站点尚未开放实时查询。'));
  }
  const localProduct = { ...product, freeQueryStartsAt: storeFreeQueryStartsAt(product.freeQueryStartsAt, site.timeZone, store.timeZone) };
  const reply = await executePickup(ctx, { user, product: localProduct, queryId, partNumber, storeNumbers, startedAt, market, maxCost: publicQuery ? maxCost : 0, preview });
  return { ...reply, market, queryId };
}

// Delisting must never start another fetch or lose a debit already attached
// to an exact, owner-bound request. The expiry transaction fences late workers.
async function settleUnavailablePickup(ctx, { market, queryId, partNumber, storeNumbers }, unavailable) {
  const userKey = ctx.identity.userKey;
  const id = userKey + '|' + queryId;
  let record = await ctx.repo.getQuery(id);
  if (!record || record.userKey !== userKey || record.queryId !== queryId || record.kind !== (market ? 'market' : 'live')
    || (record.market || 'CN') !== (market || 'CN') || record.partNumber !== partNumber || !Array.isArray(record.storeNumbers)
    || record.storeNumbers.length !== storeNumbers.length || new Set(storeNumbers).size !== storeNumbers.length
    || !storeNumbers.every(store => record.storeNumbers.includes(store))) throw unavailable;
  const scope = market ? { market, queryId } : { queryId };
  if (record.status === 'pending') {
    if (record.leaseUntil <= ctx.nowIso) {
      await ctx.repo.expireQuery({ id, userKey, nowIso: ctx.nowIso, staleBefore: ctx.nowIso });
      record = await ctx.repo.getQuery(id);
    }
    if (record?.status === 'pending') return { ...scope, ok: false, reason: 'query_in_progress', retryAfterMs: Math.max(1000, Date.parse(record.leaseUntil) - ctx.now.getTime()) };
  }
  if (!record?.response) throw unavailable;
  const owner = await ctx.repo.getUser(userKey);
  return { ...record.response, ...scope, balance: owner.quota.balance, quotaRevision: owner.quota.revision || 0, replayed: true };
}

async function executePickup(ctx, { user, product, queryId, partNumber, storeNumbers, startedAt, market = null, existingOnly = false, maxCost, preview = false }) {
  const remaining = () => typeof ctx.remainingMs === 'function' ? ctx.remainingMs() : Infinity;
  // Slow configuration/account/catalog reads used to be followed by another
  // full 14-second fetch window, exceeding the invocation limit after debit.
  // 1.5.3 clients only preserve uncertain IDs for known error codes. This may
  // be a retry of an already-debited query, so retain that recovery contract.
  if (remaining() <= 7000) throw new ApiError('query_in_progress', '连接耗时较长，本次未继续查询；原编号已保留，请重试确认原结果',
    { reason: 'request_budget_exhausted' });
  const ownerId = randomUUID(); const recordId = `${user._id}|${queryId}`;
  const scope = market ? { kind: 'market', market } : { kind: 'live' };
  const begun = await ctx.repo.beginQuery({ record: { _id: recordId, userKey: user._id, queryId, ...scope, partNumber, storeNumbers }, product, config: ctx.config, ownerId, nowIso: market ? ctx.clock().toISOString() : ctx.nowIso, clock: market ? ctx.clock : undefined, existingOnly, maxCost, preview });
  if (begun.replayed) return { ...begun.record.response, balance: begun.balance, quotaRevision: begun.quotaRevision, replayed: true };
  if (begun.busy) return { ok: false, reason: 'query_in_progress', queryId, retryAfterMs: begun.retryAfterMs, balance: begun.balance, quotaRevision: begun.quotaRevision };
  if (begun.denied) return { ok: false, reason: normalizeReasonCode(begun.denied.reason, 'upstream_unavailable'), retryAfterMs: begun.denied.retryAfterMs || null, restrictionEndsAt: begun.denied.restrictionEndsAt || null, cost: begun.denied.cost, balance: begun.balance, quotaRevision: begun.quotaRevision };
  let response; let refund = false;
  try {
    // Keep six seconds for recording/refund even after slow admission reads.
    const deadline = Math.min(startedAt + 14000, Date.now() + Math.max(0, remaining() - 6000));
    const previewUser = begun.record.privatePreview ? user : null;
    const regionalQuery = market && !previewUser ? { userKey: user._id, charged: begun.record.charged, product, clock: ctx.clock } : null;
    const batches = await mapLimit(storeNumbers, 3, store => sharedQueryPickup(ctx, store, partNumber, deadline, product, market, previewUser, regionalQuery));
    // A denied request is not an upstream observation and must not alter history.
    const recorded = batches.flatMap(batch => batch.record.budgetDenied
      ? batch.observations.map(observation => ({ observation, latest: null, events: [], outcome: 'not_sampled' }))
      : batch.recorded);
    // A manual reply may lose the persistence race to a later automatic sample.
    // Settle the query using the exact same observations the user receives.
    const results = recorded.map(item => ({
      ...presentResult(item, ctx.clock().getTime()), ...(market ? { market } : {}),
    }));
    const allUnknown = results.every(r => r.status === 'unknown');
    const allShared = results.length > 0 && results.every(r => r.reused);
    const sharedResult = results.some(r => r.reused);
    const hasNewValidResult = results.some(r => !r.reused && r.status !== 'unknown');
    refund = !hasNewValidResult;
    const retryAt = Math.max(0, ...batches.map(batch => Number(batch.record.retryAt) || 0));
    const guardReason = batches.find(batch => batch.record.budgetDenied)?.record.error.message
      || (retryAt > ctx.clock().getTime() ? 'upstream_paused' : null);
    const reason = ['upstream_paused', 'query_refresh_pending', 'upstream_unavailable', 'market_disabled', 'new_product_restricted', 'query_cost_changed'].includes(guardReason) ? guardReason
      : ['daily_budget', 'minute_budget', 'capacity_wait'].includes(guardReason) ? 'upstream_budget_limited' : 'upstream_unavailable';
    response = { ok: !allUnknown, reason: allUnknown ? reason : null, queryId,
      sharedResult, allShared, billingReason: refund && sharedResult ? 'shared_result_no_charge' : refund ? 'no_valid_result' : null,
      budgetScope: guardReason === 'daily_budget' ? 'daily' : guardReason === 'minute_budget' ? 'minute' : guardReason === 'capacity_wait' ? 'continuous' : null,
      retryAfterMs: Math.max(0, retryAt - ctx.clock().getTime()), partial: !allUnknown && results.some(item => item.status === 'unknown'),
      product: { partNumber: product.partNumber, title: product.title, model: product.model, familyName: product.familyName },
      results, queriedAt: ctx.nowIso,
      transport: batches.map((batch, i) => ({ storeNumber: storeNumbers[i], httpStatus: batch.record.httpStatus, elapsedMs: batch.record.elapsedMs, error: batch.record.error ? batch.record.error.message : null })),
    };
  } catch (error) {
    ctx.log.error('[query] execution failed; compensating', error && error.message);
    refund = true; response = { ok: false, reason: 'query_failed', queryId, results: [], queriedAt: ctx.nowIso, transport: [] };
  }
  const finished = await ctx.repo.finishQuery({ id: recordId, ownerId, response, refund, nowIso: ctx.clock().toISOString() });
  if (finished.stale) return { ok: false, reason: 'query_in_progress', queryId, retryAfterMs: 1000 };
  return finished.response;
}
async function recent(ctx, payload) {
  const user = await ensureUser(ctx);
  const limit = Math.max(1, Math.min(50, Math.floor(Number(payload.limit) || 10)));
  const list = await ctx.repo.listQueries(user._id, limit, 'live');
  return { queries: list.map(q => ({ queryId: q.queryId, partNumber: q.partNumber, storeNumbers: q.storeNumbers, status: q.status, createdAt: q.createdAt, summary: q.response ? (q.response.results || []).map(r => ({ storeNumber: r.storeNumber, storeName: r.storeName, status: r.status })) : [], productTitle: q.response && q.response.product ? q.response.product.title : null })) };
}
module.exports = { pickup, marketCatalog, marketPickup, recent, recovery, resumeLegacy, recordObservations, validatePayload };

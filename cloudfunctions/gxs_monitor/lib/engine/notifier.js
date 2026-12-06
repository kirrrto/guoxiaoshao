'use strict';
/**
 * Turn recognised events into notification tasks and send them.
 *
 * Matching is re-checked at send time (membership, follow active, DND,
 * global switch, subscription credit) — never trusted from when the follow
 * was created. One user receives at most one task per event even when several
 * of their follows overlap. Task ids are deterministic so retries dedupe.
 *
 * Sending is injected (`sendImpl`) so this module has no WeChat dependency;
 * the worker passes the sender authenticated for the consumer mini program.
 */
const { NOTIFIABLE_TYPES, targetKeyOf } = require('./events');
const { subscriptionResponseCode } = require('./wechat-sender');
const { canUseReminders, reminderBlockReason, followAllowance } = require('../rules/membership');
const { loadFollowPolicy, isRetiredMainlandTarget } = require('../rules/follow-access');
const { suppressDndEvent } = require('../rules/dnd');
const { isValidTemplateId } = require('../config');
const { targetSnapshot } = require('../notification-target');

const TASK_STATUS = Object.freeze({ pending: 'pending', sending: 'sending', accepted: 'accepted', failed: 'failed', uncertain: 'uncertain', skipped: 'skipped' });

function taskId(userKey, eventId) {
  return `${userKey}|${eventId}`;
}

/** The alert an event sends: 'restock', 'soldout' (needs its own template) or null. */
function alertKind(type) {
  if (NOTIFIABLE_TYPES.has(type) || type === 'current_available') return 'restock';
  if (type === 'became_unavailable') return 'soldout';
  return null;
}

function templateIdFor(kind, config, language) {
  const ids = config.notifications.templateIds || {};
  if (language === 'en') return kind === 'restock' ? ids.restockEn || null : null;
  return ids[kind] || null;
}

function marketDeliveryEnabled(config, market) {
  return config.collector.enabled && config.internationalMonitoring?.[market] === true && config.internationalNotifications?.[market] === true;
}

function marketTargetListed({ market, partNumber, storeNumber }) {
  const { findMarket, findMarketProduct } = require('../markets');
  return Boolean(findMarketProduct(market, partNumber)?.monitorSupported
    && findMarket(market)?.stores.some(store => store.storeNumber === storeNumber));
}

const DEFAULT_FIELDS = Object.freeze({ product: 'thing1', store: 'thing2', time: 'time3', status: 'thing4' });

/**
 * Build tasks for one batch of events. `follows` are active follows (any user),
 * `users` a Map userKey → user. Returns tasks including skipped ones with reasons,
 * so the audit trail explains every non-delivery.
 */
function buildTasks({ events, follows, users, config, now }) {
  const tasks = [];
  for (const event of events) {
    const kind = alertKind(event.type);
    if (!kind) continue;
    const market = event.market || 'CN';
    const regional = market !== 'CN';
    if (isRetiredMainlandTarget(event)) continue;
    if (regional && (event.type !== 'restock_confirmed' || event.previousStatus !== 'unavailable'
      || !marketDeliveryEnabled(config, market) || !marketTargetListed(event))) continue;
    // Sold-out alerts are optional: without their own template none are planned.
    if (kind === 'soldout' && !isValidTemplateId(templateIdFor(kind, config))) continue;
    const matching = follows.filter(f => (f.market || 'CN') === market && f.partNumber === event.partNumber && f.storeNumbers.includes(event.storeNumber));
    const seen = new Set();
    for (const follow of matching) {
      if (seen.has(follow.userKey) || (regional && Date.parse(follow.createdAt) > Date.parse(event.detectedAt))) continue;
      seen.add(follow.userKey);
      const user = users.get(follow.userKey);
      const language = regional && follow.language === 'en' ? 'en' : 'zh-CN';
      const templateId = templateIdFor(kind, config, language);
      const remindersAllowed = user && canUseReminders(user, now, config);
      if (kind === 'soldout' && user && !remindersAllowed) continue;
      const base = {
        _id: taskId(follow.userKey, event._id), userKey: follow.userKey, followId: follow._id, eventId: event._id, eventType: event.type,
        partNumber: event.partNumber, storeNumber: event.storeNumber, storeName: event.storeName || null, productTitle: event.productTitle || follow.productTitle || null,
        targetSnapshot: targetSnapshot(follow),
        ...(regional ? { market, language } : {}),
        detectedAt: event.detectedAt, stockStatusSince: event.stockStatusSince || event.detectedAt,
        availabilityEpisodeSince: event.availabilityEpisodeSince || event.stockStatusSince || event.detectedAt,
        createdAt: now.toISOString(), templateId: templateId || null, status: TASK_STATUS.pending, reason: null, sentAt: null, attempts: 0,
      };
      const skip = reason => tasks.push({ ...base, status: TASK_STATUS.skipped, reason });
      if (!config.notifications.enabled) { skip('notifications_disabled'); continue; }
      if (!isValidTemplateId(templateId)) { skip('template_missing'); continue; }
      if (!user) { skip('user_missing'); continue; }
      if (!remindersAllowed) { skip(reminderBlockReason(user)); continue; }
      if (follow.status !== 'active') { skip('follow_not_active'); continue; }
      const allowance = followAllowance(user, follow, follows, now, config);
      if (!allowance.eligibleStoreNumbers.includes(event.storeNumber)) { skip(allowance.marketPlanRequired ? 'market_watch_plan_required' : 'plan_limit'); continue; }
      if (user.settings && user.settings.notifyEnabled === false) { skip('user_disabled'); continue; }
      const dnd = user.settings && user.settings.dnd;
      if (suppressDndEvent(dnd, now, event.detectedAt)) { skip('dnd'); continue; }
      const sub = user.subscriptions && user.subscriptions[templateId];
      if (!sub || sub.credits <= 0) { skip('no_subscription_credit'); continue; }
      tasks.push(base);
    }
  }
  return tasks;
}

const plainText = value => String(value || '').replace(/<[^>]+>/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (value, max) => Array.from(plainText(value)).slice(0, max).join('') || '—';
const fitsThing = value => value && Array.from(value).length <= 20;

/** Keep the exact capacity and colour together; use SKU if a full descriptor cannot fit. */
function compactProduct(task) {
  const title = plainText(task.productTitle);
  const compact = title.replace(/(\d+(?:\.\d+)?)\s*GB\b/gi, '$1G').replace(/(\d+(?:\.\d+)?)\s*TB\b/gi, '$1T').replace(/Pro\s+Max/g, 'ProMax');
  const withoutBrand = compact.replace(/^iPhone\s*/i, '').replace(/勃艮第酒红色/g, '酒红色');
  const candidate = [title, compact, withoutBrand].find(fitsThing);
  return candidate || clip(task.partNumber || title, 20);
}

function englishRegionalProduct(product, partNumber) {
  if (!product) return clip(partNumber, 20);
  const title = compactProduct({ productTitle: product.titleEn, partNumber });
  if (title !== partNumber) return title;
  const model = plainText(product.modelEn || product.model);
  if (product.category === 'iphone' && product.capacity && product.colorEn) {
    const phone = model.replace(/^iPhone /, '').replace(' Pro Max', 'PM');
    const storage = product.capacity.replace(/([GT])B$/, '$1');
    const label = [phone, storage, product.colorEn].join(' ');
    if (fitsThing(label)) return label;
  }
  // Model plus the full local SKU distinguishes glass, radio, chip and GPU
  // configurations even when their English titles cannot fit the template.
  const short = model.replace(/ \(PROLED XDR\)/, '').replace('MacBook Air', 'MBA').replace('MacBook Pro', 'MBP')
    .replace('Studio Display XDR', 'Studio XDR').replace('Studio Display', 'Display');
  const labels = [model, short, short.replace(/\s+(?=\d)/g, ''), short.replace(/\s+/g, ''), model.split(' ')[0]]
    .map(name => name + ' ' + partNumber);
  return labels.find(fitsThing) || clip(partNumber, 20);
}

/** WeChat rejects overlong thing fields; keep all values within the documented limits. */
function buildMessage(task, config) {
  const time = new Date(task.detectedAt);
  const regional = task.market && task.market !== 'CN';
  const english = regional && task.language === 'en';
  const marketsModule = regional ? require('../markets') : null;
  const market = marketsModule ? marketsModule.findMarket(task.market) : null;
  const store = market?.stores.find(item => item.storeNumber === task.storeNumber);
  const offsetHours = regional
    ? marketsModule.zoneOffsetHours(time.getTime(), store?.timeZone || market?.timeZone)
    : 8;
  const local = new Date(time.getTime() + offsetHours * 3600000);
  const hh = String(local.getUTCHours()).padStart(2, '0');
  const mm = String(local.getUTCMinutes()).padStart(2, '0');
  const ss = String(local.getUTCSeconds()).padStart(2, '0');
  const wording = { first_seen_available: '发现可取货', restock_confirmed: '确认补货', recovered_available: '恢复可取货', current_available: '当前可取货' }[task.eventType] || '可取货';
  const soldOut = alertKind(task.eventType) === 'soldout';
  const fields = { ...DEFAULT_FIELDS, ...((soldOut ? config.notifications.soldoutFields : config.notifications.templateFields) || {}) };
  const page = regional ? `pages/markets/index?market=${task.market}&partNumber=${encodeURIComponent(task.partNumber)}&storeNumber=${encodeURIComponent(task.storeNumber)}` : config.notifications.page || 'pages/follow/index';
  const values = {
    product: compactProduct(task),
    store: clip(task.storeName || task.storeNumber, 20),
    time: english ? local.toISOString().slice(0, 19).replace('T', ' ') : `${local.getUTCFullYear()}年${local.getUTCMonth() + 1}月${local.getUTCDate()}日 ${hh}:${mm}:${ss}`,
    // Template 524 calls this slot "预约项目". Describe the real watch item,
    // without fabricating an order, reservation or a successful purchase.
    status: soldOut ? (fields.status && fields.status.startsWith('phrase') ? '已断货' : '已断货，本轮补货结束')
      : config.notifications.contentMode === 'watch_item' ? '商品到货关注' : wording,
    // "到货数量": Apple shows that a store can hand one over today, never how many.
    // Sold out: nothing left for pickup, which a number field states as 0.
    quantity: soldOut ? (!fields.quantity ? null : fields.quantity.startsWith('number') ? '0' : fields.quantity.startsWith('phrase') ? '无货' : '暂无现货')
      : fields.quantity && fields.quantity.startsWith('phrase') ? '有现货' : '有现货，具体数量以门店为准',
  };
  if (regional) {
    if (english) {
      const storeName = store?.nameEn || task.storeNumber;
      const shortEn = store?.shortNameEn || storeName;
      values.store = [`${task.market} · ${storeName}`, `${task.market} · ${shortEn}`, storeName, shortEn].find(fitsThing) || clip(shortEn, 20);
      values.product = englishRegionalProduct(marketsModule.findMarketProduct(task.market, task.partNumber), task.partNumber);
      values.status = fields.status?.startsWith('phrase') ? 'Ready' : 'Available for pickup';
      if (fields.quantity) values.quantity = fields.quantity.startsWith('phrase') ? 'Ready' : 'Available for pickup';
    } else {
      const zhName = store?.name || task.storeNumber;
      const shortZh = store?.shortName || store?.shortNameEn || zhName;
      const regionName = market?.name || task.market;
      values.store = [`${regionName} · ${zhName}`, `${regionName} · ${shortZh}`, zhName, shortZh].find(fitsThing) || clip(shortZh, 20);
    }
  }
  const data = {};
  for (const [slot, key] of Object.entries(fields)) if (key) data[key] = { value: values[slot] };
  return {
    templateId: task.templateId,
    // The follow page reads this alert back by event ID, scoped to the account that opens it.
    page: task.eventId ? `${page}${page.includes('?') ? '&' : '?'}eid=${encodeURIComponent(task.eventId)}` : page,
    data,
  };
}

/**
 * Send one pending task. Result statuses:
 *  accepted  — WeChat accepted the message (errcode 0);
 *  failed    — WeChat rejected it (invalid template, user refused, quota…);
 *  uncertain — transport timeout/exception: the message may or may not have
 *              been accepted, so it is NOT retried blindly.
 */
function skipReason({ task, user, follow, config, now, senderAppid }) {
  const settings = user && user.settings;
  if (!config.notifications.enabled) return 'notifications_disabled';
  const kind = alertKind(task.eventType) || 'restock';
  if (isRetiredMainlandTarget(task)) return 'product_retired';
  if (task.market && task.market !== 'CN') {
    if (!marketDeliveryEnabled(config, task.market) || task.eventType !== 'restock_confirmed') return 'market_notifications_disabled';
    if (!marketTargetListed(task)) return 'invalid_market_target';
    if (task.market !== follow?.market || (follow.language || 'zh-CN') !== (task.language || 'zh-CN')
      || !require('../notification-target').matchesNotificationTarget(task, follow)) return 'follow_not_active';
  }
  if (!isValidTemplateId(task.templateId) || templateIdFor(kind, config, task.language) !== task.templateId) return 'template_changed';
  if (!user) return 'member_expired';
  if (!canUseReminders(user, now, config)) return reminderBlockReason(user);
  if (senderAppid && user.appid !== senderAppid) return 'consumer_appid_mismatch';
  if (!user.openid) return 'openid_missing';
  if (!follow || follow.status !== 'active' || follow.userKey !== task.userKey || follow.partNumber !== task.partNumber || !follow.storeNumbers.includes(task.storeNumber)) return 'follow_not_active';
  const allowance = followAllowance(user, follow, [follow], now, config);
  if (!allowance.eligibleStoreNumbers.includes(task.storeNumber)) return allowance.marketPlanRequired ? 'market_watch_plan_required' : 'plan_limit';
  if (settings && settings.notifyEnabled === false) return 'user_disabled';
  if (suppressDndEvent(settings && settings.dnd, now, task.detectedAt)) return 'dnd';
  const detectedAt = Date.parse(task.detectedAt);
  if (!Number.isFinite(detectedAt) || detectedAt > now.getTime() + 30000) return 'event_invalid_time';
  if (now.getTime() - detectedAt > (config.notifications.maxEventAgeSeconds || 120) * 1000) return 'event_expired';
  return null;
}

function observationSkipReason(task, latest, now, config) {
  if (!latest) return 'event_unconfirmed';
  const observedAt = Date.parse(latest.observedAt), knownAt = Date.parse(latest.knownAt);
  const streakSince = Date.parse(latest.knownStreakSince || task.stockStatusSince || task.detectedAt);
  const futureBoundary = now.getTime() + 30000;
  if (![observedAt, knownAt, streakSince].every(value => Number.isFinite(value) && value <= futureBoundary)
    || knownAt > observedAt) return 'event_unconfirmed';
  const matchingStatus = alertKind(task.eventType) === 'soldout'
    ? ['unavailable', 'ineligible', 'pending'].includes(latest.status) : latest.status === 'available';
  if (latest.statusSince !== (task.stockStatusSince || task.detectedAt) || !matchingStatus) return 'event_superseded';
  const immediateRestock = config?.notifications?.restockConfirmation === 'immediate'
    && (!task.market || task.market === 'CN')
    && alertKind(task.eventType) === 'restock'
    && task.eventType !== 'current_available';
  if (latest.unknownSince || !(immediateRestock ? knownAt >= streakSince : knownAt > streakSince)) return 'event_unconfirmed';
  if (config && now.getTime() - knownAt > Math.min(config.collector.continuityGapMs,
    (config.notifications.maxEventAgeSeconds || 120) * 1000)) return 'event_expired';
  return null;
}

/** A claimed task is never replayed after an ambiguous send or worker crash. */
async function sendTask({ task, config, sendImpl, repo, now, ownerId = 'notifier', clock = () => now, beforeSend = async () => true, remainingMs = () => Infinity }) {
  if (!sendImpl || sendImpl.enabled === false) return { ...task, deliveryDisabled: sendImpl ? sendImpl.disabledReason : 'sender_missing' };
  if (remainingMs() <= 1000) return task;
  const claim = await repo.claimNotification({ id: task._id, ownerId, now: now.toISOString(), leaseUntil: new Date(now.getTime() + 60000).toISOString() });
  if (!claim.claimed) return claim.task || task;
  task = claim.task;
  const finish = async patch => {
    if (typeof repo.finishNotification === 'function') {
      const done = await repo.finishNotification({ id: task._id, ownerId, patch });
      return done && done.task ? done.task : { ...task, ...patch };
    }
    await repo.updateNotification(task._id, patch);
    return { ...task, ...patch };
  };
  const claimAlive = () => Number.isFinite(Date.parse(task.leaseUntil)) && Date.parse(task.leaseUntil) > clock().getTime();
  const sendBudgetMs = () => Math.max(0, Math.min(remainingMs(), Date.parse(task.leaseUntil) - clock().getTime()));
  const canStart = async () => claimAlive() && sendBudgetMs() > 1000 && await beforeSend() && claimAlive() && sendBudgetMs() > 1000;
  const defer = async () => !claimAlive() ? await repo.getNotification(task._id) || task : finish({ status: TASK_STATUS.pending, reason: 'send_deferred', ownerId: null, leaseUntil: null, sentAt: null,
    subscriptionReserved: false, subscriptionReleased: false, subscriptionInvalidated: false, subscriptionTemplateId: null,
    subscriptionCreditSequence: null, subscriptionCreditHighWater: null, cooldownId: null });
  // Read after the claim, rather than trusting task-planning snapshots.
  let user = await repo.getUser(task.userKey);
  let follow = await repo.getFollow(task.followId);
  user = await loadFollowPolicy(repo, user, follow ? [follow] : [], clock());
  const { mergeConfig } = require('../config');
  config = mergeConfig(await repo.getConfig());
  now = clock();
  const reason = skipReason({ task, user, follow, config, now, senderAppid: sendImpl.appid || config.notifications.consumerAppId });
  // Once the claim expires another worker may have reconciled it to uncertain.
  // The old owner must neither send nor turn that durable barrier into pending.
  if (!claimAlive()) return await repo.getNotification(task._id) || task;
  if (reason) return finish({ status: TASK_STATUS.skipped, reason, sentAt: null });
  const [latest] = await repo.getLatest([targetKeyOf(task.storeNumber, task.partNumber, task.market)]);
  if (!claimAlive()) return await repo.getNotification(task._id) || task;
  const observationReason = observationSkipReason(task, latest, clock(), config);
  if (observationReason) return finish({ status: TASK_STATUS.skipped, reason: observationReason, sentAt: null });
  if (!await canStart()) return defer();
  // Restock and sold-out alerts cool down separately, so one never blocks the other.
  const targetKey = `${alertKind(task.eventType) === 'soldout' ? 'soldout|' : ''}${targetKeyOf(task.storeNumber, task.partNumber, task.market)}`;
  const reservation = await repo.reserveSubscriptionCredit({ userKey: task.userKey, templateId: task.templateId, taskId: task._id, now: now.toISOString(), targetKey, cooldownMinutes: config.notifications.cooldownMinutes || 0 });
  if (!reservation.reserved) return finish({ status: TASK_STATUS.skipped, reason: reservation.reason || 'no_subscription_credit', sentAt: null });
  const release = async () => {
    await repo.releaseSubscriptionCredit({ userKey: task.userKey, templateId: task.templateId, taskId: task._id, now: clock().toISOString() });
    await repo.settleFirstReminder({ userKey: task.userKey, taskId: task._id, sent: false, now: clock().toISOString() });
  };
  // A reservation transaction may outlast the worker's deadline or lease.
  // No message endpoint has been called yet, so refund and defer safely.
  if (!await canStart()) {
    await release();
    if (!claimAlive()) return await repo.getNotification(task._id) || task;
    return defer();
  }
  // Planning and credit reservation can take time. A once-confirmed restock
  // may have reversed or become unknown while the task waited in the outbox.
  // Renew before rereading policy and stock: awaiting renewal after these
  // snapshots would allow a newly paused follow or unknown sample to be sent.
  const leaseReady = await canStart();
  const regional = Boolean(task.market && task.market !== 'CN');
  const verify = async () => {
    user = await repo.getUser(task.userKey);
    if (!regional) follow = await repo.getFollow(task.followId);
    user = await loadFollowPolicy(repo, user, follow ? [follow] : [], clock());
    config = mergeConfig(await repo.getConfig());
    let currentLatest;
    if (regional) {
      ({ follow, latest: currentLatest } = await repo.getRegionalNotificationTarget(task));
    } else {
      [currentLatest] = await repo.getLatest([targetKeyOf(task.storeNumber, task.partNumber, task.market)]);
    }
    return skipReason({ task, user, follow, config, now: clock(), senderAppid: sendImpl.appid || config.notifications.consumerAppId })
      || observationSkipReason(task, currentLatest, clock(), config);
  };
  const finishWithoutSend = async reason => {
    await release();
    if (!claimAlive()) return await repo.getNotification(task._id) || task;
    return reason ? finish({ status: TASK_STATUS.skipped, reason, sentAt: null }) : defer();
  };
  const finalReason = await verify();
  if (!leaseReady || !claimAlive() || sendBudgetMs() <= 1000 || finalReason) return finishWithoutSend(finalReason);
  const timeoutMs = Math.max(1, Math.min(8000, Math.floor(sendBudgetMs()) - 1000));
  let tokenWaitReason;
  const afterTokenRefresh = regional ? async () => {
    tokenWaitReason = await verify();
    return !tokenWaitReason && claimAlive() && sendBudgetMs() > 1000;
  } : undefined;
  let outcome;
  try {
    const response = await sendImpl({ touser: user.openid, appid: user.appid, ...buildMessage(task, config), miniprogramState: config.notifications.miniprogramState || 'formal', lang: task.market && task.language === 'en' ? 'en' : 'zh_CN' }, { timeoutMs, afterTokenRefresh });
    const code = subscriptionResponseCode(response);
    if (code === null) outcome = { status: TASK_STATUS.uncertain, reason: 'invalid_platform_response' };
    else if (code === 0) outcome = { status: TASK_STATUS.accepted, reason: null };
    else outcome = { status: TASK_STATUS.failed, reason: code === 43101 ? 'subscription_authorization_expired' : `wx_${code}`,
      retryable: [-1, 40001, 40014, 42001, 45009, 45011].includes(code) };
  } catch (error) {
    if (regional && error?.definitelyNotSent && error.code === 'wechat_preflight_cancelled') return finishWithoutSend(tokenWaitReason);
    // Unknown exceptions after handing off may already have delivered. Only an
    // adapter explicitly proving the send never started can release the credit.
    outcome = { status: error && error.definitelyNotSent ? TASK_STATUS.failed : TASK_STATUS.uncertain,
      reason: error && error.code || 'send_transport_error', retryable: Boolean(error && error.definitelyNotSent) };
  }
  if (outcome.retryable) {
    const baseMs = ['wx_45009', 'wx_45011'].includes(outcome.reason) ? 300000 : 30000;
    outcome.retryAfterAt = new Date(clock().getTime() + Math.min(900000, baseMs * 2 ** Math.min(task.attempts || 0, 5))).toISOString();
  }
  // A possibly delivered alert counts as the account's first; a failure frees the trial lock.
  await repo.settleFirstReminder({ userKey: task.userKey, taskId: task._id, sent: outcome.status !== TASK_STATUS.failed, now: clock().toISOString() });
  if (outcome.status === TASK_STATUS.failed) {
    const creditAction = outcome.reason === 'subscription_authorization_expired' ? repo.invalidateSubscriptionCredit : repo.releaseSubscriptionCredit;
    await creditAction({ userKey: task.userKey, templateId: task.templateId, taskId: task._id, now: clock().toISOString() });
  }
  return finish({ ...outcome, attempts: (task.attempts || 0) + 1, sentAt: clock().toISOString() });
}

module.exports = { TASK_STATUS, taskId, alertKind, buildTasks, buildMessage, compactProduct, sendTask, skipReason };

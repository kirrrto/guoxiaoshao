'use strict';
const { ApiError } = require('../errors');
const { dayKey } = require('../time');
const { MEMBER_QUERY_MARKETS } = require('../rules/regional-query-access');
const { membershipSnapshot, accountLimits } = require('../rules/membership');
const { ensurePlanMetadata, ensureOutageCompensation, ensureLaunchCelebrationGift } = require('../rules/member-plan');
const { resolveConfig, legacyTaskEvidence, NON_REWARD_CREDITS } = require('../rules/quota');
const { maskOpenid } = require('../identity');
const { monitoringSnapshot } = require('../monitor-readiness');
const { paymentProduct, paymentProducts } = require('../payment/service');
const { runtimeFor } = require('../growth-policy');
const { validateDndPeriods, MAX_DND_PERIODS } = require('../rules/dnd');

// Older services and cached bootstraps may return these retired announcements.
const RETIRED_NOTICE_IDS = new Set([
  'mac-launch-celebration-2026-10-28', 'mac-catalog-2026-10-30',
  'ipad-mini-catalog-2026-10-27', 'outage-compensation-2026-10-21',
]);

function noticeExpiresAt(raw) {
  const configured = raw.expiresAt ? Date.parse(raw.expiresAt) : NaN;
  const published = typeof raw.publishedAt === 'string' ? raw.publishedAt.trim() : '';
  // Compatibility for the dated incident whose legacy runtime row had no end.
  // Keep in sync with miniprogram/utils/query-notice.js; never retire later rows.
  if (typeof raw.title !== 'string' || raw.title.trim() !== '接口限流说明'
    || !(/(?:z|[+-]\d{2}:?\d{2})$/i.test(published) && Date.parse(published) === Date.parse('2026-10-16T14:00:00+08:00')
      || /^2026-10-16[ T]14:00(?::00)?$/.test(published))) return raw.expiresAt || null;
  const confirmedEnd = '2026-10-16T20:20:00+08:00';
  return Number.isFinite(configured) && configured < Date.parse(confirmedEnd) ? raw.expiresAt : confirmedEnd;
}

function retiredNotice(raw) {
  if (!raw) return false;
  if (RETIRED_NOTICE_IDS.has(raw.id)) return true;
  if (raw.kind === 'maintenance' || raw.kind === 'warn') return false;
  const text = typeof raw === 'string' ? raw.trim() : typeof raw.text === 'string' ? raw.text.trim() : '';
  return raw.title === '庆祝苹果 Mac 新品发布 · 会员礼遇与目录更新'
    || text.includes('10 月 28 日会员礼遇')
    || text.startsWith('因昨晚服务器故障，目前查询与监测服务已恢复。今日（10 月 21 日）')
    || text.startsWith('苹果商店已上架新款 iPad mini（A20 Pro），老款取货接口已停用。')
    || text.startsWith('新款 MacBook Pro、iMac 与 Mac Studio 配置已同步。Mac Studio 官网定制款');
}

function liveAnnouncement(raw, now) {
  if (!raw || retiredNotice(raw)) return null;
  if (typeof raw === 'string') return raw.trim() ? raw : null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) return null;
  const startsAt = raw.startsAt ? Date.parse(raw.startsAt) : null;
  const expiry = noticeExpiresAt(raw);
  const expiresAt = expiry ? Date.parse(expiry) : null;
  const t = now instanceof Date ? now.getTime() : Number.isFinite(now) ? now : Date.now();
  if (Number.isFinite(startsAt) && t < startsAt) return null;
  if (Number.isFinite(expiresAt) && t >= expiresAt) return null;
  return { text, kind: ['notice', 'maintenance', 'recovery', 'warn'].includes(raw.kind) ? raw.kind : 'notice', startsAt: raw.startsAt || null, expiresAt: expiry,
    ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim().slice(0, 40) } : {}),
    ...(typeof raw.titleEn === 'string' && raw.titleEn.trim() ? { titleEn: raw.titleEn.trim().slice(0, 120) } : {}),
    ...(typeof raw.textEn === 'string' && raw.textEn.trim() ? { textEn: raw.textEn.trim().slice(0, 2000) } : {}) };
}

/** Notice-board rows; same expiry rules as the banner announcement. */
function liveNotices(raw, now) {
  if (!Array.isArray(raw)) return [];
  const t = now instanceof Date ? now.getTime() : Number.isFinite(now) ? now : Date.now();
  const out = [];
  for (const item of raw) {
    const live = liveAnnouncement(item, t);
    if (!live) continue;
    out.push({
      id: item && typeof item.id === 'string' ? item.id.slice(0, 64) : '',
      title: item && typeof item.title === 'string' ? item.title.slice(0, 40) : '',
      publishedAt: item && typeof item.publishedAt === 'string' ? item.publishedAt.slice(0, 32) : '',
      ...live,
    });
  }
  return out;
}

function newUser(identity, nowIso) {
  return {
    _id: identity.userKey,
    appid: identity.appid,
    openid: identity.openid,
    createdAt: nowIso,
    lastSeenAt: nowIso,
    membership: { expiresAt: null, source: null, updatedAt: null },
    quota: { balance: 0, updatedAt: nowIso, dailyRewardSnapshot: { version: 1, dayKey: dayKey(nowIso), grantedToday: 0, signedInToday: false, tasksDoneToday: [] } },
    followIndex: [],
    settings: { dnd: { enabled: false, startMinute: 23 * 60, endMinute: 8 * 60 }, notifyEnabled: true },
    subscriptions: {},
    stats: { queries: 0 },
  };
}

/** Load or lazily create the caller's user document; operator calls have no user. */
async function ensureUser(ctx) {
  if (!ctx.identity.userKey) throw new ApiError('user_required', '该操作需要小程序用户身份');
  let user = await ctx.repo.getUser(ctx.identity.userKey);
  if (!user) user = await ctx.repo.createUser(newUser(ctx.identity, ctx.nowIso));
  user = await ensurePlanMetadata(ctx.repo, user);
  user = await ensureOutageCompensation(ctx.repo, user, ctx.now);
  return ensureLaunchCelebrationGift(ctx.repo, user, ctx.now);
}

async function touchUser(ctx, user) {
  const last = user.lastSeenAt ? Date.parse(user.lastSeenAt) : 0;
  if (ctx.now.getTime() - last > 10 * 60 * 1000) {
    try {
      await ctx.repo.updateUser(user._id, { lastSeenAt: ctx.nowIso });
    } catch {
      // This timestamp is for operator visibility, not account authorization.
      // Keep required account reads strict and retry the touch on a later visit.
      try {
        if (ctx.log && typeof ctx.log.warn === 'function') ctx.log.warn('[bootstrap] last-seen update deferred');
      } catch { /* Logging cannot make this optional timestamp mandatory. */ }
    }
  }
}

async function quotaSnapshot(ctx, user) {
  const cfg = resolveConfig(ctx.config.quota);
  const today = dayKey(ctx.now);
  const stored = user.quota && user.quota.dailyRewardSnapshot;
  // This summary is updated with the reward ledger in the same transaction.
  // Once a v1 snapshot exists from an earlier Beijing day and no reward has been
  // recorded for today, today's rewards are guaranteed empty without querying ledger.
  let summary = stored && stored.version === 1 && stored.dayKey === today ? stored : null;
  if (!summary && stored && stored.version === 1 && stored.dayKey < today
    && (!user.quota || !user.quota.rewardDay || user.quota.rewardDay < today)) {
    summary = { grantedToday: 0, signedInToday: false, tasksDoneToday: [] };
  }
  if (!summary) {
    const entries = await ctx.repo.listLedger(user._id, { dayKey: today, limit: Infinity, rewardsOnly: true });
    summary = {
      grantedToday: entries.filter(e => e.delta > 0 && !NON_REWARD_CREDITS.includes(e.type)).reduce((sum, e) => sum + e.delta, 0),
      signedInToday: entries.some(e => e.type === 'signin_reward'),
      tasksDoneToday: [...new Set(entries.filter(e => e.type === 'task_reward').map(e => e.taskId))],
    };
  }
  const legacyEvidence = legacyTaskEvidence(user, today);
  return {
    balance: (user.quota && user.quota.balance) || 0,
    revision: user.quota && Number.isInteger(user.quota.revision) ? user.quota.revision : 0,
    grantedToday: Math.max(summary.grantedToday || 0, user.quota && user.quota.rewardDay === today ? user.quota.grantedToday || 0 : 0),
    dailyGrantCap: legacyEvidence ? cfg.dailyGrantCap : cfg.signinReward,
    balanceCap: cfg.balanceCap,
    queryCost: cfg.queryCost,
    historyCost: cfg.historyCost,
    signedInToday: summary.signedInToday,
    tasksDoneToday: summary.tasksDoneToday,
    tasksViewedToday: legacyEvidence ? ['view_history'] : [],
    dayKey: today,
  };
}

/** Ledgers from the 2026-09-22 build issued more tickets than accepts; see repairInflatedCredits. */
async function repairInflatedSubscriptions(ctx, user) {
  const needsRepair = sub => sub && sub.creditLedger && !sub.poolRepairedAt
    && Number(sub.creditLedger.sequence) > (Number.isSafeInteger(sub.accepted) ? sub.accepted : 0);
  const inflated = Object.entries(user.subscriptions || {}).filter(([, sub]) => needsRepair(sub));
  for (const [templateId, initial] of inflated) {
    let subscription = initial;
    for (let attempt = 0; attempt < 3 && needsRepair(subscription); attempt++) {
      // Reserved and uncertain sends already occupy permission, even before an
      // accepted response. The transaction rejects a stale ledger snapshot.
      const usedCredits = await ctx.repo.countSubscriptionRepairUsage({ userKey: user._id, templateId });
      const result = await ctx.repo.repairInflatedCredits({ userKey: user._id, templateId, usedCredits,
        expectedSubscription: subscription, now: ctx.nowIso });
      if (!result.retry) break;
      const latest = await ctx.repo.getUser(user._id);
      subscription = latest && latest.subscriptions && latest.subscriptions[templateId];
    }
  }
  return inflated.length > 0;
}

async function bootstrap(ctx) {
  const staleBefore = new Date(ctx.now.getTime() - 120000).toISOString();
  let [user, abandoned, metadata] = await Promise.all([
    ensureUser(ctx),
    ctx.repo.listExpiredQueries(ctx.identity.userKey, staleBefore, 20),
    ctx.repo.getBootstrapMetadata(),
  ]);
  for (const query of abandoned) await ctx.repo.expireQuery({ id: query._id, userKey: user._id, nowIso: ctx.nowIso, staleBefore });
  if (abandoned.length) user = await ctx.repo.getUser(user._id);
  if (await repairInflatedSubscriptions(ctx, user)) user = await ctx.repo.getUser(user._id);
  const [quota, follows] = await Promise.all([
    quotaSnapshot(ctx, user),
    Array.isArray(user.followIndex) ? user.followIndex : ctx.repo.listFollows(user._id),
    touchUser(ctx, user),
  ]);
  const { catalogMeta, collectorStatus, upstreamBreaker } = metadata;
  const monitoring = monitoringSnapshot(ctx.config, collectorStatus, ctx.now, { upstreamBreaker: upstreamBreaker || null });
  const membership = membershipSnapshot(user, ctx.now, ctx.config);
  return {
    collector: monitoring.collector,
    serverTime: ctx.nowIso,
    identity: { appid: ctx.identity.appid, userKey: ctx.identity.userKey, openidMasked: maskOpenid(ctx.identity.openid), crossAccount: ctx.identity.crossAccount, isAdmin: ctx.identity.isAdmin },
    membership,
    ...(membership.enhanced && !membership.isTester ? { regionalMemberQueryMarkets: MEMBER_QUERY_MARKETS } : {}),
    ...(membership.isTester ? { regionalQueryPreview: MEMBER_QUERY_MARKETS } : {}),
    quota,
    tasks: quota.tasksViewedToday.length && !quota.tasksDoneToday.includes('view_history')
      ? ctx.config.tasks.filter(task => task.id === 'view_history' && task.reward > 0) : [],
    followCount: follows.filter(f => (!f.market || f.market === 'CN') && (f.status === 'active' || f.status === 'paused')).length,
    otherMarketFollowCount: follows.filter(f => f.market && f.market !== 'CN' && (f.status === 'active' || f.status === 'paused')).length,
    memberProduct: paymentProduct(ctx),
    memberProducts: paymentProducts(ctx),
    newProductWindows: ctx.config.newProductWindows,
    // Follow and WeChat reminders are member-only; free accounts only get query credits.
    freeReminder: false,
    limits: accountLimits(user, ctx.now, ctx.config),
    notifications: monitoring.notifications,
    settings: user.settings,
    subscriptions: user.subscriptions || {},
    catalogVersion: catalogMeta ? catalogMeta.version : null,
    announcement: liveAnnouncement(ctx.config.announcement, ctx.now),
    notices: liveNotices(ctx.config.notices, ctx.now),
    ...runtimeFor(ctx.config, user._id),
  };
}

async function updateSettings(ctx, payload) {
  const user = await ensureUser(ctx);
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(payload, 'dnd')) {
    const dnd = payload.dnd;
    if (!dnd || typeof dnd !== 'object' || Array.isArray(dnd)) throw new ApiError('invalid_dnd', '免打扰时间无效');
    const hasPeriods = Object.prototype.hasOwnProperty.call(dnd, 'periods');
    const periods = hasPeriods ? dnd.periods : [{ startMinute: dnd.startMinute, endMinute: dnd.endMinute }];
    if (!validateDndPeriods(periods)) throw new ApiError('invalid_dnd', `请设置 1–${MAX_DND_PERIODS} 个有效免打扰时段`);
    const clean = periods.map(({ startMinute, endMinute }) => ({ startMinute, endMinute }));
    // Keep the first interval mirrored for old clients. Legacy single-period
    // writes keep their original shape; the transaction guards newer schedules.
    patch.dnd = { enabled: Boolean(dnd.enabled), ...clean[0], ...(hasPeriods ? { periods: clean } : {}) };
  }
  if (typeof payload.notifyEnabled === 'boolean') patch.notifyEnabled = payload.notifyEnabled;
  const settings = await ctx.repo.updateUserSettings(user._id, patch);
  return { settings };
}

module.exports = { ensureUser, bootstrap, quotaSnapshot, updateSettings, newUser };

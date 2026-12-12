const languageUI = require('../../utils/language');
const navigation = require('../../utils/navigation');
const { reminderPanelMethods } = require('../../utils/reminder-panel');
const { restockSubscription, soldoutSubscription, activeDnd, LOW_CREDITS, notificationAdvice } = require('../../utils/reminder-readiness');
const { getAuthorizationState, buildConsentReport, topUpReminderCredit } = require('../../utils/reminder-credits');
const { dndPeriods, dndSummary, dndStatus, MAX_DND_PERIODS, validateDndPeriods } = require('../../utils/dnd');
const { peekTestReturn, peekTestReturnUrl, consumeTestReturnUrl } = require('../../utils/journey-context');
const { call, showError, toast, newId } = require('../../utils/api');
const { getBootstrap, bootstrapNow, getCatalog, currentCatalog, getFollows, invalidateBootstrap, invalidateFollows, publishSettings, publishQuota, subscribeQuota, currentQuota, currentQuotaOwner } = require('../../utils/store');
const { confirmTap } = require('../../utils/haptic');
const { VERSION } = require('../../config/version');
const { RELEASE_NOTES } = require('../../config/release-notes');
const { storeLabel } = require('../../utils/store-label');

/** Show the shared release version plus its non-production build channel. */
function versionLabel() {
  let env = 'release';
  try { env = wx.getAccountInfoSync().miniProgram.envVersion || 'release'; } catch (e) { /* older clients */ }
  return `v${VERSION}${{ develop: ' · 开发版', trial: ' · 体验版' }[env] || ''}`;
}
const fmt = require('../../utils/format');
const { syncTabBar, switchToTab, releaseTabBar, setTabBarOverlay } = require('../../utils/tab-bar');
const { shareAppMessage, shareTimeline } = require('../../utils/share');
const { paymentAvailability, createPaymentController, purchaseNotice, planPurchasable, purchaseGate } = require('../../utils/member-payment');
const { memberProducts, planId, upgradeProducts, renewalPreview, choosePurchasablePlan } = require('../../utils/member-products');
const { productBenefit, productLimits } = require('../../utils/member-limits');
const { createCheckoutContext, TTL_MS: CHECKOUT_TTL_MS } = require('../../utils/checkout-context');
const conversion = require('../../utils/conversion-events');
const CHECKOUT_MESSAGES = { expired: '上次选择已超过 24 小时，请重新确认配置与门店。', catalog_changed: '商品或门店信息已更新，请重新确认你的选择。',
  invalid: '上次选择暂时无法恢复，请重新选择配置与门店。', storage_failed: '暂时无法读取上次选择，请重新选择配置与门店。' };
const PURCHASE_FEEDBACK = [
  { code: 'feedback_no_need', label: '暂时不需要' }, { code: 'feedback_bought', label: '已经买到了' },
  { code: 'feedback_price_duration', label: '价格或时长不合适' }, { code: 'feedback_unclear', label: '还没看懂提醒功能' },
  { code: 'feedback_trust', label: '担心提醒效果' }, { code: 'feedback_payment', label: '付款遇到了问题' }, { code: 'feedback_other', label: '其他原因' },
];
const RELEASE_NOTES_PAGE_SIZE = 3;
const RELEASE_NOTES_PAGE_COUNT = Math.max(1, Math.ceil(RELEASE_NOTES.length / RELEASE_NOTES_PAGE_SIZE));

function releaseNotesPage(page = 1) {
  const bounded = Math.min(RELEASE_NOTES_PAGE_COUNT, Math.max(1, page));
  const start = (bounded - 1) * RELEASE_NOTES_PAGE_SIZE;
  const visibleReleaseNotes = RELEASE_NOTES.slice(start, start + RELEASE_NOTES_PAGE_SIZE).map(note => ({
    ...note,
    dateText: (note.dateText || '').replace(/^(?:版本记录|更新记录) · (\d{4}-\d{2}-\d{2})$/, '$1'),
  }));
  return { releaseNotesPage: bounded, visibleReleaseNotes };
}

function presentMemberProduct(item) {
  const promotion = item.promotion || {};
  const discounted = promotion.active === true && Number.isSafeInteger(item.standardPriceFen)
    && item.standardPriceFen > item.priceFen;
  const { configs: limitConfigs, stores: limitStores } = productLimits(item);
  const benefitText = productBenefit(item);
  const includesOtherSites = ['member_30d', 'member_365d'].includes(item.planId);
  const siteScopeText = includesOtherSites ? '可查阅' : '不含';
  const watchScope = includesOtherSites ? '其他站点可查阅' : '可关注中国大陆门店';
  const dailyFen = Math.round(item.priceFen / item.days);
  return { ...item, priceText: fmt.fen(item.priceFen), standardPriceText: discounted ? fmt.fen(item.standardPriceFen) : '',
    promotionText: discounted ? '优惠价' : '',
    // Only show a daily estimate when it can be expressed as a positive amount.
    dailyPriceText: dailyFen > 0 ? `约 ${fmt.fen(dailyFen)} / 天` : '',
    benefitText, includesOtherSites, limitConfigs, limitStores, siteScopeText,
    coreBenefits: [benefitText, '库存查询不扣次，含开售 30 天内新品', watchScope],
    benefitShort: productBenefit(item, true),
    nameText: ({ member_7d: '周卡', member_30d: '月卡', member_365d: '年卡' })[item.planId] || '会员',
    durationText: `${item.days} 天`,
    available: paymentAvailability(item, wx).ready };
}

const NOTIFY_STATUS = {
  accepted: { label: '平台已受理', cls: 'ok' },
  failed: { label: '发送失败', cls: 'bad' },
  uncertain: { label: '结果未知', cls: 'warn' },
  skipped: { label: '未发送', cls: 'muted' },
  pending: { label: '待发送', cls: 'warn' },
  sending: { label: '发送处理中', cls: 'warn' },
};
const SKIP_REASON = {
  already_notified: '本轮有货已提醒，不重复消耗提醒次数',
  cooldown: '提醒冷却期间',
  no_subscription_credit: '未授权订阅消息',
  subscription_authorization_expired: '微信授权已失效，请重新授权提醒',
  dnd: '免打扰时段',
  notifications_disabled: '平台暂停推送',
  template_missing: '提醒服务暂未就绪',
  template_changed: '提醒配置已更新，本次未发送',
  user_disabled: '已关闭提醒',
  member_expired: '会员已到期',
  free_reminder_used: '免费体验提醒已用完',
  free_reminder_in_use: '免费提醒已用于另一条补货',
  follow_not_active: '关注已暂停',
  plan_limit: '超出当前会员套餐名额，关注已保留',
  user_missing: '账号信息暂时无法确认',
  consumer_appid_mismatch: '当前账号暂时无法接收提醒',
  openid_missing: '账号信息暂时无法确认',
  event_expired: '补货信息已过时，本次未发送',
  event_superseded: '库存状态已变化，本次旧提醒未发送',
  event_unconfirmed: '库存状态尚未重新确认，本次未发送',
  invalid_market_target: '商品或门店已移出站点目录，本次未发送',
  event_invalid_time: '提醒时间异常，本次未发送',
  lease_lost: '提醒服务暂时中断，本次未发送',
  missing_task_or_user: '提醒或账号信息暂时无法确认',
  credit_released: '本次提醒已取消，授权次数已恢复',
  invalid_platform_response: '发送结果暂时无法确认',
  send_transport_error: '网络异常，发送结果待确认',
  worker_expired_after_claim: '处理曾中断，发送结果待确认',
  wechat_message_transport_uncertain: '网络异常，发送结果待确认',
  wechat_message_http_error: '提醒服务暂时异常，发送结果待确认',
  consumer_credentials_missing: '提醒服务暂未就绪',
  sender_missing: '提醒服务暂未就绪',
};
const hasKey = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
function notificationReasonText(reason, status) {
  if (!reason) return '';
  if (hasKey(SKIP_REASON, reason)) return SKIP_REASON[reason];
  if (typeof reason === 'string' && /^wx_-?\d+(?::|$)/.test(reason)) return '微信未受理本次提醒';
  if (typeof reason === 'string' && /^wechat_token_/.test(reason)) return '提醒服务暂时不可用，本次未发送';
  if (status === 'failed') return '本次提醒未发送成功';
  if (status === 'skipped') return '本次提醒未发送，原因暂未确认';
  if (status === 'pending' || status === 'sending') return '提醒正在处理中';
  return '发送结果暂时无法确认';
}

const ORDER_STATUS = { created: '待支付', paid: '开通确认中', fulfilled: '已开通', partially_refunded: '部分退款', refunded: '已退款', cancelled: '已取消', failed: '支付失败' };
const SECONDARY_CACHE_MS = 30000;
function presentTasks(tasks, quota) {
  const task = (tasks || []).find(item => item.id === 'view_history');
  if (!task || quota.tasksDoneToday.includes(task.id) || !(quota.tasksViewedToday || []).includes(task.id)) return [];
  let pendingLabel = '';
  if (!task.reward) pendingLabel = '奖励未开放';
  else if (quota.grantedToday >= quota.dailyGrantCap) pendingLabel = '今日领取已达上限';
  else if (quota.balance >= quota.balanceCap) pendingLabel = '余额已满，今日用次后可领';
  return [{ ...task, title: '旧版浏览奖励待领取', claimable: !pendingLabel, pendingLabel }];
}
const presentMembership = membership => ({ ...membership, expired: !membership.active && Boolean(membership.expiresAt),
  planLabel: membership.isTester ? '管理员测试账号' : ({ member_7d: '周卡会员', member_30d: '月卡会员', member_365d: '年卡会员', member_trial: '体验会员' })[membership.planId] || '会员',
  daysLeft: !membership.isTester && membership.active && Number.isFinite(membership.remainingMs) ? Math.max(0, Math.ceil(membership.remainingMs / 86400000)) : null,
  enhancedExpiresText: membership.enhancedExpiresAt ? fmt.fmtDateTime(membership.enhancedExpiresAt) : '',
  annualExpiresText: membership.annualExpiresAt ? fmt.fmtDateTime(membership.annualExpiresAt) : '',
  expiresShortText: membership.expiresAt ? fmt.fmtDateTime(membership.expiresAt).slice(0, 16) : '',
  expiresText: membership.expiresAt ? fmt.fmtDateTime(membership.expiresAt) : null });
function redemptionErrorText(error) {
  const code = error && error.code, details = error && error.details || {};
  if (code === 'account_changed') return '账户已变化，请刷新后重试';
  if (code === 'invalid_redemption_code') return `兑换码无效，请核对后重试。${Number.isInteger(details.remainingAttempts) && details.remainingAttempts > 0 ? `还可尝试 ${details.remainingAttempts} 次。` : ''}`;
  if (code === 'redemption_rate_limited') {
    const wait = Number(details.retryAfterSeconds);
    return wait > 0 ? `尝试次数较多，请约 ${Math.ceil(wait / 60)} 分钟后再试。` : '尝试次数较多，请稍后再试。';
  }
  if (code === 'redemption_disabled') return '兑换码开通暂未开放，请稍后再试。';
  if (code === 'redemption_sold_out') return '本期兑换名额已发完，可选择购买会员。';
  if (code === 'redemption_conflict') return '兑换记录状态异常，请通过意见反馈联系支持。';
  if (code === 'user_required') return '账号尚未连接，请刷新账户后再试。';
  if (code === 'app_not_allowed' || code === 'unknown_action') return '兑换服务暂不可用，请稍后再试。';
  return '兑换结果暂未确认，请重试。同一账号重复提交不会重复增加会员时间。';
}
function presentOrder(order) {
  const redeemed = order.source === 'redemption_code' || order.type === 'membership_redemption';
  const trialCompensated = order.source === 'trial_compensation' || order.type === 'membership_trial';
  const serviceCompensated = order.source === 'service_compensation' || order.type === 'membership_compensation';
  const launchGift = order.orderId === 'grant_launch_20261028' || /新品/.test(String(order.note || ''));
  const sourceLabel = redeemed ? '兑换码开通'
    : launchGift ? '新品礼遇'
    : trialCompensated || serviceCompensated ? '故障补偿'
    : ['admin', 'admin_grant'].includes(order.source) || order.productId === 'admin_grant' ? '平台发放'
    : order.amountFen > 0 ? '付费开通' : '会员开通';
  const memberKind = trialCompensated ? '体验会员' : '会员';
  return { ...order, sourceLabel, titleText: order.type === 'membership_cancelled_intent' ? '购买前已取消' : `${order.days} 天${memberKind} · ${sourceLabel}`, amountText: order.amountFen > 0 ? fmt.fen(order.amountFen) : '',
    refundText: order.refundFen > 0 ? `已退款 ${fmt.fen(order.refundFen)}` : '',
    statusLabel: order.abandoned ? '已放弃' : ORDER_STATUS[order.status] || '状态待确认', timeText: fmt.fmtDateTime(order.fulfilledAt || order.paidAt || order.createdAt) };
}

const minuteToTime = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const timeToMinute = t => { const parts = t.split(':').map(Number); return parts[0] * 60 + parts[1]; };
const MARKET_LABELS = { JP: '日本', TW: '台湾', HK: '香港', US: '美国' };
const marketLabel = market => hasKey(MARKET_LABELS, market) ? MARKET_LABELS[market] : '';
const presentNotification = notification => {
  const meta = hasKey(NOTIFY_STATUS, notification.status) ? NOTIFY_STATUS[notification.status] : { label: '状态待确认', cls: 'muted' };
  const eventKnown = ['first_seen_available', 'restock_confirmed', 'recovered_available', 'current_available', 'became_unavailable', 'status_changed'].includes(notification.eventType);
  const marketName = marketLabel(notification.market);
  const storeName = marketName ? marketName + ' · ' + (notification.storeName || notification.storeNumber) : storeLabel(notification.storeNumber, notification.storeName);
  return { ...notification, storeName, ...notificationAdvice(notification), statusLabel: meta.label, statusCls: meta.cls,
    deliveryNote: notification.status === 'accepted' ? '微信已受理，请到微信「服务通知」查收；受理不代表已送达。' : '',
    reasonText: notificationReasonText(notification.reason, notification.status),
    timeText: fmt.fmtDateTime(notification.sentAt || notification.createdAt) + (marketName ? ' 北京时间' : ''), eventLabel: eventKnown ? fmt.eventMeta(notification.eventType).label : '补货提醒' };
};

Page(require('../../utils/language').page('mine', {
  ...reminderPanelMethods,
  data: {
    uiLanguage: 'zh-CN',
    uiLanguagePreference: 'system',
    languageLabels: ['跟随系统', '简体中文', 'English'],
    englishLanguageLabels: ['System default', '简体中文', 'English'],
    networkOffline: false,
    ready: false,
    loadError: null,
    versionLabel: versionLabel(),
    version: VERSION,
    ...releaseNotesPage(),
    releaseNotesPageCount: RELEASE_NOTES_PAGE_COUNT,
    showReleaseNotes: false,
    boot: null,
    membership: null,
    quota: null,
    tasks: [],
    settings: null,
    dndPeriods: [], dndSummary: '', dndStatus: '', maxDndPeriods: MAX_DND_PERIODS,
    authorizationOpen: false, subscribing: false, subscriptionPending: false,
    authorization: {}, authorizationFeedback: '', subscription: {}, reminderCenterStatus: '', reminderTopUpNeeded: false, consent: null,
    testReturnAvailable: false,
    orders: [],
    showOrders: false,
    membershipUpgradeEmptyText: '',
    membershipUpgradeOpen: false,
    showPurchaseShop: false,
    canUpgradeMembership: false,
    displayMemberProducts: [],
    purchaseUnavailableNote: '',
    purchaseMode: 'purchase',
    membershipUpgradePreview: null,
    showReminderSettings: false,
    showNotifications: false,
    ordersLoading: false,
    ordersError: null,
    ordersClearableCount: 0,
    ordersClearUnavailable: false,
    orderActionBusy: '',
    orderDeletingId: '',
    orderConfirming: false,
    ordersActionError: null,
    ordersActionNote: '',
    notifications: [],
    notificationsLoading: false,
    notificationsError: null,
    notificationsLoadingMore: false,
    notificationsMoreError: null,
    notificationsHasMore: false,
    notificationsPaginationKnown: false,
    notificationsClearBefore: null,
    notificationActionBusy: '',
    notificationDeletingId: '',
    notificationConfirming: false,
    notificationsActionError: null,
    savingSettings: false,
    signing: false,
    refreshError: null,
    redemptionOpen: false,
    redemptionCode: '',
    redeeming: false,
    redemptionError: null,
    redemptionResult: null,
    paymentBusy: false,
    paymentChecking: false,
    paymentPendingId: '',
    paymentOrderSummary: '',
    selectedPlanId: 'member_7d',
    paymentConfirming: false,
    paymentCanRetry: false,
    paymentMessage: '',
    paymentError: '',
    contextualCheckout: false,
    checkoutTarget: null,
    checkoutMessage: '',
    checkoutLoading: false,
    showPurchaseFeedback: false,
    purchaseFeedbackSent: false,
    purchaseFeedbackOptions: PURCHASE_FEEDBACK,
  },

  onLanguageChoice(event) {
    if (this.pageRetired) return;
    const choice = event && event.detail && event.detail.value;
    if (!['0', '1', '2', 0, 1, 2].includes(choice)) return;
    const preference = ['system', 'zh-CN', 'en'][choice];
    if (languageUI.getLanguagePreference() !== preference) languageUI.setLanguage(preference);
  },

  async onLoad(options = {}) {
    this.pageRetired = false;
    this.pageVisible = true;
    if (!this.unsubscribeQuota) this.unsubscribeQuota = subscribeQuota(quota => {
      if (this.pageRetired || !this.orderAccount() || this.orderAccount() !== currentQuotaOwner()) return;
      this.setData({ quota, tasks: presentTasks(this.quotaTasks, quota) });
    });
    this.setData({ redemptionOpen: options.openRedemption === '1' });
    await this.refresh();
    if (!this.pageRetired && this.pageVisible && !this.data.redeeming && this.paymentController) this.paymentController.show();
  },

  async onShow() {
    syncTabBar(this, '/pages/mine/index');
    if (this.pageRetired) return;
    this.pageVisible = true;
    if (!this.accountStillCurrent()) {
      this.setData({ loadError: null });
      await this.refresh({ force: true });
      if (!this.pageRetired && this.pageVisible && this.paymentController) this.paymentController.show();
      return;
    }
    this.syncAuthorizationOverlay();
    this.setData({ testReturnAvailable: Boolean(peekTestReturn()) });
    this.observeAuthorization();
    this.applyAuthorizationState(getAuthorizationState());
    this.resumeAuthorizationSync();
    this.consumePendingSection();
    this.refreshReadiness();
    const nativeReturn = this.nativePromptHiddenAt && Date.now() - this.nativePromptHiddenAt < 60000;
    this.nativePromptHiddenAt = 0;
    if (nativeReturn && this.data.ready && this.isAuthorizationAccountCurrent()) {
      this.scheduleQuotaDay();
      return;
    }
    if (this.data.ready || this.data.loadError) await this.refresh({ quiet: this.data.ready, force: Boolean(this.data.loadError) });
    if (!this.pageRetired && this.pageVisible && !this.data.redeeming && this.paymentController) this.paymentController.show();
  },

  onUnload() {
    this.retirePage();
  },

  onShareAppMessage() {
    return shareAppMessage('/pages/mine/index', this.data);
  },

  onShareTimeline() {
    return shareTimeline('/pages/mine/index', this.data);
  },

  onHide() {
    this.cancelPaymentConfirmation?.();
    releaseTabBar(this);
    this.stopDndClock();
    this.cancelQuotaDay();
    this.lastQuotaBoundary = null;
    this.nativePromptHiddenAt = getAuthorizationState().nativeBusy ? Date.now() : 0;
    this.disconnectOfferObserver();
    this.orderConsentGeneration = (this.orderConsentGeneration || 0) + 1;
    this.notificationConsentGeneration = (this.notificationConsentGeneration || 0) + 1;
    this.paymentConsentGeneration = (this.paymentConsentGeneration || 0) + 1;
    this.pageVisible = false;
    if (this.notificationReadPromise) {
      this.invalidateNotificationRead();
      this.setData({ notificationsLoading: false, notificationsLoadingMore: false });
    }
    this.hideAuthorizationOverlay();
    if (this.data.redemptionOpen) {
      this.setData({ redemptionOpen: false });
      this.setTabBarOverlay(false);
    }
    if (this.paymentController) this.paymentController.hide();
  },

  retirePage() {
    this.cancelPaymentConfirmation?.();
    releaseTabBar(this);
    this.stopDndClock();
    this.cancelQuotaDay();
    this.disposeAuthorizationPanel();
    this.disconnectOfferObserver();
    this.setTabBarOverlay(false);
    this.pageRetired = true;
    this.pageVisible = false;
    if (this.paymentController) this.paymentController.dispose();
    if (this.unsubscribeQuota) { this.unsubscribeQuota(); this.unsubscribeQuota = null; }
    this.pageSession = (this.pageSession || 0) + 1;
    this.accountGeneration = (this.accountGeneration || 0) + 1;
    this.ordersGeneration = (this.ordersGeneration || 0) + 1;
    this.failedOrderAction = null;
    this.refreshing = null;
    this.notificationUnloaded = true;
    this.failedNotificationAction = null;
    this.confirmingNotificationClear = null;
    this.invalidateNotificationRead();
  },

  isCurrentSession(session) {
    return !this.pageRetired && session === (this.pageSession || 0);
  },

  onPullDownRefresh() {
    this.refresh({ quiet: true, force: true }).finally(() => wx.stopPullDownRefresh());
  },

  async refresh({ quiet, force = false, skipOrders = false } = {}) {
    if (this.pageRetired || this.data.redeeming || this.data.paymentBusy) return;
    if (this.refreshing) return this.refreshing;
    const pending = this.refreshAccount({ quiet, force, skipOrders, generation: this.accountGeneration || 0 });
    this.refreshing = pending;
    try { return await pending; }
    finally { if (this.refreshing === pending) this.refreshing = null; }
  },

  async refreshAccount({ quiet, force, skipOrders, generation }) {
    try {
      const boot = await getBootstrap({ force, afterFollowWrites: true });
      if (this.pageRetired || generation !== (this.accountGeneration || 0)) return;
      this.applyBoot(boot);
      this.setData({ ready: true, loadError: null, refreshError: null }, () => this.observeMembershipOffer());
      this.consumePendingSection({ refreshing: true });
      const pending = [];
      if (this.data.showNotifications) pending.push(this.loadNotifications({ force }));
      else if (force) {
        this.invalidateNotificationRead();
        if (this.data.notificationsLoading || this.data.notificationsLoadingMore) {
          this.setData({ notificationsLoading: false, notificationsLoadingMore: false });
        }
      }
      if (this.data.showOrders && !skipOrders) pending.push(this.loadOrders({ force }));
      await Promise.all(pending);
    } catch (error) {
      if (this.pageRetired || generation !== (this.accountGeneration || 0)) return;
      if (quiet && this.accountStillCurrent()) { this.setData({ refreshError: '账户信息刷新失败，当前显示上次记录。' }); return; }
      this.setData({ loadError: error.message || String(error) });
    }
  },

  async loadOrders({ force = false, afterChange = false } = {}) {
    if (this.pageRetired || this.data.orderActionBusy || !this.accountStillCurrent()) return;
    // Defer history reads only. Payment confirmation runs independently.
    if (this.pageVisible === false) {
      if (force) {
        this.ordersGeneration = (this.ordersGeneration || 0) + 1;
        this.ordersLoadedAt = 0;
        if (this.data.ordersLoading) this.setData({ ordersLoading: false });
      }
      return;
    }
    if (!force && (this.data.ordersLoading || (this.ordersLoadedAt && Date.now() - this.ordersLoadedAt < SECONDARY_CACHE_MS))) return;
    const generation = (this.ordersGeneration || 0) + 1;
    const account = this.orderAccount();
    this.ordersGeneration = generation;
    this.setData({ ordersLoading: true, ordersError: null });
    try {
      const data = await call('member.status');
      if (this.pageRetired || generation !== this.ordersGeneration || account !== this.orderAccount() || !this.accountStillCurrent()) return;
      this.setOrderRecords(data.orders);
      this.ordersLoadedAt = Date.now();
    } catch (e) { if (!this.pageRetired && generation === this.ordersGeneration && account === this.orderAccount()) this.setData({ ordersError: afterChange ? '记录已清理，最新列表暂未加载成功。请重试加载。' : '会员记录暂时加载失败，请重试。' }); }
    finally { if (!this.pageRetired && generation === this.ordersGeneration) this.setData({ ordersLoading: false }); }
  },

  orderAccount() {
    return this.data.boot && this.data.boot.identity && this.data.boot.identity.userKey;
  },

  canClearOrder(order) {
    return order && order.canClearRecord === true && Boolean(order.orderId)
      && order.orderId !== this.data.paymentPendingId;
  },

  setOrderRecords(records) {
    const hidden = this.hiddenOrderIds || new Set();
    const orders = (records || []).filter(order => !hidden.has(order.orderId)).map(order => ({ ...presentOrder(order), canClear: this.canClearOrder(order),
      clearNote: order.orderId === this.data.paymentPendingId ? '请先处理上方待确认订单'
        : typeof order.canClearRecord !== 'boolean' ? '记录清理需新版服务支持'
          : this.canClearOrder(order) ? '' : '支付状态待确认，暂不可清理' }));
    this.setData({ orders, ordersClearableCount: Math.min(10, orders.filter(order => order.canClear).length),
      ordersClearUnavailable: orders.some(order => typeof order.canClearRecord !== 'boolean') });
  },

  isCurrentOrderAction(action) {
    return this.isCurrentSession(action.session) && this.accountStillCurrent() && action.account === this.orderAccount()
      && action.accountGeneration === (this.orderAccountGeneration || 0);
  },

  async confirmOrderAction(type, ids) {
    if (this.pageRetired || this.pageVisible === false || !this.orderAccount() || this.data.orderActionBusy || this.data.orderConfirming || !ids.length) return;
    const action = { type, ids: ids.slice(0, 10), account: this.orderAccount(), session: this.pageSession || 0,
      accountGeneration: this.orderAccountGeneration || 0 };
    const consent = this.orderConsentGeneration || 0;
    this.setData({ orderConfirming: true });
    let confirmed = false;
    try {
      confirmed = await new Promise(resolve => {
        if (typeof wx.showModal !== 'function') return resolve(false);
        languageUI.modal({ title: type === 'clear' ? '清空当前显示的记录' : '删除这条会员记录',
          content: type === 'clear'
            ? `将移除当前显示的 ${action.ids.length} 条可清理记录。待确认订单和其他记录会保留。仅隐藏个人记录，不影响会员权益、支付核对或后台账务。`
            : '仅从你的会员记录中隐藏这一条，不影响会员权益、支付核对或后台账务。',
          confirmText: type === 'clear' ? '确认清空' : '确认删除', confirmColor: '#A83E3E', cancelText: '取消',
          success: result => resolve(Boolean(result.confirm)), fail: () => resolve(false) });
      });
    } finally {
      if (this.isCurrentOrderAction(action)) this.setData({ orderConfirming: false });
    }
    if (confirmed && this.isCurrentOrderAction(action) && consent === (this.orderConsentGeneration || 0) && this.pageVisible !== false) return this.applyOrderAction(action);
  },

  onDeleteOrder(e) {
    const order = this.data.orders.find(item => item.orderId === e.currentTarget.dataset.id);
    if (this.canClearOrder(order)) return this.confirmOrderAction('delete', [order.orderId]);
  },

  onClearOrders() {
    return this.confirmOrderAction('clear', this.data.orders.filter(order => this.canClearOrder(order)).map(order => order.orderId));
  },

  async applyOrderAction(action) {
    if (!this.isCurrentOrderAction(action) || this.data.orderActionBusy || this.data.orderConfirming) return;
    // Keep the consent snapshot, but protect any order now requiring payment recovery.
    const ids = action.ids.filter(id => id !== this.data.paymentPendingId && !this.data.orders.some(order => order.orderId === id && !this.canClearOrder(order)));
    if (!ids.length) {
      this.failedOrderAction = null;
      this.setData({ ordersActionError: null, ordersActionNote: '这些订单的状态已变化，待确认记录会保留。' });
      this.setOrderRecords(this.data.orders);
      return;
    }
    this.ordersGeneration = (this.ordersGeneration || 0) + 1;
    this.ordersLoadedAt = 0;
    this.setData({ orderActionBusy: action.type, orderDeletingId: action.type === 'delete' ? ids[0] : '', ordersLoading: false,
      ordersError: null, ordersActionError: null, ordersActionNote: '' });
    let applied = false;
    try {
      const response = await call(action.type === 'clear' ? 'member.clearRecords' : 'member.deleteRecord', action.type === 'clear' ? { orderIds: ids } : { orderId: ids[0] });
      if (!this.isCurrentOrderAction(action)) return;
      if (!response || !Array.isArray(response.hiddenOrderIds) || !Array.isArray(response.retained)) throw new Error('清理结果尚未确认');
      const hidden = new Set(response.hiddenOrderIds), retained = new Map(response.retained.map(item => [item.orderId, item]));
      if ([...hidden, ...retained.keys()].some(id => !ids.includes(id)) || ids.some(id => hidden.has(id) === retained.has(id))) throw new Error('清理结果尚未确认');
      if (!this.hiddenOrderIds) this.hiddenOrderIds = new Set();
      for (const id of hidden) this.hiddenOrderIds.add(id);
      this.setOrderRecords(this.data.orders.map(order => retained.has(order.orderId)
        ? { ...order, status: retained.get(order.orderId).status || order.status, canClearRecord: false, clearRecordReason: 'payment_unconfirmed' } : order));
      this.failedOrderAction = null;
      this.setData({ ordersActionNote: hidden.size ? `已清理 ${hidden.size} 条记录${retained.size ? `，${retained.size} 条待确认记录已保留` : ''}。` : '订单状态尚未确认，记录已保留，请先核对支付结果。' });
      if (hidden.size) toast('会员记录已清理', 'success');
      applied = true;
    } catch (error) {
      if (this.isCurrentOrderAction(action)) {
        this.failedOrderAction = { ...action, ids };
        this.setData({ ordersActionError: error && error.code === 'unknown_action' ? '记录清理服务尚未更新，请稍后重试。当前记录已保留。'
          : '清理结果暂未确认，记录已保留。可重试本次操作，不会清理后来显示的其他记录。' });
      }
    } finally {
      if (this.isCurrentOrderAction(action)) this.setData({ orderActionBusy: '', orderDeletingId: '' });
    }
    if (applied && this.isCurrentOrderAction(action)) return this.loadOrders({ force: true, afterChange: true });
  },

  onRetryOrderAction() {
    if (this.failedOrderAction) return this.applyOrderAction(this.failedOrderAction);
  },

  cancelQuotaDay() {
    if (this.quotaDayTimer != null) clearTimeout(this.quotaDayTimer);
    this.quotaDayTimer = null;
  },

  scheduleQuotaDay() {
    this.cancelQuotaDay();
    const boot = this.accountSnapshot, owner = this.orderAccount(), day = this.data.quota?.dayKey;
    if (!this.pageVisible || this.pageRetired || !owner || !day) return;
    const midnight = Date.parse(day + 'T00:00:00+08:00') + 86400000;
    const boundary = owner + '/' + day;
    if (!Number.isFinite(midnight) || this.lastQuotaBoundary === boundary) return;
    const timer = setTimeout(async () => {
      const current = () => this.quotaDayTimer === timer && this.pageVisible && !this.pageRetired && this.orderAccount() === owner;
      if (!current()) return;
      if (bootstrapNow(boot) < midnight) { this.scheduleQuotaDay(); return; }
      this.lastQuotaBoundary = boundary;
      try {
        const fresh = await getBootstrap();
        if (!current()) return;
        this.applyBoot(fresh, { restoreCheckout: false });
      } catch (_) {
        if (current()) this.setData({ refreshError: '账户信息刷新失败，当前显示上次记录。' });
      }
    }, Math.max(1, midnight - bootstrapNow(boot)));
    this.quotaDayTimer = timer;
  },

  clearAccountActivity() {
    if (this.orderAccount()) {
      if (this.data.redemptionOpen) this.setTabBarOverlay(false);
      this.setData({ redemptionOpen: false, redemptionCode: '', redemptionError: null, redemptionResult: null, redeeming: false });
    }
    invalidateFollows();
    this.paymentConsentGeneration = (this.paymentConsentGeneration || 0) + 1;
    this.cancelPaymentConfirmation?.();
    this.pageSession = (this.pageSession || 0) + 1;
    this.invalidateNotificationRead();
    this.notificationsNextCursor = null;
    this.failedNotificationAction = null;
    this.confirmingNotificationClear = null;
    this.setData({ notifications: [], notificationsLoading: false, notificationsError: null, notificationsLoadingMore: false,
      notificationsMoreError: null, notificationsHasMore: false, notificationsPaginationKnown: false, notificationsClearBefore: null,
      notificationActionBusy: '', notificationDeletingId: '', notificationConfirming: false, notificationsActionError: null });
    this.checkoutGeneration = (this.checkoutGeneration || 0) + 1;
    this.checkoutContext = null;
    this.userSelectedPlan = false;
    this.offerSeen = new Set();
    this.orderAccountGeneration = (this.orderAccountGeneration || 0) + 1;
    this.orderConsentGeneration = (this.orderConsentGeneration || 0) + 1;
    this.notificationConsentGeneration = (this.notificationConsentGeneration || 0) + 1;
    this.ordersGeneration = (this.ordersGeneration || 0) + 1;
    this.ordersLoadedAt = 0;
    this.hiddenOrderIds = new Set();
    this.failedOrderAction = null;
    this.setData({ savingSettings: false, signing: false });
    this.setData({ orders: [], ordersClearableCount: 0, ordersClearUnavailable: false, orderActionBusy: '', orderDeletingId: '', orderConfirming: false,
      ordersLoading: false, ordersError: null, ordersActionError: null, ordersActionNote: '',
      checkoutTarget: null, checkoutMessage: '', showPurchaseFeedback: false, purchaseFeedbackSent: false });
  },

  // A different tab can confirm a new account and then invalidate bootstrap.
  // The known owner survives that invalidation. Never show an old snapshot
  // as a fallback while the new account is offline.
  accountStillCurrent({ detach = true } = {}) {
    if (this.accountDetached) return false;
    const owner = this.orderAccount();
    const current = owner && currentQuotaOwner?.();
    if (!current || current === owner) return true;
    if (!detach) return false;
    this.accountDetached = true;
    this.accountGeneration = (this.accountGeneration || 0) + 1;
    this.refreshing = null;
    this.cancelQuotaDay();
    this.stopDndClock();
    this.disconnectOfferObserver();
    this.paymentController?.dispose();
    this.paymentController = null;
    this.clearAccountActivity();
    this.accountSnapshot = null;
    this.setData({ ready: false, boot: null, membership: null, quota: null, settings: null, tasks: [],
      showOrders: false, showNotifications: false, authorizationOpen: false, redemptionOpen: false,
      paymentBusy: false, paymentChecking: false, paymentPendingId: '', redeeming: false, refreshError: null,
      loadError: '账户已变化，请刷新后重试' });
    this.syncAuthorizationOverlay();
    return false;
  },

  applyBoot(boot, { restoreCheckout = true } = {}) {
    this.quotaTasks = boot.tasks || [];
    const accountChanged = !this.data.boot || this.data.boot.identity.userKey !== boot.identity.userKey;
    if (accountChanged) this.clearAccountActivity();
    this.accountDetached = false;
    const membership = boot.membership;
    this.accountSnapshot = boot;
    const notifications = boot.notifications || {};
    const subscription = restockSubscription(notifications, boot.subscriptions);
    const soldout = soldoutSubscription(notifications, boot.subscriptions);
    const settings = boot.settings || { dnd: { enabled: false, startMinute: 23 * 60, endMinute: 8 * 60 }, notifyEnabled: true };
    const products = memberProducts(boot).map(presentMemberProduct);
    const gate = purchaseGate(products, wx);
    const hasPendingOrder = Boolean(this.paymentPendingPlanId || this.data.paymentPendingId);
    const purchaseMode = membership.active ? !accountChanged && this.data.purchaseMode === 'upgrade' ? 'upgrade' : 'renew' : 'purchase';
    const purchasable = gate.showShop ? gate.purchasable : [];
    const choices = purchaseMode === 'upgrade' ? upgradeProducts(purchasable, membership) : purchasable;
    const defaultAnnual = !membership.active && !hasPendingOrder && !this.userSelectedPlan
      && !(boot.features && boot.features.contextualCheckout);
    const preferredPlanId = this.paymentPendingPlanId || (defaultAnnual ? 'member_365d' : this.data.selectedPlanId);
    const selected = choosePurchasablePlan(hasPendingOrder ? products : choices, preferredPlanId, {
      hasPendingOrder, isPurchasable: item => item.available === true })
      || products.find(item => item.planId === preferredPlanId)
      || products[0] || boot.memberProduct;
    const availability = paymentAvailability(selected, wx);
    const showPurchaseShop = !membership.isTester && (gate.showShop || hasPendingOrder);
    const canUpgradeMembership = Boolean(showPurchaseShop && membership.active && upgradeProducts(purchasable, membership).length > 0);
    this.setData({
      selectedPlanId: planId(selected),
      showPurchaseShop,
      canUpgradeMembership,
      purchaseUnavailableNote: gate.showShop ? '' : (gate.reason || '会员购买暂不可用，现有会员权益不受影响。'),
      displayMemberProducts: showPurchaseShop ? (gate.showShop ? choices : products.filter(item => item.planId === planId(selected))) : [],
      contextualCheckout: Boolean(boot.features && boot.features.contextualCheckout),
      membershipUpgradeOpen: showPurchaseShop && (!membership.active || (!accountChanged && this.data.membershipUpgradeOpen)),
      purchaseMode,
      membershipUpgradeEmptyText: membership.planId === 'member_365d' ? '你已是年卡会员，当前没有更高档套餐。' : '暂时没有可升级的套餐，可继续延长会员。',
      membershipUpgradePreview: renewalPreview(selected, membership),
      boot: {
        identity: boot.identity,
        member: membership.active, templateIds: subscription.templateIds, soldoutId: soldout.templateId,
        requestIds: [...new Set([...subscription.templateIds, ...(soldout.templateId ? [soldout.templateId] : [])])],
        notificationReason: notifications.reason || '',
        features: boot.features || {},
        memberProducts: products,
        memberProduct: selected,
        priceText: fmt.fen(selected.priceFen),
        collector: { ...boot.collector, ...fmt.collectorMeta(boot.collector && boot.collector.state) },
        followCount: (boot.followCount || 0) + (boot.otherMarketFollowCount || 0),
        domesticFollowCount: boot.followCount || 0,
        freeReminder: false,
        limits: boot.limits,
        paymentReady: availability.ready,
        paymentReason: availability.reason,
        paymentCode: availability.code,
        purchaseNotice: purchaseNotice(selected),
      },
      membership: presentMembership(membership),
      quota: boot.quota,
      tasks: presentTasks(boot.tasks, boot.quota),
      settings,
      subscription: { ...subscription, soldoutEnabled: Boolean(soldout.templateId), soldoutCredits: soldout.credits, soldoutChosen: soldout.chosen },
      ...this.presentDnd(settings),
      testReturnAvailable: Boolean(peekTestReturn()),
    });
    this.observeAuthorization();
    this.applyAuthorizationState(getAuthorizationState());
    this.refreshReadiness();
    this.resumeAuthorizationSync();
    this.ensurePaymentController().sync(boot.identity, selected);
    if (restoreCheckout || accountChanged) this.restoreCheckoutContext();
    this.scheduleQuotaDay();
  },

  selectMemberProduct(id) {
    const boot = this.data.boot;
    const selected = boot && (boot.memberProducts || []).find(item => item.planId === id);
    if (!selected) return;
    if (!this.data.paymentPendingId && !planPurchasable(selected, wx)) {
      toast('此套餐暂不可用，请选择其他可购买套餐');
      return;
    }
    const availability = paymentAvailability(selected, wx);
    // A plan change is one render. Keep account data, other plans and alert
    // settings out of the bridge message while updating all payment terms.
    this.setData({ selectedPlanId: selected.planId, 'boot.memberProduct': selected,
      'boot.priceText': fmt.fen(selected.priceFen), 'boot.purchaseNotice': purchaseNotice(selected),
      'boot.paymentReady': availability.ready, 'boot.paymentReason': availability.reason, 'boot.paymentCode': availability.code,
      membershipUpgradePreview: renewalPreview(selected, this.data.membership) });
    this.observeMembershipOffer();
    if (this.paymentController) this.paymentController.sync(boot.identity, selected);
  },

  onSelectMemberProduct(event) {
    if (this.pageRetired || this.isNativeAuthorizationBusy() || this.data.redeeming || this.data.paymentBusy || this.data.paymentChecking || this.data.paymentPendingId || this.data.paymentConfirming) return;
    const candidate = this.data.boot && (this.data.boot.memberProducts || []).find(item => item.planId === event.currentTarget.dataset.planId);
    if (!candidate || !candidate.available) return;
    if (this.data.purchaseMode === 'upgrade' && !upgradeProducts([candidate], this.data.membership).length) return;
    this.userSelectedPlan = true;
    if (candidate.planId !== this.data.selectedPlanId) this.selectMemberProduct(candidate.planId);
  },

  canAutoSelectMemberProduct() {
    return !this.userSelectedPlan && !this.paymentPendingPlanId && !this.data.paymentPendingId
      && !this.data.paymentBusy && !this.data.paymentChecking && !this.data.paymentConfirming && !this.data.redeeming
      && this.data.membership && !this.data.membership.active;
  },

  canChangeMembershipPurchase() {
    return !this.pageRetired && this.data.ready && this.data.boot && this.data.membership && !this.data.membership.isTester
      && !this.isNativeAuthorizationBusy() && !this.data.redeeming && !this.data.paymentBusy && !this.data.paymentChecking && !this.data.paymentPendingId && !this.data.paymentConfirming;
  },

  isNativeAuthorizationBusy() {
    return this.data.subscribing || getAuthorizationState().nativeBusy;
  },

  onOpenMembershipUpgrade() {
    if (!this.canChangeMembershipPurchase() || !this.data.membership.active) return;
    const products = (this.data.boot.memberProducts || []).filter(item => item.available);
    if (!products.length) return toast('会员购买暂不可用，现有会员权益不受影响。');
    const choices = upgradeProducts(products, this.data.membership);
    const selected = choices.find(item => item.planId === this.data.selectedPlanId) || choices[0];
    this.setData({ membershipUpgradeOpen: true, purchaseMode: 'upgrade', displayMemberProducts: choices,
      membershipUpgradeEmptyText: this.data.membership.planId === 'member_365d' ? '你已是年卡会员，当前没有更高档套餐。' : '暂时没有可升级的套餐，可继续延长会员。' });
    if (selected) this.selectMemberProduct(selected.planId);
  },

  onOpenMembershipRenew() {
    if (!this.canChangeMembershipPurchase()) return;
    const products = (this.data.boot.memberProducts || []).filter(item => item.available);
    if (!products.length) return toast('会员购买暂不可用，请稍后重试');
    const preferred = this.data.membership.active && products.find(item => item.planId === this.data.membership.planId)
      || products.find(item => item.planId === this.data.selectedPlanId) || products[0];
    this.setData({ membershipUpgradeOpen: true, purchaseMode: this.data.membership.active ? 'renew' : 'purchase', displayMemberProducts: products });
    this.selectMemberProduct(preferred.planId);
  },

  onCloseMembershipUpgrade() {
    if (!this.canChangeMembershipPurchase()) return;
    if (!this.data.membership.active) return;
    this.setData({ membershipUpgradeOpen: false });
    this.disconnectOfferObserver();
  },

  ensureCheckoutStore() {
    if (!this.checkoutStore) this.checkoutStore = createCheckoutContext({ wx });
    return this.checkoutStore;
  },

  legacyMemberFollow() {
    if (typeof getApp !== 'function') return null;
    const app = getApp(), intent = app.globalData.pendingMemberFollow;
    if (!intent) return null;
    const identity = this.data.boot && this.data.boot.identity;
    // Old in-memory hints have no metadata; all newly written hints are bounded.
    const wrongAccount = intent.userKey && (!identity || intent.userKey !== identity.userKey);
    const expired = intent.createdAt !== undefined && (!Number.isFinite(intent.createdAt)
      || intent.createdAt > Date.now() || Date.now() - intent.createdAt >= CHECKOUT_TTL_MS);
    if (wrongAccount || expired) { app.globalData.pendingMemberFollow = null; return null; }
    return intent;
  },

  async restoreCheckoutContext() {
    const generation = (this.checkoutGeneration || 0) + 1;
    this.checkoutGeneration = generation;
    if (!this.data.contextualCheckout || !this.data.boot) {
      this.checkoutContext = null;
      this.setData({ checkoutTarget: null, checkoutMessage: '', checkoutLoading: false });
      return;
    }
    const identity = this.data.boot.identity;
    const store = this.ensureCheckoutStore();
    // Clients with async storage must not call getStorageSync during page startup.
    // The synchronous path stays immediate so an in-flight catalog read can still be superseded.
    let record;
    if (typeof wx.getStorage === 'function') {
      record = await store.read(identity);
      if (this.pageRetired || generation !== this.checkoutGeneration || !this.data.boot || identity.userKey !== this.data.boot.identity.userKey) return;
      if (record === undefined) {
        this.checkoutContext = null;
        this.setData({ checkoutTarget: null, checkoutMessage: CHECKOUT_MESSAGES.storage_failed, checkoutLoading: false }, () => this.observeMembershipOffer());
        return;
      }
    }
    const stored = store.restore(identity, typeof currentCatalog === 'function' ? currentCatalog() : null, ...(record === undefined ? [] : [record]));
    if (['empty', 'expired', 'invalid', 'storage_failed'].includes(stored.status)) {
      this.checkoutContext = null;
      this.setData({ checkoutTarget: null, checkoutMessage: CHECKOUT_MESSAGES[stored.status] || '', checkoutLoading: false }, () => this.observeMembershipOffer());
      return;
    }
    this.setData({ checkoutLoading: true });
    try {
      const catalog = typeof getCatalog === 'function' ? await getCatalog() : typeof currentCatalog === 'function' ? currentCatalog() : null;
      if (this.pageRetired || generation !== this.checkoutGeneration || identity.userKey !== this.data.boot.identity.userKey) return;
      this.checkoutCatalog = catalog;
      const restored = store.restore(identity, catalog, ...(record === undefined ? [] : [record]));
      this.checkoutContext = restored.context || null;
      if (this.checkoutContext && this.canAutoSelectMemberProduct()) {
        const neededStores = Array.isArray(this.checkoutContext.storeNumbers) ? this.checkoutContext.storeNumbers.length : 0;
        const savedCount = Math.max(0, Number(this.data.boot.followCount) || 0);
        let neededConfigs = savedCount ? null : 1;
        if (savedCount && typeof getFollows === 'function') {
          // Expired memberships retain their follows. Restoring the same SKU
          // consumes no additional slot; an unavailable read cannot justify an upsell.
          try {
            const listing = await getFollows();
            if (Array.isArray(listing && listing.follows)) {
              const saved = listing.follows.filter(item => item.status !== 'removed');
              const existing = saved.some(item => item.partNumber === restored.context.partNumber);
              neededConfigs = Math.max(savedCount, saved.length + (listing.otherMarketCount || 0)) + (existing ? 0 : 1);
            }
          } catch (_) { /* Preserve the selection until saved follows can be verified. */ }
        }
        if (this.pageRetired || generation !== this.checkoutGeneration || identity.userKey !== this.data.boot.identity.userKey) return;
        if (neededConfigs !== null && this.canAutoSelectMemberProduct()) {
          // Product limits and prices are server-owned. Never infer capacity
          // from a plan ID or recommend the largest plan for an impossible target.
          const recommended = (this.data.displayMemberProducts || []).filter(item => item.available && item.limits
            && Number.isInteger(item.limits.maxFollows) && item.limits.maxFollows >= neededConfigs
            && Number.isInteger(item.limits.maxStoresPerFollow) && item.limits.maxStoresPerFollow >= neededStores)
            .sort((a, b) => a.priceFen - b.priceFen || a.days - b.days)[0];
          if (recommended) this.selectMemberProduct(recommended.planId);
        }
      }
      this.setData({ checkoutTarget: restored.context || null, checkoutMessage: CHECKOUT_MESSAGES[restored.status] || '', checkoutLoading: false }, () => this.observeMembershipOffer());
    } catch (_) {
      if (!this.pageRetired && generation === this.checkoutGeneration) this.setData({ checkoutTarget: null, checkoutMessage: '暂时无法确认所选配置，请刷新后重试。', checkoutLoading: false }, () => this.observeMembershipOffer());
    }
  },

  currentCheckout() {
    if (!this.data.contextualCheckout || !this.data.boot) return null;
    const catalog = typeof currentCatalog === 'function' && currentCatalog() || this.checkoutCatalog;
    const restored = this.ensureCheckoutStore().restore(this.data.boot.identity, catalog);
    this.checkoutContext = restored.context || null;
    this.setData({ checkoutTarget: restored.context || null, checkoutMessage: CHECKOUT_MESSAGES[restored.status] || '' });
    return this.checkoutContext;
  },

  onContinueCheckout() {
    if (navigation.isNavigating()) return;
    if (this.pageRetired || !this.data.membership || !this.data.membership.active) return;
    const intent = this.currentCheckout();
    if (!intent || typeof getApp !== 'function') return;
    getApp().globalData.pendingFollow = { partNumber: intent.partNumber, storeNumbers: intent.storeNumbers.slice(),
      checkoutRevision: intent.revision, checkoutSignature: intent.targetSignature };
    switchToTab({ url: '/pages/follow/index' });
  },

  onReturnToQuery() {
    if (this.pageRetired || this.data.paymentBusy || this.data.paymentConfirming) return;
    switchToTab({ url: '/pages/query/index' });
  },

  onTogglePurchaseFeedback() { this.setData({ showPurchaseFeedback: !this.data.showPurchaseFeedback }); },
  onPurchaseFeedback(event) {
    const code = event.currentTarget.dataset.code;
    if (this.data.purchaseFeedbackSent || !PURCHASE_FEEDBACK.some(item => item.code === code)) return;
    this.trackConversion('purchase_feedback', { reasonCode: code });
    this.setData({ purchaseFeedbackSent: true });
  },

  trackConversion(eventName, fields = {}) {
    try { conversion.track(eventName, { entryPoint: this.checkoutContext ? 'checkout' : 'mine', planId: this.data.selectedPlanId, ...fields }); } catch (_) { /* Optional diagnostics must not block purchases. */ }
  },

  disconnectOfferObserver() {
    if (this.offerObserver) this.offerObserver.disconnect();
    this.offerObserver = null;
  },

  observeMembershipOffer() {
    this.disconnectOfferObserver();
    if (this.pageRetired || this.pageVisible === false || !this.data.ready || !this.data.boot || this.data.checkoutLoading || !this.data.boot.features.growthEvents
      || this.data.paymentPendingId || !this.data.membershipUpgradeOpen || !this.data.displayMemberProducts.length || typeof this.createIntersectionObserver !== 'function') return;
    // Actual native visibility, never a synthetic exposure at bootstrap time.
    const observer = this.createIntersectionObserver({ thresholds: [0, 0.01] });
    this.offerObserver = observer;
    observer.relativeToViewport().observe('#membership-offer', result => {
      if (this.offerObserver !== observer || this.pageRetired || this.pageVisible === false || this.data.paymentPendingId
        || !this.data.membershipUpgradeOpen || !this.data.displayMemberProducts.length || !result || result.intersectionRatio <= 0) return;
      const key = `${this.orderAccount()}|${this.data.selectedPlanId}|${this.checkoutContext ? this.checkoutContext.targetSignature : 'mine'}`;
      if (!this.offerSeen) this.offerSeen = new Set();
      if (this.offerSeen.has(key)) return;
      this.offerSeen.add(key);
      this.trackConversion('offer_viewed');
      if (!this.data.boot.paymentReady) this.trackConversion('checkout_blocked', { reasonCode: this.data.boot.paymentCode, result: 'blocked' });
    });
  },

  onTestNotification() {
    if (this.pageRetired) return;
    navigation.navigateTo({ url: '/pages/notification-test/index?from=mine' });
  },

  onOpenFollows() {
    if (this.pageRetired || this.data.paymentBusy || this.data.paymentChecking || this.data.paymentConfirming) return;
    const boot = this.data.boot;
    const route = boot && boot.followCount > 0 ? (boot.domesticFollowCount ? 'follow' : 'markets') : 'query';
    switchToTab({ url: '/pages/' + route + '/index' });
  },

  onOpenRegionalWatches() {
    const { membership, paymentBusy, paymentChecking, paymentConfirming } = this.data;
    if (this.pageRetired || !membership?.active || !membership.enhanced || paymentBusy || paymentChecking || paymentConfirming) return;
    switchToTab({ url: '/pages/markets/index' });
  },

  ensurePaymentController() {
    if (!this.paymentController) {
      this.paymentController = createPaymentController({ wx, call, makeId: typeof newId === 'function' ? () => newId('member') : undefined,
      prepareSession: async () => {
        const app = typeof getApp === 'function' ? getApp() : null;
        const cloud = app && (typeof app.ensureCloud === 'function' ? await app.ensureCloud() : await app.cloudReady);
        if (cloud && typeof cloud.ensureSession === 'function') await cloud.ensureSession({ minTtlMs: 60000, pinForMs: 25000 });
      },
      onDiagnostic: (eventName, fields) => this.trackConversion(eventName, fields),
      onPriceChanged: product => this.applyPriceChange(product),
      onUpdate: patch => {
        if (this.pageRetired) return;
        const { paymentPendingPlanId, paymentDiagnosticCode, ...view } = patch;
        this.paymentPendingPlanId = paymentPendingPlanId;
        this.paymentDiagnosticCode = paymentDiagnosticCode;
        const pendingChanged = hasKey(view, 'paymentPendingId') && view.paymentPendingId !== this.data.paymentPendingId;
        if (pendingChanged) this.disconnectOfferObserver();
        this.setData(view, () => { if (pendingChanged) this.observeMembershipOffer(); });
        if (hasKey(view, 'paymentPendingId')) this.setOrderRecords(this.data.orders);
        if (paymentPendingPlanId && paymentPendingPlanId !== this.data.selectedPlanId) this.selectMemberProduct(paymentPendingPlanId);
      },
      onResolved: async ({ membership }) => {
        if (this.pageRetired) return;
        this.accountGeneration = (this.accountGeneration || 0) + 1;
        this.ordersGeneration = (this.ordersGeneration || 0) + 1;
        this.refreshing = null;
        invalidateBootstrap(); invalidateFollows(); this.ordersLoadedAt = 0;
        this.applyConfirmedMembership(membership);
        this.resumeMemberFollow(membership);
        await Promise.all([
          this.refreshAccount({ quiet: true, force: false, skipOrders: true, generation: this.accountGeneration }),
          this.loadOrders({ force: true }),
        ]);
      },
      });
      if (this.pageVisible) this.paymentController.show();
    }
    return this.paymentController;
  },

  applyConfirmedMembership(membership) {
    const boot = this.data.boot;
    const limits = { ...boot.limits, ...membership.limits };
    this.accountSnapshot = { ...this.accountSnapshot, membership, limits };
    const canUpgradeMembership = Boolean(this.data.showPurchaseShop && membership.active && !membership.isTester
      && upgradeProducts((boot.memberProducts || []).filter(item => item.available), membership).length);
    this.setData({
      boot: { ...boot, member: membership.active, limits },
      membership: presentMembership(membership), showOrders: true,
      membershipUpgradeOpen: !membership.active && !membership.isTester && this.data.showPurchaseShop,
      purchaseMode: membership.active ? 'renew' : 'purchase', canUpgradeMembership,
      membershipUpgradePreview: renewalPreview(boot.memberProduct, membership),
    }, () => this.observeMembershipOffer());
    this.refreshReadiness();
  },

  confirmPaymentAction(options) {
    if (typeof wx.showModal !== 'function') return Promise.resolve(false);
    this.setData({ paymentConfirming: true });
    return new Promise(resolve => {
      const finish = confirmed => {
        if (this.cancelPaymentConfirmation !== cancel) return;
        this.cancelPaymentConfirmation = null;
        this.setData({ paymentConfirming: false });
        resolve(confirmed);
      };
      const cancel = () => finish(false);
      this.cancelPaymentConfirmation = cancel;
      try {
        languageUI.modal({ ...options, success: result => finish(Boolean(result.confirm)), fail: cancel });
      } catch (_) { cancel(); }
    });
  },

  applyPriceChange(product) {
    if (this.pageRetired || !this.data.boot || !product || !Number.isSafeInteger(product.priceFen) || product.priceFen <= 0
      || !Number.isInteger(product.days) || product.days <= 0) return;
    const id = planId(product), products = this.data.boot.memberProducts.map(item => item.planId === id ? presentMemberProduct({ ...item, ...product }) : item);
    invalidateBootstrap();
    const available = products.filter(item => item.available);
    this.setData({ boot: { ...this.data.boot, memberProducts: products },
      displayMemberProducts: this.data.purchaseMode === 'upgrade' ? upgradeProducts(available, this.data.membership) : available });
    this.selectMemberProduct(id);
    this.setData({ paymentError: '套餐价格已更新，本次未发起付款。请核对当前金额后重新确认购买。' });
  },

  async onBuyMembership() {
    if (this.pageRetired || this.isNativeAuthorizationBusy() || this.data.redeeming || this.data.paymentBusy || this.data.paymentChecking || this.data.paymentConfirming || !this.data.ready || !this.data.boot) return;
    if (!this.data.paymentPendingId) {
      if (!this.data.showPurchaseShop || !this.data.boot.paymentReady) return;
      const selected = (this.data.boot.memberProducts || []).find(item => item.planId === this.data.selectedPlanId) || this.data.boot.memberProduct;
      if (this.data.purchaseMode === 'upgrade' && !upgradeProducts([selected], this.data.membership).length) return;
      if (!selected || !planPurchasable(selected, wx)) {
        this.setData({ paymentError: '会员购买暂不可用，现有会员权益不受影响。' });
        return;
      }
    }
    const targetRequired = !this.data.membership || !this.data.membership.active;
    if (!this.data.paymentPendingId && targetRequired && (this.data.checkoutLoading || this.data.checkoutMessage)) return;
    const checkout = this.currentCheckout();
    if (!this.data.paymentPendingId && targetRequired && this.data.checkoutMessage) return;
    const checkoutRevision = checkout && checkout.revision;
    const notice = this.data.boot.purchaseNotice;
    const selectedPlanId = this.data.selectedPlanId;
    const consentGeneration = this.paymentConsentGeneration || 0;
    const consentAccount = this.data.boot.identity.userKey;
    const consentOrder = this.data.paymentPendingId;
    const packageText = this.data.paymentOrderSummary || `${this.data.boot.memberProduct.days} 天会员 · ${this.data.boot.priceText}`;
    const consentTerms = JSON.stringify({ priceFen: this.data.boot.memberProduct.priceFen, days: this.data.boot.memberProduct.days, notice });
    const extension = renewalPreview(this.data.boot.memberProduct, this.data.membership);
    const extensionNotice = this.data.membership && this.data.membership.active
      ? `\n\n${extension.extensionText}，剩余有效期保留，不抵扣差价。${extension.expiresAtText ? '\n预计到期：' + extension.expiresAtText + '，以支付确认后的账户为准。' : ''}` : '';
    this.trackConversion('offer_cta_clicked');
    const intent = checkout || (!this.data.contextualCheckout ? this.legacyMemberFollow() : null);
    const confirmed = await this.confirmPaymentAction({
      title: '购买须知',
      content: `${packageText}\n\n${notice}${extensionNotice}${intent ? '\n\n开通后继续设置关注：' + intent.title + (intent.storeText ? '\n门店：' + intent.storeText : '') + '\n提醒需你主动授权，保存前可再次确认。' : ''}\n\n确认即表示已阅读并同意上述说明。`,
      confirmText: '同意购买',
      confirmColor: '#00C375',
      cancelText: '取消',
    });
    if (this.pageRetired) return;
    if (!confirmed || this.pageVisible === false || this.data.redeeming || selectedPlanId !== this.data.selectedPlanId
      || consentGeneration !== (this.paymentConsentGeneration || 0) || consentAccount !== this.data.boot.identity.userKey
      || consentOrder !== this.data.paymentPendingId) return;
    // Keep the controller's product aligned with the card the user just paid for.
    const latestSelected = (this.data.boot.memberProducts || []).find(item => item.planId === this.data.selectedPlanId) || this.data.boot.memberProduct;
    if (!this.data.paymentPendingId && this.data.purchaseMode === 'upgrade' && !upgradeProducts([latestSelected], this.data.membership).length) return;
    if (latestSelected) this.ensurePaymentController().sync(this.data.boot.identity, latestSelected);
    const latestPackage = this.data.paymentOrderSummary || `${this.data.boot.memberProduct.days} 天会员 · ${this.data.boot.priceText}`;
    const latestTerms = JSON.stringify({ priceFen: this.data.boot.memberProduct.priceFen, days: this.data.boot.memberProduct.days, notice: this.data.boot.purchaseNotice });
    if (consentTerms !== latestTerms || packageText !== latestPackage) {
      this.setData({ paymentError: '套餐金额或说明已更新，请查看当前内容后重新确认购买。' });
      return;
    }
    if (checkoutRevision) {
      const latest = this.currentCheckout();
      if (!latest || latest.revision !== checkoutRevision || latest.targetSignature !== checkout.targetSignature) return;
    }
    return this.ensurePaymentController().buy();
  },

  onCheckPayment() {
    if (this.pageRetired || this.isNativeAuthorizationBusy() || this.data.redeeming || this.data.paymentConfirming) return;
    return this.ensurePaymentController().check();
  },

  async onAbandonPayment() {
    if (this.pageRetired || this.isNativeAuthorizationBusy() || this.data.redeeming || this.data.paymentBusy || this.data.paymentChecking || this.data.paymentConfirming
      || !this.data.paymentPendingId || !this.data.boot) return;
    const consentGeneration = this.paymentConsentGeneration || 0;
    const consentAccount = this.data.boot.identity.userKey;
    const consentOrder = this.data.paymentPendingId;
    const confirmed = await this.confirmPaymentAction({
      title: '放弃这笔订单',
      content: '放弃前会先向微信核对一次：已付款会直接开通会员，确认没有付款才会放弃，之后可以重新购买。',
      confirmText: '确认放弃',
      cancelText: '再等等',
    });
    if (this.pageRetired) return;
    if (!confirmed || this.pageVisible === false || this.data.redeeming
      || consentGeneration !== (this.paymentConsentGeneration || 0) || consentAccount !== this.data.boot.identity.userKey
      || consentOrder !== this.data.paymentPendingId) return;
    return this.ensurePaymentController().abandon();
  },

  noop() {},

  onOpenRedemption() {
    if (this.pageRetired || this.isNativeAuthorizationBusy() || this.data.redeeming || this.data.paymentBusy || this.data.paymentChecking || this.data.paymentConfirming) return;
    if (this.data.membership?.isTester && !this.data.redemptionOpen) return;
    const open = !this.data.redemptionOpen;
    this.setData({ redemptionOpen: open, redemptionCode: '', redemptionError: null, redemptionResult: null });
    this.setTabBarOverlay(open);
  },

  setTabBarOverlay(hidden) {
    setTabBarOverlay(this, Boolean(hidden), 'redemption');
  },

  onRedemptionInput(e) {
    if (this.pageRetired || this.data.redeeming) return;
    this.setData({ redemptionCode: String(e.detail.value || ''), redemptionError: null, redemptionResult: null });
  },

  async onRedeemCode() {
    if (this.pageRetired || this.isNativeAuthorizationBusy() || this.data.redeeming || this.data.paymentBusy || this.data.paymentChecking || this.data.paymentConfirming) return;
    if (this.data.membership?.isTester) return;
    const account = this.orderAccount();
    if (!account || !this.accountStillCurrent()) return;
    const code = this.data.redemptionCode.trim();
    if (!code) { this.setData({ redemptionError: '请输入兑换码。' }); return; }
    // Suspend order polling while another server-side membership change runs.
    if (this.paymentController) this.paymentController.hide();
    this.accountGeneration = (this.accountGeneration || 0) + 1;
    const generation = this.accountGeneration;
    this.refreshing = null;
    this.ordersGeneration = (this.ordersGeneration || 0) + 1;
    this.setData({ redeeming: true, redemptionError: null, redemptionResult: null, ordersLoading: false });
    const current = () => !this.pageRetired && generation === this.accountGeneration
      && account === this.orderAccount() && this.accountStillCurrent();
    let confirmed = false;
    try {
      const result = await call('member.redeemCode', { code, expectedUserKey: account });
      if (!current()) return;
      const membership = result && result.membership;
      if (!result || result.redeemed !== true || !membership || typeof membership.active !== 'boolean' || !(Number.isFinite(Date.parse(membership.expiresAt)) || (!membership.active && membership.expiresAt === null)) || !Number.isFinite(membership.remainingMs)) throw new Error('兑换结果尚未确认');
      invalidateBootstrap(); invalidateFollows();
      this.ordersLoadedAt = 0;
      const already = result.alreadyRedeemed === true;
      this.applyConfirmedMembership(membership);
      this.setData({ redemptionCode: '',
        redemptionResult: { title: already ? '此账号已兑换过' : '兑换成功',
          detail: already ? (membership.active ? '本次未重复增加时间，当前会员有效期见上方。' : membership.expiresAt ? '本次未重新开通，当前会员已到期。' : '本次未重新开通，当前账号没有生效的会员。') : '会员有效期已更新，现在可以使用会员权益。',
          kind: already ? 'info' : 'ok' } });
      confirmed = true;
      if (!already) { confirmTap(); this.resumeMemberFollow(membership); }
    } catch (error) {
      if (current()) this.setData({ redemptionError: redemptionErrorText(error) });
    } finally {
      if (current()) this.setData({ redeeming: false });
    }
    // A failed account/record refresh never undoes the server-confirmed result.
    if (confirmed) await Promise.all([this.refresh({ quiet: true, force: true, skipOrders: true }), this.loadOrders({ force: true })]);
    if (!this.pageRetired && this.pageVisible && this.paymentController) this.paymentController.show();
  },

  /** Offer the configuration a non-member tried to follow on the query page. */
  resumeMemberFollow(membership) {
    if (this.data.contextualCheckout) {
      if (membership && membership.active && !this.pageRetired) this.currentCheckout();
      return; // The visible continuation button preserves explicit save/authorization consent.
    }
    if (typeof getApp !== 'function') return;
    const app = getApp(), intent = this.legacyMemberFollow();
    if (!intent || !membership || !membership.active || this.pageRetired) return;
    const account = this.data.boot && this.data.boot.identity && this.data.boot.identity.userKey;
    const generation = this.paymentConsentGeneration || 0;
    app.globalData.pendingMemberFollow = null;
    languageUI.modal({
      title: '会员已开通',
      content: `继续关注「${intent.title}」？可在关注页确认门店后保存。`,
      confirmText: '去关注',
      cancelText: '稍后',
      success: r => {
        if (!r.confirm || this.pageRetired || this.pageVisible === false || generation !== (this.paymentConsentGeneration || 0)
          || account !== (this.data.boot && this.data.boot.identity && this.data.boot.identity.userKey)) return;
        app.globalData.pendingFollow = { partNumber: intent.partNumber, storeNumbers: intent.storeNumbers.slice(), userKey: account };
        switchToTab({ url: '/pages/follow/index' });
      },
    });
  },

  invalidateNotificationRead() {
    this.notificationGeneration = (this.notificationGeneration || 0) + 1;
    this.notificationReadPromise = null;
    this.notificationsLoadedAt = 0;
  },

  rememberNotificationSnapshot(notifications, clearBefore) {
    if (!clearBefore) return;
    // Pages fetched with the original cursor belong to the same clear boundary.
    // Keep their IDs with the confirmation/retry, including pages arriving while
    // its modal is open. A genuinely newer first-page snapshot has another token.
    for (const action of [this.confirmingNotificationClear, this.failedNotificationAction]) {
      if (!action || action.type !== 'clear' || action.before !== clearBefore) continue;
      const ids = new Set(action.visibleIds || []);
      for (const notification of notifications) ids.add(notification.id);
      action.visibleIds = [...ids];
    }
  },

  async loadNotifications({ force = false, targetCount, afterChange = false } = {}) {
    if (this.notificationUnloaded || this.pageVisible === false || this.data.notificationActionBusy || !this.accountStillCurrent()) return;
    if (!force && this.notificationReadPromise) return this.notificationReadPromise;
    if (!force && this.notificationsLoadedAt && Date.now() - this.notificationsLoadedAt < SECONDARY_CACHE_MS) return;
    const generation = (this.notificationGeneration || 0) + 1;
    this.notificationGeneration = generation;
    const wanted = this.data.showNotifications ? Math.max(20, targetCount || this.data.notifications.length) : 20;
    this.setData({ notificationsLoading: true, notificationsLoadingMore: false, notificationsError: null, notificationsMoreError: null });
    const pending = (async () => {
      try {
        const notifications = [], seen = new Set(), cursors = new Set();
        let cursor = null, hasMore = false, clearBefore = null, fetchedPages = 0, paginationKnown = false;
        do {
          const data = await call('notify.list', { limit: 20, ...(cursor ? { cursor } : {}) });
          if (this.notificationUnloaded || generation !== this.notificationGeneration || !this.accountStillCurrent()) return;
          fetchedPages++;
          if (!cursor) clearBefore = data.clearBefore || null;
          this.rememberNotificationSnapshot(data.notifications || [], clearBefore);
          for (const item of data.notifications || []) if (!seen.has(item.id)) { seen.add(item.id); notifications.push(presentNotification(item)); }
          cursor = data.nextCursor || null;
          hasMore = Boolean(data.hasMore && cursor && !cursors.has(cursor));
          paginationKnown = typeof data.hasMore === 'boolean' && (!data.hasMore || hasMore);
          if (cursor) cursors.add(cursor);
        } while (hasMore && this.data.showNotifications && fetchedPages < Math.ceil(wanted / 20));
        this.notificationsNextCursor = cursor;
        this.setData({ notifications, notificationsHasMore: hasMore, notificationsPaginationKnown: paginationKnown, notificationsClearBefore: clearBefore });
        this.notificationsLoadedAt = Date.now();
      } catch (e) {
        if (!this.notificationUnloaded && generation === this.notificationGeneration && this.accountStillCurrent()) this.setData({ notificationsError: afterChange ? '提醒记录已清理，但列表刷新失败。请重试加载最新记录。' : '提醒记录暂时加载失败，已显示的记录会保留，请重试。' });
      } finally {
        if (!this.notificationUnloaded && generation === this.notificationGeneration) this.setData({ notificationsLoading: false });
      }
    })();
    this.notificationReadPromise = pending;
    try { return await pending; }
    finally { if (this.notificationReadPromise === pending) this.notificationReadPromise = null; }
  },

  async onLoadMoreNotifications() {
    if (this.notificationUnloaded || this.pageVisible === false || this.data.notificationActionBusy || this.notificationReadPromise || !this.data.notificationsHasMore || !this.notificationsNextCursor || !this.accountStillCurrent()) return;
    const generation = (this.notificationGeneration || 0) + 1;
    this.notificationGeneration = generation;
    const cursor = this.notificationsNextCursor;
    const clearBefore = this.data.notificationsClearBefore;
    this.setData({ notificationsLoadingMore: true, notificationsMoreError: null });
    const pending = (async () => {
      try {
        const data = await call('notify.list', { limit: 20, cursor });
        if (this.notificationUnloaded || generation !== this.notificationGeneration || !this.accountStillCurrent()) return;
        this.rememberNotificationSnapshot(data.notifications || [], clearBefore);
        const seen = new Set(this.data.notifications.map(item => item.id));
        const additional = (data.notifications || []).filter(item => { if (seen.has(item.id)) return false; seen.add(item.id); return true; }).map(presentNotification);
        this.notificationsNextCursor = data.nextCursor || null;
        this.setData({ notifications: [...this.data.notifications, ...additional],
          notificationsHasMore: Boolean(data.hasMore && data.nextCursor && data.nextCursor !== cursor),
          notificationsPaginationKnown: typeof data.hasMore === 'boolean' && (!data.hasMore || Boolean(data.nextCursor && data.nextCursor !== cursor)) });
      } catch (e) {
        if (!this.notificationUnloaded && generation === this.notificationGeneration && this.accountStillCurrent()) this.setData({ notificationsMoreError: '更早的提醒加载失败，请重试。' });
      } finally {
        if (!this.notificationUnloaded && generation === this.notificationGeneration) this.setData({ notificationsLoadingMore: false });
      }
    })();
    this.notificationReadPromise = pending;
    try { return await pending; }
    finally { if (this.notificationReadPromise === pending) this.notificationReadPromise = null; }
  },

  async confirmNotificationAction(action) {
    if (this.notificationUnloaded || this.pageVisible === false || this.data.notificationActionBusy || this.data.notificationConfirming || !this.accountStillCurrent()) return;
    const session = this.pageSession || 0;
    const consent = this.notificationConsentGeneration || 0;
    const account = this.orderAccount();
    if (action.type === 'clear') this.confirmingNotificationClear = action;
    this.setData({ notificationConfirming: true });
    let confirmed = false;
    try {
      confirmed = await new Promise(resolve => languageUI.modal({
        title: action.type === 'clear' ? '清空提醒记录' : '删除这条提醒记录',
        content: action.type === 'clear'
          ? '将清空本次列表加载时已有的全部个人提醒记录，包括尚未加载的更早记录。后来新到的提醒会保留。不会取消关注、撤回微信消息或删除库存历史。'
          : '仅从你的提醒记录中移除这一条，不会取消关注、撤回微信消息或删除库存历史。',
        confirmText: action.type === 'clear' ? '确认清空' : '确认删除', confirmColor: '#D64545',
        success: result => resolve(Boolean(result.confirm)), fail: () => resolve(false),
      }));
    } finally {
      if (this.confirmingNotificationClear === action) this.confirmingNotificationClear = null;
      if (this.isCurrentSession(session)) this.setData({ notificationConfirming: false });
    }
    if (confirmed && this.isCurrentSession(session) && consent === (this.notificationConsentGeneration || 0)
      && account === this.orderAccount() && this.pageVisible !== false) {
      return this.applyNotificationAction(action);
    }
  },

  onDeleteNotification(e) {
    const id = e.currentTarget.dataset.id;
    if (!this.data.notifications.some(item => item.id === id)) return;
    return this.confirmNotificationAction({ type: 'delete', id });
  },

  onClearNotifications() {
    const before = this.data.notificationsClearBefore;
    if (!this.data.notifications.length || !before) return;
    // This opaque server token remains fixed while the confirmation is open.
    return this.confirmNotificationAction({ type: 'clear', before, visibleIds: this.data.notifications.map(item => item.id) });
  },

  async applyNotificationAction(action) {
    if (this.notificationUnloaded || this.data.notificationActionBusy || !this.accountStillCurrent()) return;
    const session = this.pageSession || 0;
    const targetCount = this.data.notifications.length;
    this.invalidateNotificationRead();
    this.setData({ notificationActionBusy: action.type, notificationDeletingId: action.id || '', notificationsLoading: false, notificationsLoadingMore: false,
      notificationsError: null, notificationsMoreError: null, notificationsActionError: null });
    let applied = false;
    try {
      const response = await call(action.type === 'clear' ? 'notify.clear' : 'notify.delete', action.type === 'clear' ? { before: action.before } : { id: action.id });
      if (action.type === 'clear' ? !response.cleared : !response.deleted) throw new Error('清理结果尚未确认');
      if (!this.isCurrentSession(session) || !this.accountStillCurrent()) return;
      const removed = new Set(action.type === 'clear' ? action.visibleIds : [action.id]);
      this.setData({ notifications: this.data.notifications.filter(item => !removed.has(item.id)), notificationsClearBefore: null });
      this.failedNotificationAction = null;
      applied = true;
      toast(action.type === 'clear' ? '已清空此前的提醒记录' : '已删除提醒记录', 'success');
    } catch (error) {
      if (this.isCurrentSession(session) && this.accountStillCurrent()) {
        this.failedNotificationAction = action;
        this.setData({ notificationsActionError: action.type === 'clear' ? '清空结果未确认，记录暂时保留。可重试原清空操作，新到提醒不受影响。' : '删除结果未确认，记录暂时保留。请重试。' });
      }
    } finally {
      if (this.isCurrentSession(session)) this.setData({ notificationActionBusy: '', notificationDeletingId: '' });
    }
    if (applied) return this.loadNotifications({ force: true, targetCount, afterChange: true });
  },

  onRetryNotificationAction() {
    if (this.failedNotificationAction && !this.data.notificationConfirming) return this.applyNotificationAction(this.failedNotificationAction);
  },

  onRetryNotifications() {
    return this.loadNotifications({ force: true });
  },

  onRetryOrders() {
    return this.loadOrders({ force: true });
  },

  async onSignin() {
    if (this.pageRetired || this.pageVisible === false || this.data.signing) return;
    const owner = this.orderAccount();
    if (!owner || owner !== currentQuotaOwner()) return this.refresh({ quiet: true, force: true });
    topUpReminderCredit();
    const session = this.pageSession || 0;
    this.setData({ signing: true });
    try {
      const data = await call('quota.signin', { expectedUserKey: owner });
      if (!this.isCurrentSession(session) || owner !== currentQuotaOwner()) return;
      if (data.granted > 0) confirmTap();
      else if (data.reason === 'already_signed_in') toast('今天已签到');
      else if (data.reason === 'daily_cap_reached') toast('今日获取次数已达上限');
      else if (data.reason === 'balance_cap_reached') toast(`余额已达上限 ${data.quota.balanceCap} 次`);
      if (publishQuota(data.quota, owner) !== false) this.setData({ quota: currentQuota() || data.quota });
    } catch (error) {
      if (this.isCurrentSession(session) && owner === currentQuotaOwner()) showError(error);
    } finally {
      if (this.isCurrentSession(session)) this.setData({ signing: false });
    }
  },

  onOpenPendingReward() {
    if (this.pageRetired || !this.data.tasks.some(task => task.id === 'view_history' && task.claimable)) return;
    navigation.navigateTo({ url: '/pages/history/index' });
  },

  /** Allowance, renewal and reminder-credit rules live in the guide's FAQ. */
  onMembershipHelp() {
    if (!this.pageRetired) navigation.navigateTo({ url: '/pages/guide/index?section=membership&from=mine' });
  },

  onToggleReleaseNotes() {
    if (this.pageRetired) return;
    this.setData({ showReleaseNotes: !this.data.showReleaseNotes, ...releaseNotesPage() });
  },

  onPreviousReleaseNotes() {
    if (this.pageRetired || !this.data.showReleaseNotes || this.data.releaseNotesPage <= 1) return;
    this.setData(releaseNotesPage(this.data.releaseNotesPage - 1));
  },

  onNextReleaseNotes() {
    if (this.pageRetired || !this.data.showReleaseNotes || this.data.releaseNotesPage >= RELEASE_NOTES_PAGE_COUNT) return;
    this.setData(releaseNotesPage(this.data.releaseNotesPage + 1));
  },

  onToggleReminderSettings() {
    if (!this.pageRetired) this.setData({ showReminderSettings: !this.data.showReminderSettings });
  },

  async onToggleNotifications() {
    if (this.pageRetired || this.data.notificationActionBusy || this.data.notificationConfirming || !this.accountStillCurrent()) return;
    const showNotifications = !this.data.showNotifications;
    this.setData({ showNotifications });
    if (showNotifications) await this.loadNotifications();
  },

  consumePendingSection({ refreshing = false } = {}) {
    if (this.pageRetired || !this.pageVisible || !this.data.ready || this.data.loadError || typeof getApp !== 'function') return;
    const section = getApp().globalData.pendingMineSection;
    if (!['reminder-center', 'reminder-settings', 'membership-card', 'membership-offer', 'quota-card', 'notification-records'].includes(section)) return;
    let anchor = section;
    if (section === 'membership-offer') {
      if (this.data.canUpgradeMembership && this.canChangeMembershipPurchase()) this.onOpenMembershipUpgrade();
      if (!this.data.membershipUpgradeOpen || !this.data.showPurchaseShop || this.data.paymentPendingId) anchor = 'membership-card';
    }
    if (section === 'reminder-settings') this.setData({ showReminderSettings: true });
    if (section === 'notification-records') {
      this.setData({ showNotifications: true });
      if (!refreshing) this.loadNotifications();
    }
    const nextTick = wx.nextTick || (fn => fn());
    nextTick(() => {
      if (this.pageRetired || !this.pageVisible || getApp().globalData.pendingMineSection !== section) return;
      getApp().globalData.pendingMineSection = null;
      wx.pageScrollTo({ selector: '#' + anchor, duration: 240 });
    });
  },

  onNotificationAction(e) {
    if (this.pageRetired || this.data.notificationActionBusy || this.data.notificationConfirming) return;
    const notification = this.data.notifications.find(item => item.id === e.currentTarget.dataset.id);
    if (!notification) return;
    const action = notificationAdvice(notification).action;
    if (action === 'uncertain') {
      languageUI.modal({ title: '发送结果尚未确认', content: '这条消息可能已交给微信，但服务未取得明确结果。请先检查微信中的订阅消息；为避免重复打扰，不会自动重发这条旧提醒。新的补货变化仍按当前设置处理。', showCancel: false });
      return;
    }
    if (action === 'explain') {
      const inventoryPage = marketLabel(notification.market) ? '「其他站点」' : '小哨页';
      const explanations = { already_notified: '同一配置与门店的这一轮有货已处理过提醒，本次不重复发送，也不消耗提醒次数。确认断货后再次到货时，会按有效授权与提醒设置处理。', cooldown: '短时间内同一配置与门店的重复变化会合并控制提醒频率。本次未发送，之后的新变化仍按有效授权与提醒设置处理。', event_expired: `这次取货变化已经超过发送时限，为避免用旧信息打扰你，本次不发送。可到${inventoryPage}查看新的观测。`, credit_released: '本次提醒已取消，预留的授权次数已恢复。这条旧提醒不会重新发送。',
        event_superseded: `发送前再次检查时，库存状态已变化，因此这条旧提醒未发送，未消耗提醒次数。可到${inventoryPage}查看新的观测。`,
        event_unconfirmed: '发送前未能再次确认库存状态，因此本次未发送，未消耗提醒次数。后台恢复有效观测后，新的变化仍按当前设置处理。',
        event_invalid_time: `这条提醒的记录时间异常，无法确认信息是否及时，因此本次未发送，未消耗提醒次数。可到${inventoryPage}查看新的观测。` };
      languageUI.modal({ title: '本次未发送原因', content: explanations[notification.reason], showCancel: false });
      return;
    }
    if (action === 'settings' || action === 'membership') {
      getApp().globalData.pendingMineSection = action === 'settings' ? 'reminder-settings' : 'membership-card';
      this.consumePendingSection();
      return;
    }
    if (['authorization', 'follow', 'service'].includes(action)) {
      if (marketLabel(notification.market)) {
        if (navigation.isNavigating()) return;
        const app = getApp();
        const target = { market: notification.market, partNumber: notification.partNumber, storeNumber: notification.storeNumber };
        app.globalData.pendingMarketTarget = target;
        if (!switchToTab({ url: '/pages/markets/index', fail: () => {
          if (app.globalData.pendingMarketTarget === target) app.globalData.pendingMarketTarget = null;
          toast('页面切换未完成，请重试');
        } })) app.globalData.pendingMarketTarget = null;
        return;
      }
      getApp().globalData.pendingFollowFocus = { section: action === 'follow' ? 'follow-configurations' : 'reminder-health', partNumber: action === 'follow' ? notification.partNumber : null };
      switchToTab({ url: '/pages/follow/index' });
    }
  },

  async saveSettings(patch) {
    if (this.pageRetired || this.data.savingSettings) return;
    const session = this.pageSession || 0;
    const account = this.orderAccount(), accountGeneration = this.orderAccountGeneration || 0;
    const samePage = () => this.isCurrentSession(session) && account === this.orderAccount()
      && accountGeneration === (this.orderAccountGeneration || 0);
    // A different tab can replace the owner and then invalidate the bootstrap.
    const current = () => samePage() && this.accountStillCurrent({ detach: this.pageVisible !== false });
    if (!account || !current()) return;
    this.setData({ savingSettings: true });
    try {
      const data = await call('user.updateSettings', { ...patch, expectedUserKey: account });
      if (!current()) return;
      const settings = data.settings;
      this.setData({ settings, ...this.presentDnd(settings) });
      if (this.accountSnapshot) this.accountSnapshot = { ...this.accountSnapshot, settings };
      this.refreshReadiness();
      if (!publishSettings(settings, account)) {
        // A separate action may have invalidated the cache during this write.
        // Restore verified identity without treating a read failure as a failed save.
        invalidateBootstrap();
        try {
          const boot = await getBootstrap({ force: true });
          if (current() && boot.identity && boot.identity.userKey === account && this.pageVisible !== false) {
            this.applyBoot(boot);
            this.setData({ refreshError: null });
          }
        } catch (error) {
          if (current() && this.pageVisible !== false) this.setData({ refreshError: '设置已保存，账户信息刷新失败，请下拉刷新后再补充提醒授权。' });
        }
      }
    } catch (error) {
      if (current()) {
        showError(error);
        await this.refresh({ quiet: true, force: true });
      }
    } finally {
      if (samePage()) this.setData({ savingSettings: false });
    }
  },

  onNotifyToggle(e) {
    this.saveSettings({ notifyEnabled: Boolean(e.detail.value) });
  },

  onDndToggle(e) {
    if (this.pageRetired || this.data.savingSettings || !this.data.settings) return;
    return this.saveDndPeriods(this.editableDndPeriods(this.data.settings.dnd), Boolean(e.detail.value));
  },

  editableDndPeriods(dnd) {
    const periods = dndPeriods(dnd);
    // A missing or malformed legacy value gets an editable default only.
    // No permission or enabled state is inferred until the user saves it.
    return periods.length ? periods : [{ startMinute: 1380, endMinute: 480 }];
  },
  presentDnd(settings) {
    const periods = this.editableDndPeriods(settings && settings.dnd);
    return { dndPeriods: periods.map((period, index) => ({ ...period, index, start: minuteToTime(period.startMinute), end: minuteToTime(period.endMinute), overnight: period.startMinute > period.endMinute, allDay: period.startMinute === period.endMinute })),
      dndSummary: dndSummary(settings && settings.dnd), dndStatus: dndStatus(settings && settings.dnd) };
  },
  saveDndPeriods(periods, enabled) {
    if (this.pageRetired || this.data.savingSettings || !this.data.settings) return;
    if (!validateDndPeriods(periods)) return toast('请选择有效的免打扰时段');
    return this.saveSettings({ dnd: { enabled: enabled === undefined ? Boolean(this.data.settings.dnd && this.data.settings.dnd.enabled) : enabled, periods, ...periods[0] } });
  },
  onDndStart(e) { return this.changeDndTime(e, 'startMinute'); },
  onDndEnd(e) { return this.changeDndTime(e, 'endMinute'); },
  changeDndTime(e, field) {
    if (this.pageRetired || this.data.savingSettings || !this.data.settings) return;
    const periods = this.editableDndPeriods(this.data.settings.dnd), index = Number(e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.index || 0);
    if (!Number.isInteger(index) || !periods[index] || !/^([01]\d|2[0-3]):[0-5]\d$/.test(e.detail.value)) return;
    periods[index] = { ...periods[index], [field]: timeToMinute(e.detail.value) };
    return this.saveDndPeriods(periods);
  },
  onAddDndPeriod() {
    if (this.pageRetired || this.data.savingSettings || !this.data.settings) return;
    const periods = this.editableDndPeriods(this.data.settings.dnd);
    if (periods.length >= MAX_DND_PERIODS) return toast('最多设置 8 个时段');
    return this.saveDndPeriods([...periods, { startMinute: 720, endMinute: 780 }]);
  },
  onAddDndPreset(e) {
    if (this.pageRetired || this.data.savingSettings || !this.data.settings) return;
    const preset = e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.preset;
    const period = preset === 'night' ? { startMinute: 1380, endMinute: 480 } : preset === 'lunch' ? { startMinute: 720, endMinute: 780 } : null;
    if (!period) return;
    const periods = this.editableDndPeriods(this.data.settings.dnd);
    if (periods.some(item => item.startMinute === period.startMinute && item.endMinute === period.endMinute)) return toast('这个时段已添加，可直接调整时间');
    if (periods.length >= MAX_DND_PERIODS) return toast('最多设置 8 个时段');
    return this.saveDndPeriods([...periods, period]);
  },
  onRemoveDndPeriod(e) {
    if (this.pageRetired || this.data.savingSettings || !this.data.settings) return;
    const periods = this.editableDndPeriods(this.data.settings.dnd), index = Number(e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.index);
    if (periods.length <= 1 || !Number.isInteger(index) || !periods[index]) return;
    return this.saveDndPeriods(periods.filter((_, i) => i !== index));
  },
  refreshReadiness() {
    if (this.pageRetired || !this.data.boot) return;
    const boot = this.accountSnapshot || {}, subscription = this.data.subscription || {};
    const consent = typeof buildConsentReport === 'function' ? buildConsentReport({
      restockId: this.data.boot.templateIds && this.data.boot.templateIds[0],
      soldoutId: this.data.boot.soldoutId,
      restockTitle: this.data.boot.templateTitle || '商品到货提醒',
      soldoutTitle: '库存不足提醒',
    }) : { anyBlocked: false, restockBlocked: false, blocked: [] };
    if (JSON.stringify(this.data.consent || null) !== JSON.stringify(consent)) this.setData({ consent });
    const unavailable = this.data.settings && !this.data.settings.notifyEnabled ? '提醒已关闭'
      : activeDnd(this.data.settings) ? '当前免打扰'
      : !subscription.templateCount ? '提醒服务待配置'
      : consent.restockBlocked ? '微信权限未开启'
      : !boot.collector || !['running', 'idle'].includes(boot.collector.state) || boot.collector.observationStale ? '后台状态待确认'
      : !boot.notifications || !boot.notifications.enabled || boot.notifications.deliveryReady !== true ? '发送服务待恢复'
      : '';
    const restockLow = subscription.credits <= LOW_CREDITS;
    const soldoutLow = subscription.soldoutChosen && !consent.soldoutBlocked && subscription.soldoutCredits <= LOW_CREDITS;
    const soldoutEmpty = soldoutLow && !subscription.soldoutCredits;
    const status = !this.data.boot.member ? '' : unavailable || (!subscription.credits ? (soldoutEmpty ? '到货、断货暂无次数' : '到货暂无次数')
      : soldoutEmpty ? (restockLow ? '到货次数较少，断货暂无次数' : '断货暂无次数')
      : restockLow ? '到货次数较少' : soldoutLow ? '断货次数较少' : '');
    const reminderTopUpNeeded = Boolean(this.data.boot.member && !unavailable && !consent.anyBlocked && (restockLow || soldoutLow));
    if (this.data.reminderCenterStatus !== status || this.data.reminderTopUpNeeded !== reminderTopUpNeeded) {
      this.setData({ reminderCenterStatus: status, reminderTopUpNeeded });
    }
    const quietStatus = dndStatus(this.data.settings && this.data.settings.dnd);
    if (quietStatus !== this.data.dndStatus) this.setData({ dndStatus: quietStatus });
    this.scheduleDndClock();
  },
  stopDndClock() {
    if (this.dndClockTimer && typeof clearTimeout === 'function') clearTimeout(this.dndClockTimer);
    this.dndClockTimer = null;
  },
  scheduleDndClock() {
    if (!this.data.settings || !this.data.settings.dnd || !this.data.settings.dnd.enabled) { this.stopDndClock(); return; }
    if (this.pageRetired || this.pageVisible === false || this.dndClockTimer || typeof setTimeout !== 'function'
      || !this.data.settings || !this.data.settings.dnd || !this.data.settings.dnd.enabled) return;
    // Refresh the local status at a minute boundary; this never polls a service.
    this.dndClockTimer = setTimeout(() => {
      this.dndClockTimer = null;
      if (!this.pageRetired && this.pageVisible !== false) this.refreshReadiness();
    }, 60000 - Date.now() % 60000 + 20);
  },
  showMemberModal() {
    this.onCloseAuthorizationPanel();
    getApp().globalData.pendingMineSection = 'membership-card';
    this.consumePendingSection();
  },
  onReturnToTest() {
    if (this.pageRetired || navigation.isNavigating()) return;
    const intent = peekTestReturn();
    const url = peekTestReturnUrl();
    if (!intent || !url) { this.setData({ testReturnAvailable: false }); return; }
    navigation.navigateTo({ url, success: () => {
      const consumed = consumeTestReturnUrl(url, intent.generation);
      if (consumed && !this.pageRetired) this.setData({ testReturnAvailable: false });
    } });
  },
  onHelp() {
    if (!this.pageRetired) navigation.navigateTo({ url: '/pages/guide/index?section=prepare&from=mine' });
  },

  onOpenOrders() {
    if (this.pageRetired) return;
    this.setData({ showOrders: true }, () => {
      if (typeof wx.pageScrollTo === 'function') wx.pageScrollTo({ selector: '#membership-records', duration: 200 });
    });
    return this.loadOrders();
  },

  onDisclaimer() {
    languageUI.modal({
      title: '免责声明',
      content: '果小哨仅汇总苹果官网公开的门店取货信息，不代表 Apple 官方，不保证信息的实时性与准确性；请以苹果官网或门店实际情况为准。本工具不参与任何交易。',
      showCancel: false,
    });
  },

  onPrivacy() {
    if (this.pageRetired) return;
    const hasContract = typeof wx.openPrivacyContract === 'function';
    languageUI.modal({
      title: '隐私说明',
      content: '果小哨通过微信账号标识识别你的账户，在果小哨服务器保存查询与额度、关注的配置和门店、提醒授权与发送记录、会员和订单信息，以及你填写的到期事项和时间。点击复制时，会将所选内容写入剪贴板。\n\n你可在「小哨」删除大陆门店关注和到期事项，在「其他站点」删除对应站点的关注，在「我的」清理提醒记录，或通过「意见反馈」联系开发者。',
      showCancel: hasContract,
      cancelText: '关闭',
      confirmText: hasContract ? '微信指引' : '知道了',
      success: result => {
        if (!result.confirm || !hasContract || this.pageRetired) return;
        wx.openPrivacyContract({ fail: () => {
          if (!this.pageRetired) toast('暂时无法打开微信隐私指引，请稍后重试');
        } });
      },
    });
  },

  onToggleOrders() {
    const showOrders = !this.data.showOrders;
    this.setData({ showOrders });
    if (showOrders) return this.loadOrders();
  },

  onCopyId() {
    const id = this.data.boot.identity.userKey || this.data.boot.identity.openidMasked;
    wx.setClipboardData({ data: id, success: () => toast('已复制用户标识'), fail: () => toast('复制失败，请长按用户标识手动复制') });
  },

  onCheckoutImageError() { if (this.data.checkoutTarget) this.setData({ 'checkoutTarget.imageDisplayUrl': '' }); },

  onRetryLoad() {
    if (this.pageRetired) return;
    this.setData({ loadError: null });
    return this.refresh({ force: true });
  },

  /** Called by the tab bar when the phone reconnects. */
  onNetworkRestored() {
    if (this.pageRetired || this.pageVisible === false) return;
    if (this.data.loadError) return this.onRetryLoad();
    if (this.data.ready) return this.refresh({ quiet: true, force: true });
  },
}));

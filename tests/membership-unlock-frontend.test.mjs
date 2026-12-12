import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runtime } from './helpers/miniprogram-runtime.mjs';

const products = [
  { id: 'member_7d', planId: 'member_7d', days: 7, priceFen: 700, productId: 'vip666', limits: { maxFollows: 3, maxStoresPerFollow: 3 } },
  { id: 'member_30d', planId: 'member_30d', days: 30, priceFen: 1499, standardPriceFen: 3000, promotion: { active: true }, productId: 'vip777', limits: { maxFollows: 4, maxStoresPerFollow: 4 } },
  { id: 'member_365d', planId: 'member_365d', days: 365, priceFen: 12900, standardPriceFen: 36000, promotion: { active: true }, productId: 'vip888', limits: { maxFollows: 5, maxStoresPerFollow: 5 } },
].map(value => ({ ...value, enabled: true, paymentReady: true, iosEnabled: true }));

function createMinePage({ active = false, planId = null, enhanced = false, features = {}, customProducts = products } = {}) {
  const rt = runtime();
  rt.wx.requestVirtualPayment = () => {};
  const page = rt.instance('pages/mine/index.js');
  const expiresAt = active ? new Date(Date.now() + 18 * 86400000).toISOString() : null;
  const boot = {
    identity: { userKey: 'unlock-test-user', openidMasked: 'unlock…0001' },
    memberProducts: customProducts,
    memberProduct: customProducts[0],
    membership: { active, planId, enhanced, expiresAt, remainingMs: active ? 18 * 86400000 : 0 },
    quota: { balance: 2, tasksDoneToday: [] },
    collector: { state: 'not_deployed' },
    limits: active && planId === 'member_365d' ? { maxFollows: 5, maxStoresPerFollow: 5 } : { maxFollows: 3, maxStoresPerFollow: 3 },
    tasks: [],
    followCount: 0,
    features,
  };
  page.applyBoot(boot);
  page.setData({ ready: true });
  return { rt, page, boot };
}

test('non-member loads directly into unlock view defaulting to annual plan', () => {
  const { page } = createMinePage();
  assert.equal(page.data.selectedPlanId, 'member_365d');
  assert.equal(page.data.membershipUpgradeOpen, true);
  assert.equal(page.data.purchaseMode, 'purchase');
  assert.equal(page.data.boot.memberProduct.nameText, '年卡');
});

test('contextualCheckout feature flag without a target does not force annual default', () => {
  const { page } = createMinePage({ features: { contextualCheckout: true } });
  assert.equal(page.data.selectedPlanId, 'member_7d');
});

test('switching plans updates unlock card stats from server limits without network calls', () => {
  const { page, rt } = createMinePage();
  assert.equal(page.data.boot.memberProduct.limitConfigs, 5);
  assert.equal(page.data.boot.memberProduct.limitStores, 5);
  assert.equal(page.data.boot.memberProduct.siteScopeText, '可查阅');

  page.onSelectMemberProduct({ currentTarget: { dataset: { planId: 'member_7d' } } });
  assert.equal(page.data.selectedPlanId, 'member_7d');
  assert.equal(page.data.boot.memberProduct.limitConfigs, 3);
  assert.equal(page.data.boot.memberProduct.limitStores, 3);
  assert.equal(page.data.boot.memberProduct.siteScopeText, '不含');
  assert.equal(page.data.boot.memberProduct.includesOtherSites, false);

  page.onSelectMemberProduct({ currentTarget: { dataset: { planId: 'member_30d' } } });
  assert.equal(page.data.selectedPlanId, 'member_30d');
  assert.equal(page.data.boot.memberProduct.limitConfigs, 4);
  assert.equal(page.data.boot.memberProduct.limitStores, 4);
  assert.equal(page.data.boot.memberProduct.siteScopeText, '可查阅');
  assert.equal(page.data.boot.memberProduct.includesOtherSites, true);
  assert.equal(rt.calls.length, 0);
});

test('manual plan selection is preserved across subsequent boot refreshes', () => {
  const { page, boot } = createMinePage();
  page.onSelectMemberProduct({ currentTarget: { dataset: { planId: 'member_7d' } } });
  assert.equal(page.data.selectedPlanId, 'member_7d');
  page.applyBoot(boot);
  assert.equal(page.data.selectedPlanId, 'member_7d');
});

test('switching plans patches the price, terms and benefits together without resending the account', () => {
  const { page, rt } = createMinePage();
  const patches = [];
  const setData = page.setData;
  page.setData = (patch, done) => { patches.push(patch); setData(patch, done); };
  const choose = planId => page.onSelectMemberProduct({ currentTarget: { dataset: { planId } } });
  choose('member_30d');
  const updates = patches.filter(patch => patch.selectedPlanId);
  assert.equal(updates.length, 1);
  const [patch] = updates;
  assert.equal(patch['boot.memberProduct'].planId, patch.selectedPlanId);
  assert.equal(patch['boot.memberProduct'].limitConfigs, 4);
  assert.equal(patch['boot.priceText'], '¥14.99');
  assert.equal(patch['boot.paymentReady'], true);
  assert.ok(patch['boot.purchaseNotice']);
  assert.ok(patches.every(item => !item.boot && !item['boot.memberProducts']));
  const count = patches.length;
  choose('member_30d');
  assert.equal(patches.length, count, 'the active plan is already selected');
  assert.equal(rt.calls.length, 0);
});

test('an estimate never suggests a paid plan is free and uses the server duration', () => {
  const { page } = createMinePage({ customProducts: [
    { ...products[0], days: 10, priceFen: 105 },
    { ...products[2], priceFen: 1 },
  ] });
  assert.equal(page.data.boot.memberProduct.priceText, '¥0.01');
  assert.equal(page.data.boot.memberProduct.dailyPriceText, '');
  page.onSelectMemberProduct({ currentTarget: { dataset: { planId: 'member_7d' } } });
  assert.equal(page.data.boot.memberProduct.dailyPriceText, '约 ¥0.11 / 天');
  assert.equal(page.data.boot.priceText, '¥1.05');
});

test('a closed shop does not advertise a disabled plan or its daily estimate', () => {
  const { page } = createMinePage({ customProducts: products.map(item => ({ ...item, enabled: false, paymentReady: false })) });
  assert.equal(page.data.showPurchaseShop, false);
  assert.equal(page.data.displayMemberProducts.length, 0);
  const wxml = fs.readFileSync(new URL('../miniprogram/pages/mine/index.wxml', import.meta.url), 'utf8');
  assert.match(wxml, /wx:elif="{{showPurchaseShop && boot\.paymentReady && displayMemberProducts\.length && !paymentPendingId[^"]*" class="member-pass member-vip-offer"/);
  assert.match(wxml, /wx:if="{{selectedPlanId === item\.planId && boot\.paymentReady && item\.dailyPriceText}}"/);
});

test('active member identity distinguishes upgradeable weekly pass from highest-tier annual pass', () => {
  const weekly = createMinePage({ active: true, planId: 'member_7d', enhanced: false });
  assert.equal(weekly.page.data.canUpgradeMembership, true);
  assert.equal(weekly.page.data.membershipUpgradeOpen, false);

  const annual = createMinePage({ active: true, planId: 'member_365d', enhanced: true });
  assert.equal(annual.page.data.canUpgradeMembership, false);
  assert.equal(annual.page.data.membershipUpgradeOpen, false);
});

test('mine WXML uses unlock stats, identity regional cell, and keeps required purchase terms', () => {
  const wxml = fs.readFileSync(new URL('../miniprogram/pages/mine/index.wxml', import.meta.url), 'utf8');
  assert.doesNotMatch(wxml, /membershipOverviewBenefits/);
  assert.match(wxml, /class="member-unlock-stats ui-reveal"/);
  assert.match(wxml, /class="member-pass-title member-card-heading"[^<]*\{0\}权益/);
  assert.doesNotMatch(wxml, /class="member-pass-plan"|member-unlock-common|membership-recommended-tag/);
  assert.match(wxml, /升级解锁/);
  assert.match(wxml, /wx:if="\{\{canUpgradeMembership\}\}"[^>]*bindtap="onOpenMembershipUpgrade"/);
  assert.match(wxml, /虚拟服务一经售出不予退款；/);
  assert.match(wxml, /不自动续费，付款确认后生效。/);
  assert.match(wxml, /其他站点开放监测并获得微信授权后才会提醒/);
  assert.match(wxml, /会员权益与购买规则/);
});

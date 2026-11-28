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
  assert.equal(page.data.boot.memberProducts.find(p => p.planId === 'member_365d').recommendedText, '推荐');
  assert.equal(page.data.boot.memberProducts.find(p => p.planId === 'member_30d').recommendedText, '');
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
  assert.match(wxml, /class="member-pass-plan"/);
  assert.match(wxml, /升级解锁/);
  assert.match(wxml, /wx:if="\{\{canUpgradeMembership\}\}"[^>]*bindtap="onOpenMembershipUpgrade"/);
  assert.match(wxml, /虚拟服务一经售出不予退款；/);
  assert.match(wxml, /不自动续费，付款确认后生效。/);
  assert.match(wxml, /名额与续费常见问题/);
});

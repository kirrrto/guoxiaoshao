import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFixture, fakeFetch, appleBody, userContext, operatorContext, userKeyOf } from './helpers/fixture.mjs';

const ok = result => {
  assert.equal(result.ok, true, `expected ok, got ${JSON.stringify(result.error)}`);
  return result.data;
};
const failWith = (result, code) => {
  assert.equal(result.ok, false, 'expected failure');
  assert.equal(result.error.code, code);
  return result.error;
};

test('credit history uses the authenticated account and rejects a stale screen before looking up its ledger', async () => {
  const f = createFixture();
  ok(await f.call('quota.signin'));
  const other = userContext('other-ledger-owner');
  const reads = [];
  const list = f.repo.listLedger.bind(f.repo);
  f.repo.listLedger = (key, options) => { reads.push(key); return list(key, options); };
  failWith(await f.call('quota.ledger', { expectedUserKey: userKeyOf() }, other), 'ledger_account_changed');
  assert.deepEqual(reads, []);
  const mine = ok(await f.call('quota.ledger', { expectedUserKey: userKeyOf() }));
  assert.equal(mine.entries[0].type, 'signin_reward');
  const legacy = ok(await f.call('quota.ledger', {}, other));
  assert.deepEqual(legacy.entries, []);
  assert.deepEqual(reads, [userKeyOf(), userKeyOf(other.FROM_OPENID)]);
});

test('ping works without a user; user actions require a mini-program identity', async () => {
  const f = createFixture();
  const ping = ok(await f.call('system.ping', {}, operatorContext()));
  assert.equal(ping.hasUser, false);
  assert.equal(ping.isAdmin, true);
  assert.equal(ping.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  failWith(await f.call('user.bootstrap', {}, operatorContext()), 'user_required');
  failWith(await f.call('nope.nothing', {}), 'unknown_action');
  failWith(await f.call('system.ping', {}, userContext('oX', 'wxSOMEONEELSE')), 'app_not_allowed');
});

test('bootstrap lazily creates the user keyed by appid:openid and reports quota/membership', async () => {
  const f = createFixture();
  const data = ok(await f.call('user.bootstrap'));
  assert.equal(data.identity.appid, 'wxe96ad9e77b602f1b');
  assert.equal(data.identity.crossAccount, true);
  assert.equal(data.identity.openidMasked, 'oUSE…0001');
  assert.equal(data.membership.active, false);
  assert.equal(data.quota.balance, 0);
  assert.equal(data.followCount, 0);
  assert.equal(data.catalogVersion, 'test|v1');
  assert.ok(await f.repo.getUser(userKeyOf()));
});

test('account creation ignores unused UnionID identifiers supplied by WeChat', async () => {
  const f = createFixture();
  ok(await f.call('user.bootstrap', {}, { ...userContext(), UNIONID: 'resource-union-id', FROM_UNIONID: 'consumer-union-id' }));
  const user = await f.repo.getUser(userKeyOf());
  assert.equal(Object.hasOwn(user, 'unionid'), false);
  assert.equal(user.openid, userContext().FROM_OPENID);
});

test('sign-in grants once per Beijing day and respects caps', async () => {
  const f = createFixture({ config: { quota: { historyCost: 0 } } });
  const first = ok(await f.call('quota.signin'));
  assert.equal(first.granted, 1);
  assert.equal(first.quota.balance, 1);
  const second = ok(await f.call('quota.signin'));
  assert.equal(second.granted, 0);
  assert.equal(second.reason, 'already_signed_in');
  assert.equal(ok(await f.call('history.list', { historyQueryId: 'reward-history-01', partNumber: 'MXXX1CH/A', storeNumbers: ['R577'] })).ok, true);
  const task = ok(await f.call('quota.completeTask', { taskId: 'view_history' }));
  assert.equal(task.granted, 0);
  assert.equal(task.quota.balance, 1);
  assert.equal(task.quota.grantedToday, 1);
  failWith(await f.call('quota.completeTask', { taskId: 'made_up' }), 'unknown_task');
  f.advance(24 * 60 * 60 * 1000);
  const nextDay = ok(await f.call('quota.signin'));
  assert.equal(nextDay.granted, 1);
  assert.equal(nextDay.quota.balance, 2);
});

test('concurrent sign-ins write each account once and return its committed quota without refetching users', async () => {
  const f = createFixture();
  const accounts = [userContext(), userContext('independent-signin-owner')];
  await Promise.all(accounts.map(context => f.call('user.bootstrap', {}, context)));
  const reads = [], writes = [];
  const getUser = f.repo.getUser.bind(f.repo);
  f.repo.getUser = id => { reads.push(id); return getUser(id); };
  f.repo.transactionWriteHook = (collection, doc) => writes.push([collection, doc.userKey || doc._id]);

  const responses = await Promise.all(accounts.flatMap(context => [
    f.call('quota.signin', {}, context), f.call('quota.signin', {}, context),
  ]));
  for (const [index, context] of accounts.entries()) {
    const key = userKeyOf(context.FROM_OPENID);
    const results = responses.slice(index * 2, index * 2 + 2).map(ok);
    assert.equal(results.reduce((sum, result) => sum + result.granted, 0), 1);
    assert.equal(reads.filter(id => id === key).length, 2, 'only initial identity/account reads');
    assert.deepEqual(writes.filter(([, id]) => key === id).map(([c]) => c), ['gxs_quota_ledger', 'gxs_users']);
    assert.ok(results.every(({ quota }) => quota.signedInToday && quota.balance === 1 && quota.revision === 1));
    assert.equal((await getUser(key)).quota.balance, 1);
  }
});

test('a failed sign-in account write rolls back its ledger and can be retried once', async () => {
  const f = createFixture();
  const boot = ok(await f.call('user.bootstrap'));
  f.repo.transactionWriteHook = collection => { if (collection === 'gxs_users') throw Error('injected write failure'); };
  failWith(await f.call('quota.signin'), 'internal_error');
  assert.deepEqual((await f.repo.listLedger(boot.identity.userKey)), []);
  assert.deepEqual(ok(await f.call('user.bootstrap')).quota, boot.quota);
  f.repo.transactionWriteHook = null;
  assert.equal(ok(await f.call('quota.signin')).granted, 1);
  assert.equal(ok(await f.call('quota.signin')).granted, 0);
});

test('legacy zero earning limits cannot disable daily check-in across Beijing midnight', async () => {
  const f = createFixture({ start: '2026-11-23T15:59:59.999Z', config: { quota: { dailyGrantCap: 0, signinReward: 0, balanceCap: 2 } } });
  const signin = async () => ok(await f.call('quota.signin'));
  const first = await signin();
  assert.deepEqual([first.granted, first.quota.balance, first.quota.dailyGrantCap, first.quota.balanceCap], [1, 1, 1, 10]);
  assert.equal((await signin()).reason, 'already_signed_in');
  f.advance(1);
  const second = await signin();
  assert.deepEqual([second.granted, second.quota.balance, second.quota.grantedToday], [1, 2, 1]);
  assert.equal((await signin()).granted, 0);
});

test('check-in caps new credits at ten, preserves pending refunds and works again after spending', { timeout: 5000 }, async () => {
  let started, finish;
  const admitted = new Promise(resolve => { started = resolve; });
  const f = createFixture({ config: { quota: { balanceCap: 50, signinReward: 8, dailyGrantCap: 0 } }, fetchImpl: async () => {
    started();
    await new Promise(resolve => { finish = resolve; });
    throw Error('temporary upstream outage');
  } });
  ok(await f.call('user.bootstrap'));
  await f.repo.updateUser(userKeyOf(), { quota: { balance: 10 } });
  assert.equal(ok(await f.call('quota.signin')).reason, 'balance_cap_reached');
  const pending = f.call('query.pickup', { queryId: 'query-refund-at-cap', partNumber: 'MXXX1CH/A', storeNumbers: ['R577'] });
  await admitted;
  const grants = await Promise.all(Array.from({ length: 5 }, () => f.call('quota.signin')));
  assert.deepEqual(grants.map(ok).map(r => r.granted).sort(), [0, 0, 0, 0, 1]);
  finish();
  const refunded = ok(await pending);
  assert.deepEqual([refunded.refunded, refunded.balance], [1, 11]);
  f.advance(86400000);
  const over = ok(await f.call('quota.signin'));
  assert.deepEqual([over.reason, over.quota.balance, over.quota.signedInToday, over.quota.balanceCap], ['balance_cap_reached', 11, false, 10]);
});

test('live query: free user pays once per queryId, replays are free, empty balance is refused', async () => {
  const fetchImpl = fakeFetch({ R577: { display: 'available', storeName: '天环广场' }, R639: { display: 'unavailable', storeName: '珠江新城' } });
  const f = createFixture({ fetchImpl });
  ok(await f.call('quota.signin'));
  const payload = { queryId: 'q-0001-aaaa', partNumber: 'MJYH4CH/A', storeNumbers: ['R577', 'R639'] };
  const first = ok(await f.call('query.pickup', payload));
  assert.equal(first.ok, true);
  assert.equal(first.charged, 1);
  assert.equal(first.balance, 0);
  assert.equal(first.member, false);
  assert.deepEqual(first.results.map(r => [r.storeNumber, r.status, r.storeName]), [['R577', 'available', '天环广场'], ['R639', 'unavailable', '珠江新城']]);
  assert.deepEqual(first.results[0].events.map(e => e.type), ['first_seen_available']);
  assert.equal(fetchImpl.calls.length, 2);

  const replay = ok(await f.call('query.pickup', payload));
  assert.equal(replay.replayed, true);
  assert.equal(replay.charged, 1);
  assert.equal(fetchImpl.calls.length, 2, 'replay must not hit upstream again');

  const refused = ok(await f.call('query.pickup', { ...payload, queryId: 'q-0002-bbbb' }));
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'insufficient_credits');
  assert.equal(fetchImpl.calls.length, 2);
  const ledger = ok(await f.call('quota.ledger'));
  assert.deepEqual(ledger.entries.map(e => e.type).sort(), ['query_debit', 'signin_reward']);
  assert.equal(ledger.balance, 0);
});

test('live query: upstream failure on every store refunds the credit and never records unavailable', async () => {
  const fetchImpl = fakeFetch({ R577: { error: 'fetch failed' }, R639: { status: 503, body: 'upstream down' } });
  const f = createFixture({ fetchImpl });
  ok(await f.call('quota.signin'));
  const result = ok(await f.call('query.pickup', { queryId: 'q-fail-0001', partNumber: 'MJYH4CH/A', storeNumbers: ['R577', 'R639'] }));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'upstream_paused');
  assert.ok(result.retryAfterMs > 0, 'the first 503 already opened the shared breaker');
  assert.equal(result.charged, 1);
  assert.equal(result.refunded, 1);
  assert.equal(result.balance, 1);
  assert.deepEqual(result.results.map(r => r.status), ['unknown', 'unknown']);
  assert.equal(result.results[0].reason.code, 'transport_error');
  assert.equal(result.results[1].reason.code, 'http_error');
  const latest = await f.repo.getLatest(['R577|MJYH4CH/A']);
  assert.equal(latest[0].status, null);
  assert.equal(latest[0].unknownCount, 1);
  const bootstrap = ok(await f.call('user.bootstrap'));
  assert.equal(bootstrap.quota.balance, 1);
  assert.equal(bootstrap.quota.grantedToday, 1, 'refunds do not count as grants');
});

test('live query: partial upstream failure keeps the charge and reports per-store reasons', async () => {
  const fetchImpl = fakeFetch({ R577: { display: 'available' }, R639: { error: 'timeout' } });
  const f = createFixture({ fetchImpl });
  ok(await f.call('quota.signin'));
  const result = ok(await f.call('query.pickup', { queryId: 'q-part-0001', partNumber: 'MJYH4CH/A', storeNumbers: ['R577', 'R639'] }));
  assert.equal(result.ok, true);
  assert.equal(result.refunded, 0);
  assert.equal(result.balance, 0);
  assert.equal(result.results[1].status, 'unknown');
});

test('live query validation: part number, store list size and catalog membership', async () => {
  const f = createFixture({ config: { query: { maxStores: 2 } } });
  failWith(await f.call('query.pickup', { queryId: 'short', partNumber: 'MJYH4CH/A', storeNumbers: ['R577'] }), 'invalid_query_id');
  failWith(await f.call('query.pickup', { queryId: 'q-valid-0001', partNumber: 'nope', storeNumbers: ['R577'] }), 'invalid_part_number');
  failWith(await f.call('query.pickup', { queryId: 'q-valid-0001', partNumber: 'MJYH4CH/A', storeNumbers: [] }), 'no_stores');
  failWith(await f.call('query.pickup', { queryId: 'q-valid-0001', partNumber: 'MJYH4CH/A', storeNumbers: ['R577', 'R639', 'R320'] }), 'too_many_stores');
  failWith(await f.call('query.pickup', { queryId: 'q-valid-0001', partNumber: 'MJYH4CH/A', storeNumbers: ['R999'] }), 'unknown_store');
  failWith(await f.call('query.pickup', { queryId: 'q-valid-0001', partNumber: 'MNOPECH/A', storeNumbers: ['R577'] }), 'unknown_product');
  const unsupported = ok(await f.call('query.pickup', { queryId: 'q-valid-0001', partNumber: 'MWWW4CH/A', storeNumbers: ['R577'] }));
  assert.equal(unsupported.reason, 'unsupported_product');
});

test('new products are blocked for free users for 30 days and open to members', async () => {
  const fetchImpl = fakeFetch({ R577: { display: 'default' } });
  const f = createFixture({ fetchImpl, config: { newProductWindows: [{ familyKey: 'iphone-18-pro', releaseAt: '2026-09-11T00:00:00.000Z', label: 'iPhone 18 Pro 首发' }] } });
  ok(await f.call('quota.signin'));
  ok(await f.call('user.bootstrap'));
  const blocked = ok(await f.call('query.pickup', { queryId: 'q-new-00001', partNumber: 'MJYH4CH/A', storeNumbers: ['R577'] }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'new_product_restricted');
  assert.equal(blocked.restrictionEndsAt, '2026-10-11T00:00:00.000Z');
  assert.equal(blocked.balance, 1, 'a refused query is never charged');

  const grant = ok(await f.call('admin.grantMembership', { userKey: userKeyOf(), days: 30, grantId: 'test-grant-1' }, operatorContext()));
  assert.equal(grant.applied, true);
  const again = ok(await f.call('admin.grantMembership', { userKey: userKeyOf(), days: 30, grantId: 'test-grant-1' }, operatorContext()));
  assert.equal(again.applied, false, 'same grantId is idempotent');
  assert.equal(again.expiresAt, grant.expiresAt);

  const allowed = ok(await f.call('query.pickup', { queryId: 'q-new-00001', partNumber: 'MJYH4CH/A', storeNumbers: ['R577'] }));
  assert.equal(allowed.ok, true);
  assert.equal(allowed.member, true);
  assert.equal(allowed.charged, 0);
  assert.equal(allowed.results[0].status, 'pending');
  assert.equal(allowed.balance, 1);
});

test('history: one credit per historyQueryId, re-reads are free, events from live queries are visible', async () => {
  let display = 'unavailable';
  const fetchImpl = fakeFetch(() => ({ display }));
  const f = createFixture({ fetchImpl });
  failWith(await f.call('admin.grantCredits', { userKey: userKeyOf(), amount: 5, grantId: 'seed-credits' }, operatorContext()), 'unknown_user');
  ok(await f.call('user.bootstrap'));
  ok(await f.call('admin.grantCredits', { userKey: userKeyOf(), amount: 5, grantId: 'seed-credits' }, operatorContext()));
  const repeated = ok(await f.call('admin.grantCredits', { userKey: userKeyOf(), amount: 5, grantId: 'seed-credits' }, operatorContext()));
  assert.equal(repeated.applied, false);
  assert.equal(repeated.balance, 5);
  ok(await f.call('query.pickup', { queryId: 'q-hist-0001', partNumber: 'MXXX1CH/A', storeNumbers: ['R577'] }));
  f.advance(60 * 1000);
  display = 'available';
  ok(await f.call('query.pickup', { queryId: 'q-hist-0002', partNumber: 'MXXX1CH/A', storeNumbers: ['R577'] }));

  const first = ok(await f.call('history.list', { historyQueryId: 'h-0001-aaaa', partNumber: 'MXXX1CH/A', storeNumbers: ['R577'] }));
  assert.equal(first.charged, 1);
  assert.equal(first.balance, 2);
  assert.equal(first.dayKey, '2026-09-15');
  assert.deepEqual(first.events.map(e => e.type), ['restock_confirmed']);
  assert.equal(first.summary.restocks, 1);
  assert.equal(first.latest[0].status, 'available');

  const again = ok(await f.call('history.list', { historyQueryId: 'h-0001-aaaa', partNumber: 'MXXX1CH/A', storeNumbers: ['R577'] }));
  assert.equal(again.charged, 1);
  assert.equal(again.balance, 2, 'same history id is not charged twice');
  const otherDay = ok(await f.call('history.list', { historyQueryId: 'h-0002-bbbb', partNumber: 'MXXX1CH/A', dayKey: '2026-09-14' }));
  assert.equal(otherDay.balance, 2, 'an empty past-day result returns its reserved credit');
  assert.equal(otherDay.refunded, 1);
  assert.equal(otherDay.billing.reason, 'empty_history_refunded');
  assert.equal(otherDay.events.length, 0);
});

test('history: today of a restricted new product is closed to free users, yesterday is open', async () => {
  const f = createFixture({ config: { newProductWindows: [{ familyKey: 'iphone-18-pro', releaseAt: '2026-09-11T00:00:00.000Z' }] } });
  ok(await f.call('quota.signin'));
  const today = ok(await f.call('history.list', { historyQueryId: 'h-new-00001', partNumber: 'MJYH4CH/A' }));
  assert.equal(today.ok, false);
  assert.equal(today.reason, 'new_product_history_restricted');
  const yesterday = ok(await f.call('history.list', { historyQueryId: 'h-new-00002', partNumber: 'MJYH4CH/A', dayKey: '2026-09-14' }));
  assert.equal(yesterday.ok, true);
  assert.equal(yesterday.charged, 1);
});

test('follows: members only once the free alert is used, 3 SKUs × 3 stores, no duplicate SKU, pause/resume/remove', async () => {
  const f = createFixture();
  ok(await f.call('user.bootstrap')); await f.repo.updateUser(userKeyOf(), { firstReminderSentAt: '2026-08-20T00:00:00.000Z' });
  failWith(await f.call('follow.upsert', { followId: 'f-0001-aaaa', partNumber: 'MJYH4CH/A', storeNumbers: ['R577'] }), 'member_required');
  ok(await f.call('admin.grantMembership', { userKey: userKeyOf(), days: 30, grantId: 'grant-0001' }, operatorContext()));

  failWith(await f.call('follow.upsert', { followId: 'f-0001-aaaa', partNumber: 'MJYH4CH/A', storeNumbers: ['R577', 'R639', 'R320', 'R448'] }), 'too_many_stores');
  failWith(await f.call('follow.upsert', { followId: 'f-0001-aaaa', partNumber: 'MWWW4CH/A', storeNumbers: ['R577'] }), 'unsupported_product');
  const a = ok(await f.call('follow.upsert', { followId: 'f-0001-aaaa', partNumber: 'MJYH4CH/A', storeNumbers: ['R577', 'R577', 'R639'] }));
  assert.deepEqual(a.follow.stores.map(s => s.storeNumber), ['R577', 'R639']);
  assert.equal(a.follow.stores[0].storeName, '天环广场');
  assert.equal(a.follow.status, 'active');
  failWith(await f.call('follow.upsert', { followId: 'f-0002-bbbb', partNumber: 'MJYH4CH/A', storeNumbers: ['R320'] }), 'duplicate_part_number');
  ok(await f.call('follow.upsert', { followId: 'f-0002-bbbb', partNumber: 'MXXX1CH/A', storeNumbers: ['R320'] }));
  ok(await f.call('follow.upsert', { followId: 'f-0003-cccc', partNumber: 'MYYY2CH/A', storeNumbers: ['R448'] }));
  failWith(await f.call('follow.upsert', { followId: 'f-0004-dddd', partNumber: 'MZZZ3CH/A', storeNumbers: ['R448'] }), 'too_many_follows');

  const edited = ok(await f.call('follow.upsert', { followId: 'f-0001-aaaa', partNumber: 'MJYH4CH/A', storeNumbers: ['R320'] }));
  assert.deepEqual(edited.follow.stores.map(s => s.storeNumber), ['R320'], 'editing an existing follow does not count against limits');

  const paused = ok(await f.call('follow.pause', { followId: 'f-0002-bbbb' }));
  assert.equal(paused.follow.status, 'paused');
  const resumed = ok(await f.call('follow.resume', { followId: 'f-0002-bbbb' }));
  assert.equal(resumed.follow.status, 'active');
  ok(await f.call('follow.remove', { followId: 'f-0003-cccc' }));
  failWith(await f.call('follow.pause', { followId: 'f-0003-cccc' }), 'unknown_follow');
  const list = ok(await f.call('follow.list'));
  assert.deepEqual(list.follows.map(x => x.followId.split('|')[1]), ['f-0001-aaaa', 'f-0002-bbbb']);
  const bootstrap = ok(await f.call('user.bootstrap'));
  assert.equal(bootstrap.followCount, 2);
  const added = ok(await f.call('follow.upsert', { followId: 'f-0004-dddd', partNumber: 'MZZZ3CH/A', storeNumbers: ['R448'] }));
  assert.equal(added.follow.partNumber, 'MZZZ3CH/A');
});

test('membership expiry closes follow resume; renewals extend from the current expiry', async () => {
  const f = createFixture();
  ok(await f.call('user.bootstrap'));
  const g1 = ok(await f.call('admin.grantMembership', { userKey: userKeyOf(), days: 30, grantId: 'grant-0001' }, operatorContext()));
  ok(await f.call('follow.upsert', { followId: 'f-0001-aaaa', partNumber: 'MJYH4CH/A', storeNumbers: ['R577'] }));
  const g2 = ok(await f.call('admin.grantMembership', { userKey: userKeyOf(), days: 30, grantId: 'grant-0002' }, operatorContext()));
  assert.equal(Date.parse(g2.expiresAt) - Date.parse(g1.expiresAt), 30 * 24 * 60 * 60 * 1000);
  f.advance(61 * 24 * 60 * 60 * 1000);
  const status = ok(await f.call('member.status'));
  assert.equal(status.membership.active, false);
  assert.equal(status.orders.length, 2);
  ok(await f.call('follow.pause', { followId: 'f-0001-aaaa' }));
  await f.repo.updateUser(userKeyOf(), { firstReminderSentAt: '2026-08-20T00:00:00.000Z' });
  failWith(await f.call('follow.resume', { followId: 'f-0001-aaaa' }), 'member_required');
  const order = ok(await f.call('member.createOrder', { orderId: 'o-0001-aaaa' }));
  assert.equal(order.ok, false);
  assert.equal(order.reason, 'payment_not_enabled');
});

test('admin: config patches are whitelisted and non-admins are rejected', async () => {
  const f = createFixture();
  ok(await f.call('user.bootstrap'));
  failWith(await f.call('admin.getConfig', {}), 'forbidden');
  failWith(await f.call('admin.updateConfig', { patch: { evil: true } }, operatorContext()), 'invalid_config_key');
  failWith(await f.call('admin.updateConfig', { patch: { newProductWindows: [{ familyKey: 'x', releaseAt: 'bad' }] } }, operatorContext()), 'invalid_release_window');
  const updated = ok(await f.call('admin.updateConfig', { patch: { quota: { historyCost: 2 }, adminUserKeys: [userKeyOf()] } }, operatorContext()));
  assert.equal(updated.config.quota.historyCost, 2);
  assert.equal(updated.config.quota.queryCost, 1, 'defaults survive partial patches');
  const asPromotedUser = ok(await f.call('admin.getConfig', {}));
  assert.deepEqual(asPromotedUser.config.adminUserKeys, [userKeyOf()]);
  const stats = ok(await f.call('admin.stats', {}, operatorContext()));
  assert.equal(stats.users, 1);
  failWith(await f.call('admin.lookupUser', { userKey: 'nobody' }, operatorContext()), 'unknown_user');
});

test('subscription results are counted per template; only accepts add send credits', async () => {
  const f = createFixture({ config: { notifications: { templateIds: { restock: 'TPL_A', other: 'TPL_B', third: 'TPL_C' } } } });
  ok(await f.call('user.bootstrap')); await f.repo.updateUser(userKeyOf(), { firstReminderSentAt: '2026-08-20T00:00:00.000Z' });
  failWith(await f.call('notify.recordSubscription', { requestId: 'subscription-0000', results: { TPL_A: 'accept' } }), 'membership_required');
  await f.repo.updateUser(userKeyOf(), { membership: { expiresAt: '2026-10-15T00:00:00Z' } });
  const data = ok(await f.call('notify.recordSubscription', { requestId: 'subscription-0001', results: { TPL_A: 'accept', TPL_B: 'reject', TPL_C: 'ban' } }));
  assert.deepEqual(data.accepted, ['TPL_A']);
  assert.equal(data.subscriptions.TPL_A.credits, 1);
  assert.equal(data.subscriptions.TPL_B.credits, 0);
  const again = ok(await f.call('notify.recordSubscription', { requestId: 'subscription-0002', results: { TPL_A: 'accept' } }));
  assert.equal(again.subscriptions.TPL_A.credits, 2);
  assert.equal(ok(await f.call('notify.recordSubscription', { requestId: 'subscription-0003', results: { TPL_A: 'accept' } })).subscriptions.TPL_A.credits, 3, 'each allow adds exactly one send');
  failWith(await f.call('notify.recordSubscription', {}), 'invalid_payload');
});

test('unexpected repository failures become internal_error and are logged, not leaked', async () => {
  const f = createFixture();
  f.repo.getProduct = async () => { throw new Error('boom: connection string'); };
  const result = await f.call('query.pickup', { queryId: 'q-boom-0001', partNumber: 'MJYH4CH/A', storeNumbers: ['R577'] });
  failWith(result, 'internal_error');
  assert.equal(result.error.message.includes('connection string'), false);
  assert.equal(f.logs.length, 1);
});

test('catalog.get serves the seeded catalog with version short-circuit', async () => {
  const f = createFixture();
  const unchanged = ok(await f.call('catalog.get', { ifVersion: 'test|v1' }));
  assert.equal(unchanged.unchanged, true);
  const full = ok(await f.call('catalog.get', {}));
  assert.equal(full.stores.length, 4);
  assert.equal(full.products.length, 5);
  assert.equal(full.products[0].category, 'iphone');
  assert.ok(appleBody('R577', '天环广场', { 'MJYH4CH/A': 'available' }).includes('今天可取货'));
});

test('a session change cannot redirect a mainland watch to a different account', async () => {
  const f = createFixture();
  const other = userContext('other-account');
  const owner = ok(await f.call('user.bootstrap')).identity.userKey;
  const otherKey = ok(await f.call('user.bootstrap', {}, other)).identity.userKey;
  ok(await f.call('admin.grantMembership', { userKey: otherKey, days: 30, grantId: 'test-grant-owner' }, operatorContext()));
  const watch = { followId: 'watch-account', partNumber: 'MXXX1CH/A', storeNumbers: ['R577'], expectedUserKey: owner };
  const attempted = await f.call('follow.upsert', watch, other);
  assert.equal((await f.repo.listFollows(otherKey)).length, 0);
  failWith(attempted, 'account_changed');
  ok(await f.call('follow.upsert', { ...watch, expectedUserKey: otherKey }, other));
  assert.equal((await f.repo.listFollows(otherKey)).length, 1);
  assert.equal((await f.repo.listFollows(owner)).length, 0);
});

test('a mismatched redemption is rejected before consuming a code or an attempt', async () => {
  const f = createFixture();
  let attempts = 0;
  f.repo.redeemMembershipCode = async () => { attempts++; throw Error('unexpected redemption'); };
  const result = await f.call('member.redeemCode', { expectedUserKey: userKeyOf(), code: 'TEST-ONLY' }, userContext('other-account'));
  assert.equal(attempts, 0);
  failWith(result, 'account_changed');
});

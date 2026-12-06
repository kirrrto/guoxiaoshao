'use strict';
/**
 * CloudBase NoSQL implementation of the repository interface used by the
 * services. Every method is small and explicit so tests can provide an
 * in-memory twin (tests/helpers/memory-repo.mjs) with identical semantics.
 *
 * Conventions:
 *  - document ids are deterministic business keys where idempotency matters
 *    (users, ledger entries, queries, latest, events);
 *  - reads never throw on "not found": they return null / [];
 *  - the ledger + balance change happens inside one transaction.
 */
const { COLLECTIONS } = require('../collections');
const { isDuplicateKeyError, isMissingCollectionError } = require('../errors');
const { NON_REWARD_CREDITS } = require('../rules/quota');
const { atomicMethods } = require('./atomic-ops');
const { ALERT_TYPES } = require('../engine/events');
const { dayKey: beijingDayKey, startOfDay, addDays } = require('../time');
const { observationDayId } = require('../engine/observation-day');
const { selectObservationCoverage } = require('./observation-storage');

const CHUNK = 20;
// Read-only ID queries fit one server page; write/delete batches stay at 20.
const READ_ID_CHUNK = 100;
const scrubUserKeys = text => String(text || '').replace(/wx[a-zA-Z0-9]{16}:[A-Za-z0-9_-]{6,64}/g, 'wx***:<redacted>');

function isTransactionConflict(error) {
  if (!error || typeof error !== 'object') return false;
  const values = [error.code, error.errCode, error.errMsg, error.message].filter(value => typeof value === 'string');
  // wx-server-sdk may replace the original code with -501001 while retaining
  // the explicit CloudBase conflict inside errMsg. Do not retry generic
  // resource/network failures: their write outcome is not known.
  return values.some(value => /(?:^|[^A-Z0-9_])DATABASE_TRANSACTION_CONFLICT(?:$|[^A-Z0-9_])|\bResourceUnavailable\.TransactionConflict\b|\bdatabase transaction conflict\b|事务冲突/i.test(value));
}

async function readOne(query) {
  const result = await query.limit(1).get();
  return result.data && result.data.length ? result.data[0] : null;
}

async function readAll(query, limit = Infinity) {
  // The server SDK caps each get(). Paginate explicitly, including bulk reads.
  const rows = [];
  while (rows.length < limit) {
    const size = Math.min(100, limit - rows.length);
    const result = await query.skip(rows.length).limit(size).get();
    const page = result.data || [];
    rows.push(...page);
    if (page.length < size) break;
  }
  return rows;
}

async function transactionGet(transaction, collection, id) {
  try {
    const result = await transaction.collection(collection).doc(id).get();
    return result && result.data ? result.data : null;
  } catch (error) {
    if (isMissingCollectionError(error)) throw error;
    if (/DOCUMENT_NOT_FOUND|(?:document|record).*?(?:not exist|not found|does not exist)|文档不存在/i.test(String(error.errMsg || error.message || error.code))) return null;
    throw error;
  }
}

function createCloudbaseRepo(db, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), random = Math.random } = {}) {
  const _ = db.command;
  const col = name => db.collection(name);
  // Historical consumer reports belong to CN. Legacy observations have no
  // market field; scope every page and count before sorting or applying limits.
  const mainlandEvents = condition => col(COLLECTIONS.events).where(_.and([condition,
    _.or([{ market: _.exists(false) }, { market: null }, { market: 'CN' }])]));
  const transaction = body => db.runTransaction(async transaction => {
    const cache = new Map();
    let attemptedInsert = false;
    const get = async (collection, id) => {
      const key = `${collection}\0${id}`;
      if (!cache.has(key)) cache.set(key, await transactionGet(transaction, collection, id));
      return cache.get(key);
    };
    const put = async (collection, doc) => {
      const previous = await get(collection, doc._id);
      const { _id, ...data } = doc;
      // SDK update() flattens nested objects into dotted $set fields. Replacing
      // response:null with response:{...} that way fails in MongoDB. set()
      // replaces the transaction's complete document and preserves null/object transitions.
      if (previous) await transaction.collection(collection).doc(_id).set({ data });
      else {
        attemptedInsert = true;
        await transaction.collection(collection).add({ data: doc });
      }
      cache.set(`${collection}\0${_id}`, doc);
    };
    try {
      return await body({ get, put });
    } catch (error) {
      if (attemptedInsert && error && typeof error === 'object') error._attemptedInsert = true;
      throw error;
    }
  }, 0);
  const run = async body => {
    // Keep the SDK's original four-attempt budget. Disabling its immediate
    // recursive retries makes it roll back the failed transaction first.
    // Then jitter only explicit conflicts or concurrent first-insert duplicate
    // key races; an uncertain network/write outcome must escape unchanged.
    // These callbacks contain database work, never sends.
    for (let attempt = 0; ; attempt++) {
      try { return await transaction(body); }
      catch (error) {
        const retryable = isTransactionConflict(error) || (Boolean(error && error._attemptedInsert) && isDuplicateKeyError(error));
        if (attempt >= 3 || !retryable) throw error;
        const baseMs = 25 * 2 ** attempt;
        // Total retry waiting stays below 350ms across all three retries.
        await sleep(baseMs + Math.floor(random() * baseMs));
      }
    }
  };
  const readIds = async (collection, ids) => {
    const unique = [...new Set(ids)];
    const result = [];
    for (let i = 0; i < unique.length; i += READ_ID_CHUNK) {
      const chunk = unique.slice(i, i + READ_ID_CHUNK);
      result.push(...await readAll(col(collection).where({ _id: _.in(chunk) }).orderBy('_id', 'asc'), chunk.length));
    }
    return result;
  };

  return {
    // ---- users -------------------------------------------------------
    async getUser(userKey) {
      return readOne(col(COLLECTIONS.users).where({ _id: userKey }));
    },
    async createUser(user) {
      try {
        await col(COLLECTIONS.users).add({ data: user });
        return user;
      } catch (error) {
        if (isDuplicateKeyError(error)) return readOne(col(COLLECTIONS.users).where({ _id: user._id }));
        throw error;
      }
    },
    async updateUser(userKey, patch) {
      await col(COLLECTIONS.users).doc(userKey).update({ data: patch });
    },

    async getLaunchGiftOrderWatermark() {
      const row = await readOne(col(COLLECTIONS.orders).orderBy('_id', 'desc'));
      return row ? row._id : null;
    },
    async scanLaunchGiftOrders({ afterId = null, throughId, limit = 100 }) {
      if (!throughId) return [];
      const where = { _id: afterId ? _.gt(afterId).and(_.lte(throughId)) : _.lte(throughId) };
      const result = await col(COLLECTIONS.orders).where(where).orderBy('_id', 'asc').limit(Math.min(100, Math.max(1, Math.floor(Number(limit) || 100)))).get();
      return result.data || [];
    },

    // ---- quota ledger --------------------------------------------------
    // Atomic ledger and lifecycle methods are attached below via atomicMethods.
    async listLedger(userKey, { dayKey, limit, rewardsOnly = false } = {}) {
      const where = dayKey ? { userKey, dayKey } : { userKey };
      const ledger = col(COLLECTIONS.ledger);
      // Legacy zero-amount sign-in/task rows still prove completion. Other
      // types only contribute positive rewards, including older custom types.
      const query = rewardsOnly ? ledger.where(_.and([where, _.or([
        { type: _.in(['signin_reward', 'task_reward']) }, { delta: _.gt(0), type: _.nin(NON_REWARD_CREDITS) },
      ])])).field({ type: true, delta: true, taskId: true }) : ledger.where(where);
      return readAll(query.orderBy('createdAt', 'desc').orderBy('_id', 'desc'), limit || 50);
    },

    // ---- config & catalog ---------------------------------------------
    async getConfig() {
      return readOne(col(COLLECTIONS.config).where({ _id: 'runtime' }));
    },
    async saveConfig(config) {
      const { _id, ...data } = config;
      await col(COLLECTIONS.config).doc('runtime').set({ data });
    },
    async getCatalogMeta() {
      return readOne(col(COLLECTIONS.config).where({ _id: 'catalog' }));
    },
    async getBootstrapMetadata() {
      const result = await col(COLLECTIONS.config).where({ _id: _.in(['catalog', 'collector_status', 'upstream_breaker']) }).limit(3).get();
      const rows = result.data || [];
      return {
        catalogMeta: rows.find(row => row._id === 'catalog') || null,
        collectorStatus: rows.find(row => row._id === 'collector_status') || null,
        upstreamBreaker: rows.find(row => row._id === 'upstream_breaker') || null,
      };
    },
    async listStores() {
      return readAll(col(COLLECTIONS.catalogStores).orderBy('_id', 'asc'));
    },
    async listProducts() {
      return readAll(col(COLLECTIONS.catalogProducts).orderBy('_id', 'asc'));
    },
    async getProduct(partNumber) {
      return readOne(col(COLLECTIONS.catalogProducts).where({ _id: partNumber }));
    },
    async getProducts(partNumbers) {
      return readIds(COLLECTIONS.catalogProducts, partNumbers);
    },
    async getStores(storeNumbers) {
      if (!storeNumbers.length) return [];
      return readIds(COLLECTIONS.catalogStores, storeNumbers);
    },
    async replaceCatalog({ stores, products, meta, prune = false }) {
      const upsert = async (collection, docs) => {
        for (let i = 0; i < docs.length; i += CHUNK) {
          await Promise.all(docs.slice(i, i + CHUNK).map(doc => {
            const { _id, ...data } = doc;
            return col(collection).doc(_id).set({ data });
          }));
        }
        if (prune) {
          const keep = new Set(docs.map(doc => doc._id));
          const existing = await readAll(col(collection).field({ _id: true }).orderBy('_id', 'asc'));
          const stale = existing.filter(row => !keep.has(row._id));
          for (let i = 0; i < stale.length; i += CHUNK) {
            await Promise.all(stale.slice(i, i + CHUNK).map(row => col(collection).doc(row._id).remove()));
          }
        }
      };
      await upsert(COLLECTIONS.catalogStores, stores);
      await upsert(COLLECTIONS.catalogProducts, products);
      const { _id, ...metaData } = meta;
      await col(COLLECTIONS.config).doc('catalog').set({ data: metaData });
    },

    // ---- observations, latest, events ----------------------------------
    async getLatest(targetKeys) {
      if (!targetKeys.length) return [];
      return readIds(COLLECTIONS.latest, targetKeys);
    },
    async getObservationCoverage({ partNumber, storeNumbers = [], dayKey }) {
      // Freeze embedded versions first, then archives. Keyset the stable SKU
      // target set; a shrinking embedded-date result set must never use skip.
      const readKeyset = async (collection, base) => {
        const rows = []; let afterId = null;
        for (;;) {
          const where = afterId ? { ...base, _id: _.gt(afterId) } : base;
          const result = await col(collection).where(where).orderBy('_id', 'asc').limit(100).get();
          const page = result.data || []; rows.push(...page);
          if (page.length < 100) return rows;
          afterId = page.at(-1)._id;
        }
      };
      const latest = storeNumbers.length
        ? await readIds(COLLECTIONS.latest, storeNumbers.map(store => store + '|' + partNumber))
        : await readKeyset(COLLECTIONS.latest, { partNumber });
      const archived = storeNumbers.length
        ? await readIds(COLLECTIONS.observationDays, storeNumbers.map(store => observationDayId(store, partNumber, dayKey)))
        : await readKeyset(COLLECTIONS.observationDays, { partNumber, dayKey });
      return selectObservationCoverage(latest, archived, { partNumber, storeNumbers, dayKey });
    },
    async saveLatest(latest) {
      const { _id, ...data } = latest;
      await col(COLLECTIONS.latest).doc(_id).set({ data });
    },
    async saveEvents(events) {
      let inserted = 0;
      for (const event of events) {
        try {
          await col(COLLECTIONS.events).add({ data: event });
          inserted++;
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;
        }
      }
      return inserted;
    },
    async listEvents({ partNumber, storeNumbers, dayKey, limit }) {
      const where = { partNumber, dayKey };
      if (storeNumbers && storeNumbers.length) where.storeNumber = _.in(storeNumbers);
      return readAll(mainlandEvents(where).orderBy('detectedAt', 'desc').orderBy('_id', 'desc'), limit || 100);
    },
    async getEventHistory({ partNumber, storeNumbers, dayKey, cursor, limit = 100, snapshotAt, includeCounts = true }) {
      const base = { partNumber, dayKey, detectedAt: _.lte(snapshotAt) };
      if (storeNumbers.length) base.storeNumber = _.in(storeNumbers);
      const where = cursor ? _.and([base, _.or([{ detectedAt: _.lt(cursor.detectedAt) }, { detectedAt: cursor.detectedAt, _id: _.lt(cursor.id) }])]) : base;
      const read = readAll(mainlandEvents(where).orderBy('detectedAt', 'desc').orderBy('_id', 'desc'), limit + 1);
      // Later pages reuse the first page's frozen total and summary; skip the 6–7 count queries.
      if (!includeCounts) {
        const rows = await read;
        return { events: rows.slice(0, limit), hasMore: rows.length > limit, total: null, summary: null };
      }
      const hourStart = new Date(Date.parse(snapshotAt) - 3600000).toISOString();
      // Today's rolling hour may cross Beijing midnight. Count both date
      // partitions while preserving SKU/store filters and the snapshot cutoff.
      // Older-day queries must not expose today's restricted product activity.
      const hourDays = dayKey === beijingDayKey(snapshotAt) ? [...new Set([beijingDayKey(hourStart), dayKey])] : [];
      const [rows, total, ...counts] = await Promise.all([
        read,
        mainlandEvents(base).count(),
        ...['first_seen_available', 'restock_confirmed', 'recovered_available', 'became_unavailable'].map(type => mainlandEvents({ ...base, type }).count()),
        Promise.all(hourDays.map(hourDay => mainlandEvents(_.and([{ ...base, dayKey: hourDay, type: 'restock_confirmed' }, { detectedAt: _.gte(hourStart) }])).count()))
          .then(parts => ({ total: parts.reduce((sum, part) => sum + part.total, 0) })),
      ]);
      return { events: rows.slice(0, limit), hasMore: rows.length > limit, total: total.total, summary: Object.fromEntries(['available', 'restocks', 'recoveries', 'ended', 'lastHourRestocks'].map((key, i) => [key, counts[i].total])) };
    },
    async listEventsByTargets(targetKeys, { since, limit } = {}) {
      if (!targetKeys.length) return [];
      const where = { targetKey: _.in(targetKeys) };
      if (since) where.detectedAt = _.gte(since);
      return readAll(col(COLLECTIONS.events).where(where).orderBy('detectedAt', 'desc'), limit || 100);
    },

    // ---- queries (manual) ----------------------------------------------
    async getQuery(id) {
      return readOne(col(COLLECTIONS.queries).where({ _id: id }));
    },
    async saveQuery(query) {
      const { _id, ...data } = query;
      await col(COLLECTIONS.queries).doc(_id).set({ data });
    },
    async listQueries(userKey, limit, kind) {
      const filter = kind ? { userKey, kind } : { userKey };
      return readAll(col(COLLECTIONS.queries).where(filter).orderBy('createdAt', 'desc').orderBy('_id', 'desc'), limit || 20);
    },
    async listRecentHistoryViews(userKey, limit = 20) {
      return readAll(col(COLLECTIONS.queries).where({ userKey, kind: 'history', status: 'success' })
        .field({ partNumber: true, dayKey: true, storeNumbers: true, finishedAt: true, createdAt: true })
        .orderBy('finishedAt', 'desc').orderBy('_id', 'desc'), limit);
    },
    async listExpiredQueries(userKey, staleBefore, limit = 20) {
      return readAll(col(COLLECTIONS.queries).where({ userKey, status: 'pending', leaseUntil: _.lte(staleBefore) }).orderBy('leaseUntil', 'asc').orderBy('_id', 'asc'), limit);
    },
    async findCompletedHistoryQuery(userKey, { startAt, endAt }) {
      return readOne(col(COLLECTIONS.queries).where({ userKey, kind: 'history', status: 'success', finishedAt: _.gte(startAt).and(_.lt(endAt)) }).orderBy('finishedAt', 'desc').orderBy('_id', 'desc'));
    },

    // Deadline reminders are indexed independently from Apple follows.
    async listDeadlines(userKey, limit = 20) {
      return readAll(col(COLLECTIONS.deadlines).where({ userKey, status: 'active' }).orderBy('remindAt', 'asc').orderBy('_id', 'asc'), Math.min(20, limit));
    },
    async getDeadline(id) { return readOne(col(COLLECTIONS.deadlines).where({ _id: id })); },
    async listDueDeadlines(nowIso, limit = 5) {
      return readAll(col(COLLECTIONS.deadlines).where({ scheduleState: 'pending', nextAttemptAt: _.lte(nowIso) }).orderBy('nextAttemptAt', 'asc').orderBy('_id', 'asc'), Math.min(5, limit));
    },
    async listExpiredDeadlineClaims(nowIso, limit = 5) {
      return readAll(col(COLLECTIONS.deadlines).where({ scheduleState: 'sending', leaseUntil: _.lte(nowIso) }).orderBy('leaseUntil', 'asc').orderBy('_id', 'asc'), Math.min(5, limit));
    },

    // ---- follows --------------------------------------------------------
    async listFollows(userKey) {
      return readAll(col(COLLECTIONS.follows).where({ userKey, status: _.neq('removed') }).orderBy('createdAt', 'asc').orderBy('_id', 'asc'));
    },
    async getFollow(id) {
      return readOne(col(COLLECTIONS.follows).where({ _id: id }));
    },
    async saveFollow(follow) {
      const { _id, ...data } = follow;
      await col(COLLECTIONS.follows).doc(_id).set({ data });
    },
    async listActiveFollows() {
      return readAll(col(COLLECTIONS.follows).where({ status: 'active' }).orderBy('_id', 'asc'));
    },
    async listActivePickupFollows(storeNumber, partNumbers, market) {
      // Use the existing status_part index on the exceptional rediscovery path.
      const rows = await readAll(col(COLLECTIONS.follows).where({ status: 'active', partNumber: _.in(partNumbers) }));
      return rows.filter(follow => (follow.market || 'CN') === market && follow.storeNumbers.includes(storeNumber));
    },
    async getUsers(userKeys) {
      if (!userKeys.length) return [];
      return readIds(COLLECTIONS.users, userKeys);
    },

    // ---- orders & notifications ------------------------------------------
    async getOrder(id) {
      return readOne(col(COLLECTIONS.orders).where({ _id: id }));
    },
    async getOrderByOutTradeNo(outTradeNo) {
      return readOne(col(COLLECTIONS.orders).where({ outTradeNo }));
    },
    async listReconcileOrders(options = {}) {
      const { limit = 10, nowIso = new Date().toISOString() } = typeof options === 'number' ? { limit: options } : options;
      const cap = Number.isInteger(limit) ? Math.max(1, Math.min(25, limit)) : 10;
      const cutoff = new Date(Date.parse(nowIso) - 30 * 86400000).toISOString();
      const settledStatus = _.in(['fulfilled', 'partially_refunded']);
      const urgentWhere = _.and([
        { provider: 'wechat_virtual_payment', status: _.in(['created', 'paid', 'fulfilled', 'partially_refunded']) },
        _.or([
          { status: 'paid' },
          { status: 'created', createdAt: _.gte(cutoff) },
          { status: settledStatus, providerAcknowledgedAt: _.eq(null) },
          { status: settledStatus, providerAcknowledgedAt: _.exists(false) },
        ]),
      ]);
      // Prioritize unfulfilled / unacknowledged orders first so settled refund-watch
      // orders cannot starve urgent fulfillment or platform acknowledgements.
      const urgent = await readAll(col(COLLECTIONS.orders).where(urgentWhere).orderBy('lastReconciledAt', 'asc').orderBy('_id', 'asc'), cap);
      if (urgent.length >= cap) return urgent.slice(0, cap);
      const settledWhere = _.and([
        { provider: 'wechat_virtual_payment', status: settledStatus, fulfilledAt: _.gte(cutoff) },
      ]);
      const seen = new Set(urgent.map(row => row._id));
      const settled = await readAll(col(COLLECTIONS.orders).where(settledWhere).orderBy('lastReconciledAt', 'asc').orderBy('_id', 'asc'), cap);
      for (const row of settled) {
        if (urgent.length >= cap) break;
        if (!seen.has(row._id)) {
          seen.add(row._id);
          urgent.push(row);
        }
      }
      return urgent;
    },
    async saveOrder(order) {
      const { _id, ...data } = order;
      await col(COLLECTIONS.orders).doc(_id).set({ data });
    },
    async listOrders(userKey, limit) {
      return readAll(col(COLLECTIONS.orders).where({ userKey }).orderBy('createdAt', 'desc'), limit || 20);
    },
    /** Bounded keyset scan for explicit admin reports; never called by bootstrap. */
    async scanGrowthReport(collection, limit, { remainingMs = () => Infinity } = {}) {
      if (![COLLECTIONS.orders, COLLECTIONS.growthAccounts, COLLECTIONS.growthEvents].includes(collection)) throw new Error('invalid_growth_collection');
      const rows = [];
      let after = null;
      while (rows.length < limit) {
        if (remainingMs() < 3000) return { rows, complete: false };
        const query = after ? col(collection).where({ _id: _.gt(after) }) : col(collection);
        const size = Math.min(100, limit - rows.length);
        const { data = [] } = await query.orderBy('_id', 'asc').limit(size).get();
        rows.push(...data);
        if (data.length < size) return { rows, complete: true };
        after = data[data.length - 1]._id;
      }
      return { rows, complete: false };
    },
    /** Select the reporting interval before applying its read limit. */
    async listSince(collection, field, since, limit, through) {
      const range = through ? _.gte(since).and(_.lte(through)) : _.gte(since);
      return readAll(col(collection).where({ [field]: range }).orderBy(field, 'desc'), limit);
    },
    // Insertion and per-user view sequence are attached via atomicMethods.
    async getNotification(id) {
      return readOne(col(COLLECTIONS.notifications).where({ _id: id }));
    },
    async updateNotification(id, patch) {
      await col(COLLECTIONS.notifications).doc(id).update({ data: patch });
    },
    async listNotifications(userKey, limit) {
      return readAll(col(COLLECTIONS.notifications).where({ userKey }).orderBy('createdAt', 'desc').orderBy('_id', 'desc'), limit || 50);
    },
    async countSubscriptionRepairUsage({ userKey, templateId }) {
      // One union query counts each permission once across sending -> accepted.
      // Actual refunds change the user ledger, which the repair rechecks.
      const where = _.and([{ userKey }, _.or([
        { templateId, status: 'accepted' },
        { subscriptionTemplateId: templateId, subscriptionReserved: true, subscriptionCreditRestored: _.neq(true) },
        { templateId, status: 'uncertain', subscriptionCreditRestored: _.neq(true) },
      ])]);
      const result = await col(COLLECTIONS.notifications).where(where).count();
      return result.total;
    },
    async listVisibleNotifications({ userKey, view, snapshot, cursor, limit }) {
      const legacy = [_.or([{ viewSequence: _.exists(false) }, { viewSequence: _.eq(null) }]), { createdAt: _.lte(snapshot.at) }];
      if (view.legacyClearBefore) legacy.push({ createdAt: _.gt(view.legacyClearBefore) });
      const filters = [
        { userKey },
        _.or([{ userHiddenAt: _.exists(false) }, { userHiddenAt: _.eq(null) }]),
        _.or([{ viewSequence: _.gt(view.clearedThroughSequence || 0).and(_.lte(snapshot.sequence)) }, _.and(legacy)]),
      ];
      const older = position => _.or([{ createdAt: _.lt(position.createdAt) }, { createdAt: position.createdAt, _id: _.lt(position.id) }]);
      if (cursor) filters.push(older(cursor));
      const query = where => col(COLLECTIONS.notifications).where(_.and(where)).orderBy('createdAt', 'desc').orderBy('_id', 'desc');
      // Keep the SDK's 100-document ceiling. Smaller pages can include their
      // lookahead in the same keyset read, preserving the snapshot/clear fence.
      const result = await query(filters).limit(limit < 100 ? limit + 1 : limit).get();
      const rows = result.data || [];
      const items = rows.slice(0, limit);
      if (limit < 100) return { items, hasMore: rows.length > limit };
      if (items.length < limit) return { items, hasMore: false };
      const last = items[items.length - 1];
      // Keyset lookahead avoids skip() losing an item if a deletion occurs
      // between the main read and the one-row hasMore check.
      const extra = await query([...filters, older({ createdAt: last.createdAt, id: last._id })]).limit(1).get();
      return { items, hasMore: Boolean(extra.data && extra.data.length) };
    },
    /** Alert events not yet planned; `since` skips a backlog too old to alert about. */
    async listUnprocessedEvents({ limit = 100, since = null, cursor = null } = {}) {
      const where = [{ type: _.in([...ALERT_TYPES]) }, _.or([{ notificationPlannedAt: _.eq(null) }, { notificationPlannedAt: _.exists(false) }])];
      if (since) where.push({ detectedAt: _.gte(since) });
      if (cursor) where.push(_.or([{ detectedAt: _.gt(cursor.detectedAt) }, { detectedAt: cursor.detectedAt, _id: _.gt(cursor.id) }]));
      return readAll(col(COLLECTIONS.events).where(_.and(where)).orderBy('detectedAt', 'asc').orderBy('_id', 'asc'), limit);
    },
    async getEvent(id) {
      return readOne(col(COLLECTIONS.events).where({ _id: id }));
    },
    async markEventPlanned(eventId, nowIso) {
      await col(COLLECTIONS.events).doc(eventId).update({ data: { notificationPlannedAt: nowIso } });
    },
    async listPendingNotifications({ limit = 100 } = {}) {
      return readAll(col(COLLECTIONS.notifications).where({ status: 'pending' }).orderBy('createdAt', 'asc').orderBy('_id', 'asc'), limit);
    },
    async reconcileExpiredNotifications({ now, pendingBefore = null }) {
      const result = await col(COLLECTIONS.notifications).where({ status: 'sending', leaseUntil: _.lte(now) }).update({ data: { status: 'uncertain', reason: 'worker_expired_after_claim', finishedAt: now } });
      // Retire already-stale, unreserved outbox rows in one bounded database
      // operation. Otherwise a large backlog monopolises the 20-task delivery
      // batch while every new, still-useful reminder expires behind it.
      const expired = pendingBefore ? await col(COLLECTIONS.notifications)
        .where({ status: 'pending', detectedAt: _.lt(pendingBefore), subscriptionReserved: _.neq(true) })
        .update({ data: { status: 'skipped', reason: 'event_expired', finishedAt: now } }) : null;
      return { reconciled: result.stats ? result.stats.updated : 0, expired: expired && expired.stats ? expired.stats.updated : 0 };
    },

    // ---- collector lease & status ------------------------------------------
    async releaseLease({ id, ownerId }) {
      if (typeof id === 'string' && id.startsWith('pay_order_')) {
        await col(COLLECTIONS.config).where({ _id: id, ownerId }).remove();
        return;
      }
      await col(COLLECTIONS.config).where({ _id: id, ownerId }).update({ data: { expiresAt: '1970-01-01T00:00:00.000Z' } });
    },
    async getCollectorStatus() {
      return readOne(col(COLLECTIONS.config).where({ _id: 'collector_status' }));
    },

    // ---- retention (engine/retention.js) ----------------------------------
    async getRetentionStatus() {
      return readOne(col(COLLECTIONS.config).where({ _id: 'retention_status' }));
    },
    async saveRetentionStatus(status) {
      const { _id, ...data } = status;
      await col(COLLECTIONS.config).doc('retention_status').set({ data });
    },
    /** Delete only disposable UI telemetry; preserve cash and first-intent identity. */
    async purgeGrowthData({ eventCutoff, detailCutoff }) {
      const result = { eventCutoff, detailCutoff, removedEvents: 0, removedGuards: 0, compactedIntents: 0, errors: {} };
      const runCleanup = async (name, operation) => {
        try { const response = await operation(); result[name] = response && response.stats ? response.stats.removed || response.stats.updated || 0 : 0; }
        catch (error) {
          // Default-off deployments may not have created the new collections.
          if (!isMissingCollectionError(error)) result.errors[name] = scrubUserKeys(error && (error.errMsg || error.message) || error);
        }
      };
      await runCleanup('removedEvents', () => col(COLLECTIONS.growthEvents).where({ receivedAt: _.lt(eventCutoff) }).remove());
      await runCleanup('removedGuards', () => col(COLLECTIONS.growthAccounts).where({ firstIntent: _.eq(null), updatedAt: _.lt(eventCutoff) }).remove());
      await runCleanup('compactedIntents', () => col(COLLECTIONS.growthAccounts)
        .where({ 'firstIntent.at': _.lt(detailCutoff), 'firstIntent.compacted': _.neq(true) })
        .update({ data: { 'firstIntent.target': null, 'firstIntent.experiment': null, 'firstIntent.platform': null, 'firstIntent.compacted': true } }));
      return result;
    },
    /** Remove history data older than firstDay; each target is removed independently. */
    async purgeExpiredData({ firstDay, cutoffIso }) {
      // Budget documents are keyed by Beijing day. The 60 days before the window
      // cover any backlog by _id instead of scanning gxs_config with a pattern.
      const budgetIds = Array.from({ length: 60 }, (_, i) => `collector_budget_${beijingDayKey(addDays(startOfDay(firstDay), -(i + 1)))}`);
      const byIds = (collection, ids) => Array.from({ length: Math.ceil(ids.length / CHUNK) }, (unused, i) => col(collection).where({ _id: _.in(ids.slice(i * CHUNK, (i + 1) * CHUNK)) }));
      const targets = {
        events: [col(COLLECTIONS.events).where({ detectedAt: _.lt(cutoffIso) })],
        // A pending query may still owe its refund on the user's next bootstrap.
        queries: [col(COLLECTIONS.queries).where({ createdAt: _.lt(cutoffIso), status: _.neq('pending') })],
        notifications: [col(COLLECTIONS.notifications).where({ createdAt: _.lt(cutoffIso), status: _.nin(['pending', 'sending']) })],
        targetHealth: [col(COLLECTIONS.health).where({ recordedAt: _.lt(cutoffIso) })],
        subscriptionGrants: [col(COLLECTIONS.config).where({ kind: 'subscription_grant', createdAt: _.lt(cutoffIso) })],
        queryGuards: [col(COLLECTIONS.config).where({ kind: 'query_guard', updatedAt: _.lt(cutoffIso) })],
        queryTargets: [col(COLLECTIONS.config).where({ kind: 'query_target', updatedAt: _.lt(cutoffIso) })],
        marketBudgets: [col(COLLECTIONS.config).where({ kind: 'market_budget', updatedAt: _.lt(cutoffIso) })],
        orderLeases: [col(COLLECTIONS.config).where({ kind: 'order_lease', renewedAt: _.lt(cutoffIso) })],
        deadlineAuthorizations: [col(COLLECTIONS.config).where({ kind: 'deadline_authorization', createdAt: _.lt(cutoffIso) })],
        redemptionAttempts: [col(COLLECTIONS.config).where({ kind: 'member_redemption_attempts', updatedAt: _.lt(cutoffIso) })],
        removedDeadlines: [col(COLLECTIONS.deadlines).where({ status: 'removed', removedAt: _.lt(cutoffIso) })],
        budgets: byIds(COLLECTIONS.config, budgetIds),
      };
      const removed = {}, errors = {};
      for (const [name, queries] of Object.entries(targets)) {
        try {
          removed[name] = 0;
          for (const query of queries) {
            const result = await query.remove();
            removed[name] += result && result.stats ? result.stats.removed || 0 : 0;
          }
        } catch (error) {
          if (name === 'removedDeadlines' && isMissingCollectionError(error)) continue;
          errors[name] = scrubUserKeys(error && (error.errMsg || error.message) || error);
        }
      }
      return { removed, errors };
    },

    // ---- stats ----------------------------------------------------------
    async count(collection, where) {
      const result = await col(collection).where(where || {}).count();
      return result.total;
    },
    ...atomicMethods(run, { readUpstreamBreaker: () => readOne(col(COLLECTIONS.config).where({ _id: 'upstream_breaker' })) }),
  };
}

module.exports = { createCloudbaseRepo, isTransactionConflict };

const { readSession, writeSession, removeSession } = require('./session');
const { decodeMarketCatalog } = require('./market-catalog');

const KEY = 'gxs_regional_directory_compact_v1';
const VERSION = /^[a-f0-9]{64}$/;
const DISK_WAIT_MS = 24;

async function readDirectory() {
  // An unavailable or busy storage bridge must not hold up a first-time visit.
  let timer;
  try {
    return await Promise.race([
      readSession(KEY),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), DISK_WAIT_MS); }),
    ]);
  } finally { clearTimeout(timer); }
}

function restoreDirectory(reply, cached) {
  if (reply.format !== 'compact-v1' || reply.version !== cached.version ||
      !Array.isArray(reply.markets) || !Array.isArray(cached.markets) ||
      !reply.markets.length || reply.markets.length !== cached.markets.length) return null;
  const markets = reply.markets.map(site => {
    const saved = cached.markets.find(row => row && row.code === site.code);
    if (!saved || !Array.isArray(saved.stores) || !saved.stores.length ||
        !saved.stores.every(store => store && typeof store.storeNumber === 'string') ||
        !Array.isArray(saved.productRows) || !saved.productRows.length) return null;
    return { ...site, stores: saved.stores, productRows: saved.productRows };
  });
  if (markets.some(site => !site)) return null;
  // Decode here so malformed disk rows trigger the same full recovery as a version mismatch.
  return { ...decodeMarketCatalog({ format: reply.format, values: cached.values, markets }), version: reply.version };
}

async function getRegionalCatalog(call, payload, { forceFull = false } = {}) {
  const cached = !forceFull && !payload.ifVersion ? await readDirectory() : null;
  const useDisk = cached && typeof cached.version === 'string' && VERSION.test(cached.version);
  const request = useDisk ? { ...payload, ifVersion: cached.version } : payload;
  let reply = await call('market.catalog', request);
  if (useDisk && reply?.unchanged) {
    try {
      const restored = restoreDirectory(reply, cached);
      if (restored) return restored;
    } catch (_) { /* Incomplete local rows must be fetched again. */ }
    removeSession(KEY);
    reply = await call('market.catalog', payload);
  }
  if (!reply?.unchanged && reply?.format === 'compact-v1' && typeof reply.version === 'string' &&
      VERSION.test(reply.version) && Array.isArray(reply.values) && Array.isArray(reply.markets)) {
    // Persist only the public string table, product rows and stores. Station status,
    // permissions, observations, and anything belonging to an account never enter this cache.
    writeSession(KEY, { version: reply.version, values: reply.values,
      markets: reply.markets.map(({ code, productRows, stores }) => ({ code, productRows, stores })) });
  } else if (request.ifVersion && !reply?.unchanged) {
    // Servers without version support can still answer old and new clients in full.
    removeSession(KEY);
  }
  return reply;
}

module.exports = { getRegionalCatalog };

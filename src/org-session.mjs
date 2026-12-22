// Daemon-wide Salesforce org state: cached orgs and connections, auth-change
// invalidation, org safety types, metadata describes, TraceFlags and API usage.
// Docs: docs/auth-cache.md, docs/request-limits.md, docs/debug-logs.md.
import { statSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createImpactCache } from "./impact/cache.mjs";
import { paths } from "./paths.mjs";
import { writeOrgTypes } from "./policy.mjs";
import { withBackoff, LIMIT_ERRORS } from "./limit.mjs";
import { asArray } from "./format.mjs";
import { ensureTrace, isSessionError, serial } from "./sf-util.mjs";

/** @typedef {import("./types.js").SfConnection} SfConnection */
/** @typedef {import("./types.js").SfOrg} SfOrg */
/** @typedef {import("./types.js").TraceUser} User */
/** @typedef {import("./types.js").Trace} Trace */
/** @typedef {import("./types.js").MetadataTypeInfo} MetadataTypeInfo */
/** @typedef {import("./types.js").WithConnOptions} WithConnOptions */

const KNOWN_TYPES = new Set(["scratch", "sandbox", "production"]);
export const DESCRIBE_TTL = 10 * 60 * 1000;

/** @param {string} home */
export function authStamp(home) {
  const stamp = (/** @type {string} */ path) => { try { const s = statSync(path); return [s.mtimeMs, s.size]; } catch { return null; } };
  /** @type {string[]} */
  let names;
  try { names = readdirSync(join(home, ".sfdx")).filter(name => name.endsWith(".json")).sort(); }
  catch { names = []; }
  // Auth file contents change on token refresh; only the filename set matters here.
  return JSON.stringify([names, ...[ [".sfdx", "alias.json"], [".sf", "alias.json"],
    [".sf", "config.json"], [".sfdx", "sfdx-config.json"] ].map(parts => stamp(join(home, ...parts)))]);
}

export function rwlock() {
  let readers = 0, writing = false;
  /** @type {{ write: boolean, start: () => Promise<void> }[]} */
  const waiting = [];
  function drain() {
    if (writing || readers || !waiting.length) return;
    if (waiting[0].write) { writing = true; waiting.shift().start(); return; }
    while (waiting.length && !waiting[0].write) { readers++; waiting.shift().start(); }
  }
  /**
   * @template T
   * @param {boolean} write
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function run(write, fn) {
    return new Promise((resolve, reject) => {
      waiting.push({ write, start: async () => {
        try { resolve(await fn()); } catch (error) { reject(error); }
        finally { if (write) writing = false; else readers--; drain(); }
      } });
      // Admit concurrent readers only until a writer is queued.
      if (!write && !writing && !waiting.some(item => item.write)) {
        while (waiting.length) { readers++; waiting.shift().start(); }
      } else drain();
    });
  }
  return {
    /** @type {<T>(fn: () => Promise<T>) => Promise<T>} */
    read: fn => run(false, fn),
    /** @type {<T>(fn: () => Promise<T>) => Promise<T>} */
    write: fn => run(true, fn)
  };
}

/**
 * @typedef {object} OrgSessionOptions
 * @property {any} core The loaded `@salesforce/core` module.
 * @property {string} home
 * @property {NodeJS.ProcessEnv} env
 * @property {() => number} [now] Clock used for describe and impact cache expiry.
 * @property {(username?: string) => void} [onAuthChanged]
 */
/**
 * @param {OrgSessionOptions} options
 * @returns {import("./types.js").OrgSession}
 */
export function createOrgSession({ core, home, env, onAuthChanged = () => {}, now = Date.now }) {
  /** @type {Map<string | undefined, Promise<SfOrg>>} */
  const orgs = new Map();
  /** @type {Map<string, { used: number, limit: number }>} */
  const apiUsage = new Map();
  /** @type {Map<string, Promise<string>>} */
  const safetyTypes = new Map();
  /** @type {Record<string, string>} */
  const cachedTypes = Object.create(null);
  /** @type {Record<string, string>} */
  const cachedUsernames = Object.create(null);
  const runtimeDir = () => paths(env).dir;
  /** @type {string | undefined} */
  let lastWritten;
  function persistOrgTypes() {
    const entries = Object.keys(cachedUsernames).length ? { ...cachedTypes, $usernames: cachedUsernames } : { ...cachedTypes };
    const text = JSON.stringify(entries);
    if (text === lastWritten) return;
    try {
      writeOrgTypes(runtimeDir(), entries);
      lastWritten = text;
    } catch (e) { console.error(`sfd: could not write org types: ${e.message}`); }
  }
  // Seed from the file an earlier daemon wrote, so a restart does not discard
  // known types. Alias identities are re-checked against the current alias
  // file before first use (pruneAliases).
  try {
    const saved = JSON.parse(readFileSync(join(runtimeDir(), "org-types.json"), "utf8"));
    for (const [key, value] of Object.entries(saved ?? {})) if (key !== "$usernames" && KNOWN_TYPES.has(value)) cachedTypes[key] = value;
    for (const [alias, username] of Object.entries(saved?.$usernames ?? {})) {
      if (typeof username === "string") cachedUsernames[alias] = username;
      else delete cachedTypes[alias];
    }
  } catch { /* No earlier cache, or an unreadable one. */ }
  let aliasesChecked = false;
  function clearSafetyTypes() {
    safetyTypes.clear();
    for (const key of Object.keys(cachedTypes)) delete cachedTypes[key];
    for (const key of Object.keys(cachedUsernames)) delete cachedUsernames[key];
    persistOrgTypes();
  }
  // An org's type is fixed per username, so an auth change keeps the known
  // types and drops only alias entries whose alias now names another username
  // (or cannot be resolved). Unknown and pending lookups are retried.
  async function pruneAliases() {
    aliasesChecked = true;
    for (const [username] of safetyTypes) if (!KNOWN_TYPES.has(cachedTypes[username])) safetyTypes.delete(username);
    /** @type {(alias: string) => string | null | undefined} */
    let resolve = () => undefined;
    try {
      const state = await core.StateAggregator.getInstance();
      resolve = alias => state.aliases.getUsername(alias);
    } catch { /* Drop every alias entry below. */ }
    for (const [alias, username] of Object.entries(cachedUsernames)) {
      let current;
      try { current = resolve(alias); } catch { current = undefined; }
      if (current !== username) { delete cachedUsernames[alias]; delete cachedTypes[alias]; }
    }
    persistOrgTypes();
  }
  /** @type {Map<string | undefined, Map<string, {at: number, promise: Promise<MetadataTypeInfo[]>}>>} */
  const typeCache = new Map();
  /** @type {Map<string | undefined, Map<string, {at: number, promise: Promise<any>}>>} Raw Salesforce describes. */
  const sobjectCache = new Map();
  /** @type {Map<string | undefined, Map<string, {at: number, promise: Promise<import("./types.js").GlobalDescribe>}>>} */
  const globalCache = new Map();
  const impactCache = createImpactCache(now);
  /** @type {Map<string | undefined, Trace & { userId: string }>} */
  const traces = new Map();
  const traceQueue = serial();
  /** @type {(conn: SfConnection, alias: string | undefined, user: User, noTrace: boolean | undefined) => Promise<(Trace & { username: string }) | undefined> | undefined} */
  const traceFor = (conn, alias, user, noTrace) => noTrace ? undefined : traceQueue(async () => {
    const cached = traces.get(alias);
    if (cached?.userId === user.id && Date.parse(cached.expires) > Date.now() + 300000) return undefined;
    const trace = await ensureTrace(conn, user.id);
    traces.set(alias, { ...trace, userId: user.id });
    return trace.action === "existing" ? undefined : { ...trace, username: user.username };
  });
  let stamp = authStamp(home);

  const lock = rwlock();
  /** @type {Map<string | undefined, string>} */
  const usernames = new Map();

  /** @param {string | undefined} alias @param {string} [username] */
  function orgKeys(alias, username) {
    const keys = new Set([alias, username]);
    if (username) for (const [key, value] of usernames) if (value === username) keys.add(key);
    return keys;
  }

  /** @type {import("./types.js").OrgSession["clearDescribes"]} */
  function clearDescribes(alias, username) {
    for (const key of orgKeys(alias, username)) { sobjectCache.delete(key); globalCache.delete(key); }
  }

  /** @type {import("./types.js").OrgSession["clearImpact"]} */
  function clearImpact(alias, username) {
    const keys = username ? orgKeys(alias, username) : [alias];
    for (const key of keys) impactCache.entries.delete(key);
  }
  /**
   * @param {"all" | { alias?: string, username?: string }} scope
   * @param {string} [observedStamp]
   */
  async function invalidate(scope, observedStamp) {
    return lock.write(async () => {
      if (observedStamp !== undefined && observedStamp === stamp) return;
      if (scope === "all") {
        onAuthChanged();
        orgs.clear(); usernames.clear(); traces.clear(); typeCache.clear(); apiUsage.clear();
        sobjectCache.clear(); globalCache.clear(); impactCache.entries.clear();
        // An explicit reload starts over; an observed auth change keeps known types.
        if (observedStamp === undefined) clearSafetyTypes();
        await core.StateAggregator.clearInstanceAsync();
        if (observedStamp !== undefined) await pruneAliases();
        if (observedStamp !== undefined) stamp = observedStamp;
      } else {
        const { alias, username } = scope;
        onAuthChanged(username);
        clearDescribes(alias, username);
        for (const key of orgKeys(alias, username)) {
          orgs.delete(key); usernames.delete(key); traces.delete(key); typeCache.delete(key); impactCache.entries.delete(key);
        }
      }
    });
  }
  async function refreshIfAuthChanged() {
    const now = authStamp(home);
    if (now !== stamp) await invalidate("all", now);
    else if (!aliasesChecked) await lock.write(async () => { if (!aliasesChecked) await pruneAliases(); });
  }

  /**
   * @param {string | undefined} alias
   * @returns {Promise<SfOrg>}
   */
  async function getOrg(alias) {
    await refreshIfAuthChanged();
    return lock.read(async () => {
      if (!orgs.has(alias)) {
        const pending = core.Org.create({ aliasOrUsername: alias });
        orgs.set(alias, pending);
        pending.catch(() => { if (orgs.get(alias) === pending) orgs.delete(alias); });
      }
      const org = await /** @type {Promise<SfOrg>} */ (orgs.get(alias));
      usernames.set(alias, org.getUsername());
      return org;
    });
  }

  // Only retry an operation after it starts when its caller declares it safe.
  /**
   * @template T
   * @param {string | undefined} alias
   * @param {(conn: SfConnection, org: SfOrg) => T | Promise<T>} fn
   * @param {WithConnOptions} [options]
   * @returns {Promise<T>}
   */
  async function withConn(alias, fn, { retry = false, backoff = retry, write = "write", deployId } = {}) {
    /** @type {(conn: SfConnection, org: SfOrg) => Promise<T>} */
    const invoke = async (conn, org) => {
      try {
        return await (backoff ? withBackoff(() => fn(conn, org)) : fn(conn, org));
      } catch (error) {
        const code = error.errorCode ?? error.name;
        const usage = conn.limitInfo?.apiUsage;
        if (LIMIT_ERRORS.has(code)) {
          if (!error.message.includes(code)) error.message = `${code}: ${error.message}`;
          if (usage) error.message += ` (API usage ${usage.used}/${usage.limit})`;
        }
        throw error;
      } finally {
        if (conn.limitInfo?.apiUsage) apiUsage.set(alias ?? org.getUsername(), { ...conn.limitInfo.apiUsage });
      }
    };
    let started = false;
    /** @type {SfOrg | undefined} */
    let org;
    try {
      org = await getOrg(alias);
      const conn = org.getConnection();
      started = true;
      return await invoke(conn, org);
    } catch (e) {
      if (!isSessionError(e)) throw e;
      await invalidate({ alias, username: org?.getUsername() });
      if (started && !retry) {
        const guidance = write === "retrieve"
          ? "Local files may or may not have changed. Check the local project; re-running retrieve is safe."
          : `The change may or may not have been applied. Check the org${deployId?.() ? ` (deploy ID: ${deployId()})` : " (e.g. deploy status or records)"}, then run the command again.`;
        throw Object.assign(new Error(`Salesforce session expired during ${write}. ${guidance} The cached connection was invalidated and will be refreshed on the next command.`),
          { name: "SessionExpired", errorCode: e.errorCode ?? e.name });
      }
      org = await getOrg(alias);
      return await invoke(org.getConnection(), org);
    }
  }

  /** @type {import("./types.js").OrgSession["orgType"]} */
  async function orgType(alias, resolvedOrg) {
    const org = resolvedOrg ?? await getOrg(alias);
    const username = org.getUsername();
    let pending = safetyTypes.get(username);
    if (!pending) {
      pending = (async () => {
        try {
          const auth = await core.AuthInfo.create({ username });
          const fields = auth.getFields();
          if (fields.expirationDate || fields.devHubUsername) return "scratch";
          const result = await withConn(alias, (conn, current) => {
            if (current.getUsername() !== username) return undefined;
            return conn.query("SELECT IsSandbox, OrganizationType, TrialExpirationDate FROM Organization");
          }, { retry: true });
          const row = result?.records?.[0];
          return row?.IsSandbox === true ? "sandbox" : row?.IsSandbox === false ? "production" : "unknown";
        } catch { return "unknown"; }
      })();
      safetyTypes.set(username, pending);
    }
    const type = await pending;
    if (safetyTypes.get(username) !== pending) return type;
    if (type === "unknown") {
      safetyTypes.delete(username);
    } else {
      cachedTypes[username] = type;
    }
    // Keep alias identities available for username policy overrides, even
    // when the current request could not classify the org.
    if (alias && alias !== username && usernames.get(alias) === username) {
      cachedUsernames[alias] = username;
      if (Object.hasOwn(cachedTypes, username)) cachedTypes[alias] = cachedTypes[username];
      else delete cachedTypes[alias];
    }
    persistOrgTypes();
    return type;
  }

  /**
   * Drop expired entries for one alias so stale describes and metadata types
   * do not sit in memory until the exact same key is requested again.
   * @template T
   * @param {Map<string, {at: number, promise: Promise<T>}>} entries
   * @param {number} at
   */
  function sweepExpired(entries, at) {
    for (const [name, entry] of entries) if (at - entry.at >= DESCRIBE_TTL) entries.delete(name);
  }

  /**
   * @param {string | undefined} alias
   * @param {SfConnection} conn
   */
  async function metadataTypes(alias, conn) {
    const apiVersion = conn.getApiVersion();
    let versions = typeCache.get(alias);
    if (!versions) typeCache.set(alias, versions = new Map());
    const at = now();
    sweepExpired(versions, at);
    const existing = versions.get(apiVersion);
    const cached = Boolean(existing);
    if (!existing) {
      /** @type {Promise<MetadataTypeInfo[]>} */
      const pending = conn.metadata.describe(apiVersion).then((/** @type {any} */ result) => asArray(result.metadataObjects)
        .map((/** @type {any} */ t) => ({ name: t.xmlName, inFolder: Boolean(t.inFolder), children: asArray(t.childXmlNames) }))
        .sort((/** @type {any} */ a, /** @type {any} */ b) => a.name.localeCompare(b.name)));
      const entry = { at, promise: pending };
      versions.set(apiVersion, entry);
      pending.catch(() => { if (versions.get(apiVersion) === entry) versions.delete(apiVersion); });
    }
    return { types: /** @type {MetadataTypeInfo[]} */ (await versions.get(apiVersion).promise), apiVersion, cached };
  }

  /**
   * @template T
   * @param {Map<string | undefined, Map<string, {at: number, promise: Promise<T>}>>} cache
   * @param {string | undefined} alias
   * @param {string} key
   * @param {() => Promise<T>} load
   */
  function describeOnce(cache, alias, key, load) {
    let entries = cache.get(alias);
    if (!entries) cache.set(alias, entries = new Map());
    const at = now();
    sweepExpired(entries, at);
    const cached = entries.get(key);
    if (cached) return cached.promise;
    const entry = { at, promise: load() };
    entries.set(key, entry);
    entry.promise.catch(() => { if (entries.get(key) === entry) entries.delete(key); });
    return entry.promise;
  }

  /** @type {import("./types.js").OrgSession["describeSObject"]} */
  function describeSObject(alias, conn, sobject, { tooling = false } = {}) {
    const api = tooling ? conn.tooling : conn;
    if (typeof sobject !== "string") return api.describe(sobject);
    const key = `${conn.getApiVersion()}|${Number(tooling)}|${sobject.toLowerCase()}`;
    return describeOnce(sobjectCache, alias, key, () => api.describe(sobject));
  }

  /** @type {import("./types.js").OrgSession["describeGlobal"]} */
  function describeGlobal(alias, conn) {
    return describeOnce(globalCache, alias, conn.getApiVersion(), async () => {
      const result = await conn.describeGlobal();
      const sobjects = result.sobjects.map(({ name, label, keyPrefix, queryable }) => ({ name, label, keyPrefix, queryable }));
      /** @type {import("./types.js").GlobalDescribe["byPrefix"]} */
      const byPrefix = new Map();
      for (const entry of sobjects) {
        if (!entry.keyPrefix) continue;
        const candidates = byPrefix.get(entry.keyPrefix);
        if (candidates) candidates.push(entry);
        else byPrefix.set(entry.keyPrefix, [entry]);
      }
      return { sobjects, byPrefix };
    });
  }

  /** @param {Map<string | undefined, Map<string, unknown>>} cache */
  const countEntries = cache => {
    let total = 0;
    for (const entries of cache.values()) total += entries.size;
    return total;
  };

  return {
    getOrg, withConn, orgType, metadataTypes, describeSObject, describeGlobal, clearDescribes, cachedImpact: impactCache.read,
    clearImpact, traceFor, invalidate, refreshIfAuthChanged, runtimeDir,
    cachedOrgs: () => [...orgs.keys()],
    forgetOrg: key => { orgs.delete(key); },
    cachedType: username => cachedTypes[username],
    apiUsage: () => Object.fromEntries(apiUsage),
    sizes: () => ({
      orgs: orgs.size,
      traces: traces.size,
      typeCache: countEntries(typeCache),
      safetyTypes: safetyTypes.size,
      sobjectCache: countEntries(sobjectCache),
      globalCache: countEntries(globalCache),
      impactCache: countEntries(impactCache.entries)
    })
  };
}

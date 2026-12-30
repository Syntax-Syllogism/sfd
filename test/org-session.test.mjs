import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fixture, logFixture, metadataFixture } from "./fixtures/sf-modules.mjs";
import { DESCRIBE_TTL, createOrgSession } from "../src/org-session.mjs";

test("session expiry retries once; other errors do not retry", async () => {
  for (const code of ["INVALID_SESSION_ID", "INVALID_AUTH_HEADER", "OTHER"]) {
    const { handlers, conn, calls } = fixture();
    let attempts = 0;
    conn.query = async () => {
      if (++attempts === 1) throw Object.assign(new Error(code), { errorCode: code });
      return { done: true, records: [] };
    };
    if (code === "OTHER") await assert.rejects(handlers.query({}), /OTHER/);
    else await handlers.query({});
    assert.equal(attempts, code === "OTHER" ? 1 : 2);
    assert.equal(calls.orgs, attempts);
  }
  const { handlers, conn, calls } = fixture();
  conn.query = async () => { throw Object.assign(new Error("expired"), { name: "INVALID_SESSION_ID" }); };
  await assert.rejects(handlers.query({}), /expired/);
  assert.equal(calls.orgs, 2);
});

test("session expiry does not repeat writes and invalidates the connection", async () => {
  const expired = () => Object.assign(new Error("expired"), { errorCode: "INVALID_SESSION_ID" });
  for (const operation of ["apex", "rest", "deploy", "retrieve"]) {
    const { handlers, conn, calls, state } = fixture();
    let attempts = 0;
    const fail = () => { attempts++; throw expired(); };
    state.execute = fail;
    conn.request = fail;
    state.deployPoll = fail;
    if (operation === "retrieve") state.tracks = false;
    if (operation === "retrieve") {
      // Fail after the retrieve is submitted, during polling.
      state.retrievePoll = fail;
    }
    const args = operation === "rest" ? { method: "POST", url: "/limits" } : operation === "retrieve" ? { metadata: ["ApexClass:Foo"] } : {};
    await assert.rejects(handlers[operation](args), error => {
      assert.equal(error.name, "SessionExpired");
      assert.equal(error.errorCode, "INVALID_SESSION_ID");
      assert.match(error.message, /may or may not/);
      if (operation === "deploy") assert.match(error.message, /deploy-123/);
      return true;
    });
    assert.equal(attempts, 1);
    if (operation === "deploy") assert.equal(calls.deploys.length, 1);
    if (operation === "retrieve") assert.equal(calls.retrieves.length, 1);
    const before = calls.orgs;
    state.execute = undefined;
    await handlers.apex({});
    assert.equal(calls.orgs, before + 1);
  }
});

test("read describe and REST methods retry once, including default method classification", async () => {
  for (const [operation, args] of [["describe", { raw: true }], ["rest", { method: "GET", url: "/limits" }], ["rest", { method: "HEAD", url: "/limits" }], ["rest", { url: "/limits" }]]) {
    const { handlers, conn } = fixture();
    let attempts = 0;
    const read = async () => {
      if (++attempts === 1) throw Object.assign(new Error("expired"), { name: "INVALID_AUTH_HEADER" });
      return operation === "describe" ? { fields: [] } : {};
    };
    conn.describe = read;
    conn.request = read;
    await handlers[operation](args);
    assert.equal(attempts, 2);
  }
});

test("REST rejects other origins and disables redirects on accepted URLs", async () => {
  const { handlers, conn } = fixture();
  const requests = [];
  conn.request = async ({ url }, options) => requests.push({ url, options });
  for (const url of ["https://other.example/limits", "//other.example/limits", "http://org.example/limits",
    "limits", "blob:https://org.example/id", "https://name@org.example/limits"]) {
    await assert.rejects(handlers.rest({ url }), { name: "UsageError" });
  }
  assert.deepEqual(requests, []);
  const accepted = ["/services/data/v67.0/limits", `${conn.instanceUrl}/services/data/v67.0/limits`];
  for (const url of accepted) await handlers.rest({ url });
  assert.deepEqual(requests, accepted.map(url => ({ url, options: { followRedirect: false } })));
});

test("sObject describes expire, sweep stale keys, and --fresh clears entries for the same login", async () => {
  let now = 0;
  const { handlers, conn } = fixture({ now: () => now });
  let reads = 0;
  conn.describe = async () => ({ reads: ++reads });
  const describe = options => handlers.describe({ org: "dev", sobject: "Account", raw: true, ...options });
  assert.equal((await describe()).reads, 1);
  assert.equal((await describe({ org: "also-dev" })).reads, 2);
  assert.equal(handlers.sizes().sobjectCache, 2);
  now += DESCRIBE_TTL - 1;
  assert.equal((await describe()).reads, 1);
  now++;
  assert.equal((await describe({ sobject: "Contact" })).reads, 3);
  // dev's expired Account entry was swept, leaving also-dev's Account and dev's Contact.
  assert.equal(handlers.sizes().sobjectCache, 2);
  assert.equal((await describe()).reads, 4);
  assert.equal(handlers.sizes().sobjectCache, 3);
  assert.equal((await describe({ org: "also-dev", fresh: true })).reads, 5);
  assert.equal(handlers.sizes().sobjectCache, 1);
  assert.equal((await describe()).reads, 6);
});

test("unknown org types are retried and are never persisted", async () => {
  const { handlers, conn, state, home } = fixture();
  state.authFields = {};
  conn.query = async () => { throw new Error("organization query unavailable"); };
  assert.equal((await handlers.org({ org: "dev" })).type, "unknown");
  const file = join(home, "runtime", "org-types.json");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { $usernames: { dev: "fixture" } });
  conn.query = async () => ({ records: [{ IsSandbox: true }] });
  assert.equal((await handlers.org({ org: "dev" })).type, "sandbox");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).dev, "sandbox");
});

test("org creation session failure retries before a write starts", async () => {
  const { handlers, state, calls } = fixture();
  state.createOrg = () => { if (calls.orgs === 1) throw Object.assign(new Error("expired"), { errorCode: "INVALID_SESSION_ID" }); };
  let attempts = 0;
  state.execute = () => { attempts++; return { success: true }; };
  await handlers.apex({});
  assert.equal(calls.orgs, 2);
  assert.equal(attempts, 1);
});

test("auth stamp tracks logins, aliases and configuration, not token refreshes", async () => {
  const { handlers, home, calls } = fixture();
  const dir = join(home, ".sfdx");
  mkdirSync(dir);
  const user = join(dir, "user.json");
  writeFileSync(user, "{}");
  await handlers.query({ org: "one" });
  writeFileSync(user, "refreshed token");
  await handlers.query({ org: "one" });
  assert.equal(calls.orgs, 1);
  const added = join(dir, "new@x.json");
  writeFileSync(added, "{}");
  await handlers.query({ org: "one" });
  rmSync(added);
  await handlers.query({ org: "one" });
  writeFileSync(join(dir, "alias.json"), "{}");
  await handlers.query({ org: "one" });
  mkdirSync(join(home, ".sf"));
  writeFileSync(join(home, ".sf", "config.json"), "{}");
  await handlers.query({ org: "one" });
  writeFileSync(join(home, ".sf", "alias.json"), "{}");
  await handlers.query({ org: "one" });
  assert.equal(calls.clears, 6);
  assert.equal(calls.orgs, 6);
});

test("reload waits for org creation and blocks later readers", async () => {
  const { handlers, state, calls } = fixture();
  let release;
  state.createOrg = () => new Promise(resolve => { release = resolve; });
  const first = handlers.query({ org: "a" });
  await new Promise(resolve => setImmediate(resolve));
  const reload = handlers.reload();
  const second = handlers.query({ org: "b" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.orgs, 1);
  assert.equal(calls.clears, 0);
  state.createOrg = undefined;
  release();
  await Promise.all([first, reload, second]);
  assert.equal(calls.clears, 1);
  assert.equal(calls.orgs, 2);
  await handlers.query({ org: "a" });
  assert.equal(calls.orgs, 3);
  assert.throws(() => handlers.clearProjects(), /outside projectQueue/);
});

test("session errors preserve other connections and safety types", async () => {
  const { handlers, state, conn, calls } = fixture();
  state.username = alias => alias;
  conn.getApiVersion = () => "67.0";
  await handlers.org({ org: "a" });
  await handlers.org({ org: "b" });
  let attempts = 0;
  conn.query = async () => {
    if (attempts++ === 0) throw Object.assign(new Error("expired"), { errorCode: "INVALID_SESSION_ID" });
    return { done: true, records: [] };
  };
  await handlers.query({ org: "a" });
  const count = calls.orgs;
  await handlers.org({ org: "b" });
  assert.equal(calls.orgs, count);
  assert.equal(handlers.sizes().safetyTypes, 2);
});

test("cache sizes remain bounded under repeated invalidation", async () => {
  let now = 0;
  let apiVersion = "67.0";
  const { handlers, state, conn, home } = fixture({ now: () => now });
  state.username = alias => alias;
  conn.getApiVersion = () => apiVersion;
  conn.describe = async () => ({ fields: [] });
  conn.describeGlobal = async () => ({ sobjects: [{ name: "Account", label: "Account", keyPrefix: "001", queryable: true }] });
  conn.metadata = {
    describe: async () => ({ metadataObjects: [{ xmlName: "ApexClass", inFolder: false }] }),
    read: async () => []
  };
  let fail = false, baseline;
  const runQuery = async soql => {
    if (fail) { fail = false; throw Object.assign(new Error("expired"), { errorCode: "INVALID_SESSION_ID" }); }
    const entity = typeof soql === "string" && soql.match(/FROM EntityDefinition WHERE QualifiedApiName = '([^']+)'/);
    if (entity && entity[1] !== "Missing") return { done: true, records: [{ QualifiedApiName: entity[1], DurableId: entity[1] }] };
    return { done: true, records: [] };
  };
  conn.tooling = { describe: conn.describe, query: runQuery };
  mkdirSync(join(home, ".sfdx"));
  conn.query = runQuery;
  for (let i = 0; i < 1500; i++) {
    if (i && i % 500 === 0) await handlers.reload();
    if (i && i % 1000 === 0) writeFileSync(join(home, ".sfdx", `login${i}.json`), "{}");
    fail = i % 50 === 0;
    const org = `org${i % 20}`;
    await handlers.query({ org });
    if (i % 10 === 0) {
      now += DESCRIBE_TTL + 1;
      apiVersion = `67.${i}`;
      await handlers.describe({ org, sobject: `Obj${i}`, raw: true });
      await handlers.listMetadataTypes({ org });
      await handlers.impact({ org, target: `Obj${i}` });
      await assert.rejects(handlers.impact({ org, target: "Missing" }), { name: "UsageError" });
    }
    if (i === 999 && global.gc) { global.gc(); baseline = process.memoryUsage().heapUsed; }
  }
  const sizes = handlers.sizes();
  for (const key of ["orgs", "traces", "typeCache", "safetyTypes", "sobjectCache", "globalCache", "impactCache"]) {
    assert.ok(key in sizes, key);
    assert.ok(sizes[key] <= 20, `${key}=${sizes[key]}`);
  }
  for (const key of ["typeCache", "sobjectCache", "globalCache", "impactCache"]) {
    assert.ok(sizes[key] > 0, `${key} was never populated`);
  }
  if (global.gc) { global.gc(); assert.ok(process.memoryUsage().heapUsed - baseline < 20 * 1024 * 1024); }
});

test("trace cache serializes concurrent setup and clears after reload and auth changes", async () => {
  const { handlers, events, home } = logFixture();
  const results = await Promise.all([handlers.logs({ org: "dev" }), handlers.logs({ org: "dev" })]);
  assert.equal(results.filter(r => r.trace).length, 1);
  assert.equal(events.filter(e => typeof e === "string" && e.includes("FROM TraceFlag")).length, 1);
  await handlers.reload();
  await handlers.logs({ org: "dev" });
  mkdirSync(join(home, ".sfdx"));
  writeFileSync(join(home, ".sfdx", "new.json"), "{}");
  await handlers.logs({ org: "dev" });
  assert.equal(events.filter(e => typeof e === "string" && e.includes("FROM TraceFlag")).length, 3);
});

test("trace cache rechecks near expiry, retries after a failed write, and resets on session expiry", async () => {
  const { handlers, conn, logState, events } = logFixture();
  logState.failWrite = true;
  await assert.rejects(handlers.logs({ org: "dev" }), /Cannot create debug level/);
  logState.failWrite = false;
  await handlers.logs({ org: "dev" });
  let reads = 0;
  const query = conn.query;
  conn.query = async (...args) => {
    if (++reads === 1) throw Object.assign(new Error("expired"), { errorCode: "INVALID_SESSION_ID" });
    return query(...args);
  };
  await handlers.logs({ org: "dev" });
  const count = () => events.filter(e => typeof e === "string" && e.includes("FROM TraceFlag")).length;
  assert.equal(count(), 3);
  const now = Date.now;
  try {
    Date.now = () => now() + 26 * 60000;
    await handlers.logs({ org: "dev" });
    assert.equal(count(), 4);
  } finally { Date.now = now; }
});

test("trace cache does not skip a test --logs run that needs longer than the cached expiry", async () => {
  const { handlers, events } = logFixture();
  const count = () => events.filter(e => typeof e === "string" && e.includes("FROM TraceFlag")).length;
  await handlers.logs({ org: "dev" });
  const result = await handlers.test({ org: "dev", logs: true, classNames: ["A"] });
  assert.equal(count(), 2);
  assert.ok(result.trace);
  // A 30-minute wait fits inside the 65 minutes just cached, as does a plain logs call.
  await handlers.test({ org: "dev", logs: true, classNames: ["A"], waitMinutes: 30 });
  await handlers.logs({ org: "dev" });
  assert.equal(count(), 2);
});

test("metadata descriptions expire, sweep stale versions, and reset on reload and auth changes", async () => {
  let now = 0;
  const { handlers, calls, conn, home } = metadataFixture({ now: () => now });
  const first = await handlers.listMetadataTypes({ org: "dev" });
  assert.equal(first.cached, false);
  assert.equal(first.apiVersion, "67.0");
  assert.deepEqual(first.types.find(t => t.name === "Parent").children, ["Child"]);
  assert.deepEqual(first.types.map(t => t.name), first.types.map(t => t.name).sort());
  assert.equal((await handlers.listMetadataTypes({ org: "dev" })).cached, true);
  assert.equal(calls.describes.length, 1);
  await handlers.listMetadataTypes({ org: "other" });
  conn.getApiVersion = () => "68.0";
  await handlers.listMetadataTypes({ org: "dev" });
  assert.deepEqual(calls.describes, ["67.0", "67.0", "68.0"]);
  assert.equal(handlers.sizes().typeCache, 3);
  now += DESCRIBE_TTL - 1;
  assert.equal((await handlers.listMetadataTypes({ org: "dev" })).cached, true);
  now++;
  conn.getApiVersion = () => "69.0";
  assert.equal((await handlers.listMetadataTypes({ org: "dev" })).cached, false);
  // Both 67.0 and 68.0 for dev expired and were swept; only other's 67.0 and dev's 69.0 remain.
  assert.equal(handlers.sizes().typeCache, 2);
  await handlers.reload();
  assert.equal((await handlers.listMetadataTypes({ org: "dev" })).cached, false);
  mkdirSync(join(home, ".sfdx"));
  writeFileSync(join(home, ".sfdx", "new.json"), "{}");
  assert.equal((await handlers.listMetadataTypes({ org: "dev" })).cached, false);
  assert.equal(calls.describes.length, 6);
});

test("sizes reports inner counts for describe, global and impact caches and sweeps expired entries", async () => {
  let now = 0;
  const { home } = fixture();
  const session = createOrgSession({ core: {}, home, env: { SFD_RUNTIME_DIR: join(home, "runtime") }, now: () => now });
  const connFor = version => ({
    getApiVersion: () => version,
    describe: async name => ({ name }),
    describeGlobal: async () => ({ sobjects: [{ name: "Account", label: "Account", keyPrefix: "001", queryable: true }] })
  });
  await session.describeSObject("dev", connFor("67.0"), "Account");
  await session.describeSObject("dev", connFor("67.0"), "Case");
  await session.describeGlobal("dev", connFor("67.0"));
  await session.cachedImpact("dev", "k1", async () => ({ ok: 1 }));
  await session.cachedImpact("dev", "k2", async () => ({ ok: 2 }));
  assert.deepEqual(session.sizes(), { orgs: 0, traces: 0, typeCache: 0, safetyTypes: 0, sobjectCache: 2, globalCache: 1, impactCache: 2 });
  now += DESCRIBE_TTL;
  await session.describeGlobal("dev", connFor("68.0"));
  await session.cachedImpact("dev", "k3", async () => ({ ok: 3 }));
  await session.describeSObject("dev", connFor("67.0"), "Lead");
  assert.deepEqual(session.sizes(), { orgs: 0, traces: 0, typeCache: 0, safetyTypes: 0, sobjectCache: 1, globalCache: 1, impactCache: 1 });
  session.clearImpact("dev");
  session.clearDescribes("dev");
  assert.deepEqual(session.sizes(), { orgs: 0, traces: 0, typeCache: 0, safetyTypes: 0, sobjectCache: 0, globalCache: 0, impactCache: 0 });
});

test("failed metadata describes retry; simultaneous requests share a pending describe", async () => {
  const { handlers, conn, calls } = metadataFixture();
  const describe = conn.metadata.describe;
  conn.metadata.describe = async () => { throw new Error("unavailable"); };
  await assert.rejects(handlers.listMetadataTypes({}), /unavailable/);
  conn.metadata.describe = describe;
  await Promise.all([handlers.listMetadataTypes({}), handlers.listMetadataTypes({})]);
  assert.equal(calls.describes.length, 1);
});

test("org type cache is written only on change and reload clears it once", async () => {
  const { handlers, home } = fixture();
  const file = join(home, "runtime", "org-types.json");
  await handlers.deploy({ org: "alias" });
  assert.deepEqual(JSON.parse(readFileSync(file)), { fixture: "scratch", alias: "scratch", $usernames: { alias: "fixture" } });
  const inode = statSync(file).ino;
  await handlers.deploy({ org: "alias" });
  assert.equal(statSync(file).ino, inode);
  await handlers.reload();
  assert.deepEqual(JSON.parse(readFileSync(file)), {});
  const cleared = statSync(file).ino;
  await handlers.reload();
  assert.equal(statSync(file).ino, cleared);
});

test("failed org type writes do not fail requests and are retried", async () => {
  const { handlers, home } = fixture();
  const file = join(home, "runtime", "org-types.json");
  mkdirSync(file, { recursive: true });
  await handlers.deploy({ org: "alias" });
  rmSync(file, { recursive: true });
  await handlers.deploy({ org: "alias" });
  assert.equal(JSON.parse(readFileSync(file)).alias, "scratch");
});

test("limit retries apply to reads and usage is reported and cleared", async t => {
  const { handlers, conn, state } = fixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  conn.limitInfo = { apiUsage: { used: 42, limit: 100 } };
  let attempts = 0;
  const failure = () => Object.assign(new Error("quota"), { errorCode: "REQUEST_LIMIT_EXCEEDED" });
  conn.query = async () => { if (++attempts === 1) throw failure(); return { done: true, records: [] }; };
  const pending = handlers.query({ org: "dev" });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1300);
  await pending;
  assert.equal(attempts, 2);
  assert.deepEqual((await handlers.status()).apiUsage, { dev: { used: 42, limit: 100 } });
  attempts = 0;
  state.execute = () => { attempts++; throw failure(); };
  await assert.rejects(handlers.apex({ org: "dev" }), /REQUEST_LIMIT_EXCEEDED.*42\/100/);
  assert.equal(attempts, 1);
  await handlers.reload();
  assert.deepEqual((await handlers.status()).apiUsage, {});
});

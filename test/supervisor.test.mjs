import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSupervisor } from "../src/plugin/supervisor.mjs";
import { discoverPlugins } from "../src/plugin/discover.mjs";

function fixture(t, config = {}, { bare = false } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), "sfd-supervisor-"));
  const root = resolve(dir, bare ? "bare" : "echo");
  if (bare) {
    mkdirSync(root);
    writeFileSync(resolve(root, "package.json"), JSON.stringify({ name: "sfd-plugin-bare", version: "1.0.0", type: "module", sfd: { apiVersion: 0, operations: "./ops.mjs" } }));
    writeFileSync(resolve(root, "ops.mjs"), "export default {};\n");
  } else {
    cpSync(resolve("test/fixtures/plugins/echo"), root, { recursive: true });
  }
  const env = { ...process.env, SFD_PLUGIN_PATHS_ONLY: "1", SFD_PLUGIN_PATHS: root,
    SFD_RUNTIME_DIR: join(dir, "runtime"), SF_DATA_DIR: join(dir, "sf-data") };
  const discover = () => discoverPlugins({ env });
  const supervisor = createSupervisor({ discover, env, ...config });
  t.after(() => { supervisor.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  return { supervisor, dir, root, env, discover, plugin: () => discover()[0] };
}

function workerScript(t, source) {
  const dir = mkdtempSync(resolve(tmpdir(), "sfd-supervisor-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = resolve(dir, "worker.mjs");
  writeFileSync(file, source);
  return file;
}

test("supervisor call returns the shut down failure without reaching a worker", async t => {
  const { supervisor, plugin } = fixture(t);
  supervisor.shutdown();
  assert.deepEqual(
    await supervisor.call(plugin(), { operation: "echo.say", options: {}, mode: "run" }, { descriptor: { effects: ["read"] } }),
    { ok: false, code: "worker-crashed", message: "Supervisor is shut down", actions: [], retryable: "no" }
  );
});

test("supervisor call rejects a plugin whose manifest has discovery problems", async t => {
  const { supervisor, root, plugin } = fixture(t);
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  pkg.sfd = { apiVersion: 0, operations: "./missing.mjs", cli: "./cli.json" };
  writeFileSync(resolve(root, "package.json"), JSON.stringify(pkg));
  const seen = plugin();
  assert.deepEqual(seen.problems, ["operations file is missing"]);
  assert.deepEqual(
    await supervisor.call(seen, { operation: "echo.say", options: {}, mode: "run" }, { descriptor: { effects: ["read"] } }),
    { ok: false, code: "invalid-plugin", message: "operations file is missing", actions: [], retryable: "no" }
  );
  assert.deepEqual((await supervisor.status()).map(entry => entry.worker), ["stopped"]);
});

test("supervisor call reports problems the worker found while describing", async t => {
  const { supervisor, root, plugin } = fixture(t);
  writeFileSync(resolve(root, "ops.mjs"), "export default {apiVersion: 9, operations: []};");
  const seen = plugin();
  assert.deepEqual(seen.problems, []);
  assert.deepEqual(
    await supervisor.call(seen, { operation: "echo.say", options: {}, mode: "run" }, { descriptor: { effects: ["read"] } }),
    { ok: false, code: "invalid-plugin", message: "module.apiVersion is unsupported; module.operations must be a non-empty array", actions: [], retryable: "no" }
  );
});

test("supervisor call returns the describe failure when the worker never starts", async t => {
  const workerPath = workerScript(t, 'process.on("message", msg => { if (msg.t === "shutdown") process.exit(0); });\n');
  const { supervisor, plugin } = fixture(t, { workerPath, startTimeoutMs: 100 });
  assert.deepEqual(
    await supervisor.call(plugin(), { operation: "echo.say", options: {}, mode: "run" }, { descriptor: { effects: ["read"] } }),
    { ok: false, code: "worker-start-timeout", message: "Plugin worker did not start in time", actions: [], retryable: "no" }
  );
});

test("supervisor call arms the worker idle timer after the call finishes", async t => {
  const { supervisor, dir, plugin } = fixture(t, { idleMs: 20 });
  const result = await supervisor.call(
    plugin(),
    { operation: "echo.say", options: { text: "hi" }, cwd: dir, mode: "run" },
    { descriptor: { effects: ["read"] } }
  );
  assert.equal(result.ok, true);
  assert.equal(result.data.text, "hi");
  for (let i = 0; i < 100 && (await supervisor.status())[0].worker !== "stopped"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await supervisor.status())[0].worker, "stopped");
});

test("supervisor list reports a stopped plugin when its worker cannot describe itself", async t => {
  const workerPath = workerScript(t, 'process.on("message", msg => { if (msg.t === "shutdown") process.exit(0); });\n');
  const { supervisor, plugin } = fixture(t, { workerPath, startTimeoutMs: 100 }, { bare: true });
  const seen = plugin();
  assert.deepEqual(await supervisor.list(), [
    { ...seen, operations: [], problems: [], worker: "stopped", pid: undefined, rss: undefined }
  ]);
});

test("supervisor list reports a running worker with its pid and live memory while a call is in flight", async t => {
  const { supervisor, dir, plugin } = fixture(t);
  const seen = plugin();
  const pending = supervisor.call(
    seen,
    { operation: "echo.slow", options: { ms: 500 }, cwd: dir, mode: "run" },
    { descriptor: { effects: ["read"] } }
  );
  const list = await supervisor.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].worker, "running");
  assert.equal(typeof list[0].pid, "number");
  assert.ok(list[0].rss > 0);
  assert.equal(list[0].operations.some(operation => operation.id === "echo.say"), true);
  assert.deepEqual(await pending, { ok: true, data: "done", warnings: [] });
});

test("supervisor list takes the worker memory figure from its stats reply", async t => {
  const workerPath = workerScript(t, `
    process.on("message", msg => {
      if (msg.t === "describe") process.send({ t: "described", id: msg.id, problems: [], apiVersion: 0, operations: [{ id: "bare.op" }], rss: 111 });
      if (msg.t === "stats") process.send({ t: "stats", id: msg.id });
      if (msg.t === "shutdown") process.exit(0);
    });
  `);
  const { supervisor, plugin } = fixture(t, { workerPath }, { bare: true });
  const described = await supervisor.describe(plugin());
  assert.equal(described.rss, 111);
  const list = await supervisor.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].worker, "idle");
  assert.equal(typeof list[0].pid, "number");
  assert.equal(list[0].rss, undefined);
  assert.deepEqual(list[0].operations, [{ id: "bare.op" }]);
  assert.deepEqual(list[0].problems, []);
});

test("supervisor describe returns discovery problems without starting a worker", async t => {
  const { supervisor, root, plugin } = fixture(t);
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  pkg.sfd = { apiVersion: 0, operations: "./missing.mjs", cli: "./cli.json" };
  writeFileSync(resolve(root, "package.json"), JSON.stringify(pkg));
  const seen = plugin();
  assert.deepEqual(await supervisor.describe(seen), { operations: [], problems: ["operations file is missing"] });
  assert.deepEqual(await supervisor.list(), [
    { ...seen, operations: [], problems: ["operations file is missing"], worker: "stopped", pid: undefined, rss: undefined }
  ]);
  assert.deepEqual((await supervisor.status()).map(entry => entry.worker), ["stopped"]);
});

test("supervisor describe and list report a shut down supervisor", async t => {
  const { supervisor, plugin } = fixture(t, {}, { bare: true });
  supervisor.shutdown();
  const seen = plugin();
  assert.deepEqual(await supervisor.describe(seen), { operations: [], problems: ["Supervisor is shut down"] });
  assert.deepEqual(await supervisor.list(), [
    { ...seen, operations: [], problems: ["Supervisor is shut down"], worker: "stopped", pid: undefined, rss: undefined }
  ]);
});

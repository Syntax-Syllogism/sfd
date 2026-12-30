import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../src/server.mjs";
import { paths } from "../src/paths.mjs";
import { PROTOCOL } from "../src/version.mjs";

const bin = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
const CREATED_AT = "2026-01-01T00:00:00.000Z";

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", status => resolve({ status, stdout, stderr }));
  });
}

async function startRuntime(t, handlers) {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-wait-"));
  const env = { ...process.env, SFD_RUNTIME_DIR: dir };
  const p = paths(env);
  const srv = await startServer({ socket: p.socket, pipeFile: p.pipeFile, version: PROTOCOL, handlers });
  t.after(async () => {
    await new Promise(resolve => { srv.server.close(() => resolve()); });
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, env };
}

test("job wait validates arguments and reports a missing daemon", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-wait-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, SFD_RUNTIME_DIR: dir };

  for (const args of [["job", "wait"], ["job", "wait", "a", "b"]]) {
    const res = await runCli(args, env);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.equal(res.stderr, "job wait needs exactly one job id.\n");
  }
  for (const timeout of ["0", "abc"]) {
    const res = await runCli(["job", "wait", "job-x", "--timeout", timeout], env);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.equal(res.stderr, "--timeout must be a positive number of minutes.\n");
  }

  const plain = await runCli(["job", "wait", "job-missing"], env);
  assert.equal(plain.status, 1);
  assert.equal(plain.stdout, "");
  assert.equal(plain.stderr, "Job not found (daemon not running): job-missing\n");

  const json = await runCli(["job", "wait", "job-missing", "--json"], env);
  assert.equal(json.status, 1);
  assert.equal(json.stderr, "");
  assert.equal(json.stdout, `${JSON.stringify({ status: 1, name: "JobNotFound", message: "Job not found (daemon not running): job-missing" }, null, 2)}\n`);
});

test("job wait prints results for each job kind and honors timeout options", async t => {
  const deployResult = {
    id: "0Af000000000001", status: "Succeeded", success: true, checkOnly: false,
    numberComponentsDeployed: 1, numberComponentsTotal: 1, numberTestsTotal: 0,
    componentFailures: [], testFailures: []
  };
  const deployFailedResult = {
    id: "0Af000000000001", status: "Failed", success: false, checkOnly: false,
    numberComponentsDeployed: 0, numberComponentsTotal: 1, numberTestsTotal: 0,
    componentFailures: [], testFailures: [], errorMessage: "nope"
  };
  const testsPassed = {
    testsRan: 1, passing: 1, failing: 0, outcome: "Passed", testExecutionTimeInMs: 12,
    setupFailures: [], failures: []
  };
  const testsFailed = {
    testsRan: 1, passing: 0, failing: 1, outcome: "Failed", testExecutionTimeInMs: 12,
    setupFailures: [], failures: []
  };
  const jobs = {
    "job-other": { id: "job-other", op: "query", org: "dev", status: "succeeded", createdAt: CREATED_AT,
      result: { totalSize: 1, done: true, records: [{ Id: "001" }] } },
    "job-deploy-ok": { id: "job-deploy-ok", op: "deploy", org: "dev", status: "succeeded", createdAt: CREATED_AT, result: deployResult },
    "job-deploy-fail": { id: "job-deploy-fail", op: "deploy", org: "dev", status: "succeeded", createdAt: CREATED_AT, result: deployFailedResult },
    "job-test-ok": { id: "job-test-ok", op: "test", org: "dev", status: "succeeded", createdAt: CREATED_AT, result: testsPassed },
    "job-test-fail": { id: "job-test-fail", op: "test", org: "dev", status: "succeeded", createdAt: CREATED_AT, result: testsFailed },
    "job-plugin-ok": { id: "job-plugin-ok", op: "plugin", org: "dev", status: "succeeded", createdAt: CREATED_AT,
      result: { ok: true, data: { text: "hi" }, warnings: [] } },
    "job-plugin-fail": { id: "job-plugin-fail", op: "plugin", org: "dev", status: "succeeded", createdAt: CREATED_AT,
      result: { ok: false, code: "usage", message: "bad usage", actions: ["fix it"] } },
    "job-canceled": { id: "job-canceled", op: "deploy", org: "dev", status: "canceled", createdAt: CREATED_AT },
    "job-timeout": { id: "job-timeout", op: "deploy", org: "dev", status: "running", createdAt: CREATED_AT,
      timedOut: true, latestEvent: { phase: "InProgress", done: 1, total: 2, message: "still" } }
  };
  /** @type {any[]} */
  const requests = [];
  const { env } = await startRuntime(t, {
    jobWait: async req => {
      requests.push(req);
      if (req.id === "job-error") throw Object.assign(new Error("boom"), { name: "JobNotFound" });
      const found = jobs[req.id];
      if (!found) throw Object.assign(new Error(`Job not found: ${req.id}`), { name: "JobNotFound" });
      return found;
    }
  });

  const other = await runCli(["job", "wait", "job-other"], env);
  assert.equal(other.status, 0);
  assert.equal(other.stderr, "");
  assert.equal(other.stdout, `${JSON.stringify(jobs["job-other"].result, null, 2)}\n`);

  const deployOk = await runCli(["job", "wait", "job-deploy-ok"], env);
  assert.equal(deployOk.status, 0);
  assert.equal(deployOk.stderr, "");
  assert.equal(deployOk.stdout, "Deployed 1/1 components to dev (0Af000000000001)\n");

  const deployFail = await runCli(["job", "wait", "job-deploy-fail"], env);
  assert.equal(deployFail.status, 1);
  assert.equal(deployFail.stderr, "");
  assert.equal(deployFail.stdout, "FAILED (Failed) dev (0Af000000000001)\n  nope\n");

  const testOk = await runCli(["job", "wait", "job-test-ok"], env);
  assert.equal(testOk.status, 0);
  assert.equal(testOk.stderr, "");
  assert.equal(testOk.stdout, "Tests Passed on dev: 1 ran, 1 passed, 0 failed in 12 ms\n");

  const testFail = await runCli(["job", "wait", "job-test-fail"], env);
  assert.equal(testFail.status, 1);
  assert.equal(testFail.stderr, "");
  assert.equal(testFail.stdout, "Tests Failed on dev: 1 ran, 0 passed, 1 failed in 12 ms\n");

  const pluginOk = await runCli(["job", "wait", "job-plugin-ok"], env);
  assert.equal(pluginOk.status, 0);
  assert.equal(pluginOk.stderr, "");
  assert.equal(pluginOk.stdout, "{\"text\":\"hi\"}\n");

  const pluginFail = await runCli(["job", "wait", "job-plugin-fail"], env);
  assert.equal(pluginFail.status, 2);
  assert.equal(pluginFail.stdout, "");
  assert.equal(pluginFail.stderr, "usage: bad usage\n  → fix it\n");

  const canceled = await runCli(["job", "wait", "job-canceled"], env);
  assert.equal(canceled.status, 1);
  assert.equal(canceled.stderr, "");
  assert.equal(canceled.stdout, "job-canceled  canceled  deploy  dev  2026-01-01T00:00:00.000Z\n");

  const timedOut = await runCli(["job", "wait", "job-timeout", "--timeout", "5"], env);
  assert.equal(timedOut.status, 1);
  assert.equal(timedOut.stderr, "");
  assert.equal(timedOut.stdout, "Job job-timeout still running (timed out after 5m): InProgress 1/2 still\n");
  assert.equal(requests.at(-1).timeoutMinutes, 5);

  const timedOutJson = await runCli(["job", "wait", "job-timeout", "--json"], env);
  assert.equal(timedOutJson.status, 1);
  assert.equal(timedOutJson.stderr, "");
  assert.deepEqual(JSON.parse(timedOutJson.stdout), { status: 0, result: jobs["job-timeout"] });
  assert.equal(Object.hasOwn(requests.at(-1), "timeoutMinutes"), false);

  const error = await runCli(["job", "wait", "job-error"], env);
  assert.equal(error.status, 1);
  assert.equal(error.stdout, "");
  assert.equal(error.stderr, "sfd: boom\n");
});

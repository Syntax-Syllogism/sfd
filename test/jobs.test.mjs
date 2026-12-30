import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJobStore, DEFAULT_JOB_TTL_MS } from "../src/jobs.mjs";
import { fixture, deferred } from "./fixtures/sf-modules.mjs";

test("job store tracks lifecycle, progress events, snapshot and 24h expiry", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-jobs-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Seed a stale snapshot from a previous daemon; startup must remove it.
  writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs: [{ id: "stale" }] }));

  let nowMs = Date.parse("2026-12-21T12:00:00.000Z");
  const gate = deferred();
  const store = createJobStore({ runtimeDir: dir, now: () => nowMs, ttlMs: DEFAULT_JOB_TTL_MS });
  assert.equal(existsSync(join(dir, "jobs.json")), false);

  const started = store.start({
    op: "deploy",
    org: "dev",
    run: async ctx => {
      ctx.emit({ event: "progress", phase: "InProgress", done: 1, total: 2 });
      await gate.promise;
      ctx.emit({ event: "progress", phase: "Succeeded", done: 2, total: 2 });
      return { success: true, numberComponentsDeployed: 2 };
    }
  });
  assert.match(started.jobId, /^job-[0-9a-f]{12}$/);
  assert.equal(store.activeCount(), 1);
  await new Promise(resolve => setImmediate(resolve));

  const running = store.get(started.jobId);
  assert.equal(running.status, "running");
  assert.equal(running.latestEvent.phase, "InProgress");
  assert.equal(running.eventCount, 1);

  const snap = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
  assert.equal(snap.jobs[0].id, started.jobId);
  assert.equal(snap.jobs[0].latestEvent.done, 1);
  assert.equal("result" in snap.jobs[0], false);

  // Timeout waiting does not cancel the running job.
  const timedOut = await store.wait(started.jobId, { timeoutMs: 15 });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.status, "running");

  const streamed = [];
  const waiting = store.wait(started.jobId, { emit: event => streamed.push(event) });
  gate.resolve();
  const finished = await waiting;
  assert.equal(finished.status, "succeeded");
  assert.deepEqual(finished.result, { success: true, numberComponentsDeployed: 2 });
  assert.equal(finished.eventCount, 2);
  assert.equal(finished.latestEvent.phase, "Succeeded");
  assert.equal(streamed.length, 1);
  assert.equal(store.activeCount(), 0);

  // Still present just before 24 h; pruned at 24 h.
  nowMs += DEFAULT_JOB_TTL_MS - 1;
  assert.ok(store.get(started.jobId));
  nowMs += 1;
  assert.equal(store.get(started.jobId), undefined);
  assert.deepEqual(store.list(), []);

  // shutdown clears snapshot.
  store.shutdown();
  assert.equal(existsSync(join(dir, "jobs.json")), false);
});

test("job store cancel aborts signal, runs cancel hook and marks job canceled", async () => {
  const store = createJobStore();
  const ready = deferred();
  let aborted = false;
  let hookCalled = 0;

  const { jobId } = store.start({
    op: "deploy",
    org: "dev",
    run: async ctx => {
      ctx.onCancel(() => { hookCalled++; });
      ready.resolve();
      await new Promise((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => {
          aborted = true;
          reject(Object.assign(new Error("aborted"), { name: "Aborted" }));
        }, { once: true });
      });
    }
  });
  await ready.promise;

  const canceled = await store.cancel(jobId);
  assert.equal(canceled.canceled, true);
  assert.equal(canceled.alreadyDone, false);
  assert.equal(aborted, true);
  assert.equal(hookCalled, 1);

  const done = await store.wait(jobId);
  assert.equal(done.status, "canceled");

  const again = await store.cancel(jobId);
  assert.equal(again.canceled, false);
  assert.equal(again.alreadyDone, true);
});

test("deploy --async matches synchronous deploy result and enforces policy synchronously", async () => {
  const { handlers, home, state } = fixture();
  const syncResult = await handlers.deploy({ org: "dev", projectDir: home, metadata: ["ApexClass:Foo"] });
  const started = await handlers.deploy({ org: "dev", projectDir: home, metadata: ["ApexClass:Foo"], async: true });
  assert.match(started.jobId, /^job-/);
  const waited = await handlers.jobWait({ id: started.jobId });
  assert.equal(waited.status, "succeeded");
  assert.deepEqual(waited.result, syncResult);

  // Production org policy gate must throw exitCode 4 before creating a job.
  state.username = alias => alias === "prod" ? "prod-user" : "dev-user";
  state.authFields = {};
  const listBefore = (await handlers.jobList({})).jobs.length;
  await assert.rejects(
    () => handlers.deploy({ org: "prod", projectDir: home, metadata: ["ApexClass:Foo"], async: true }),
    err => err.exitCode === 4
  );
  assert.equal((await handlers.jobList({})).jobs.length, listBefore);
});

test("canceling an async deploy calls metadata cancel API while client disconnect does not", async () => {
  const { handlers, home, state } = fixture();
  let cancelCalls = 0;
  let onUpdateFn;
  const startedPoll = deferred();
  const poll = deferred();
  const origLoad = state;
  assert.ok(origLoad);

  const f = fixture();
  const customHandlers = await import("../src/handlers.mjs").then(({ createHandlers }) => {
    const projectFile = join(f.home, "sfdx-project.json");
    return createHandlers(undefined, {
      home: f.home,
      env: { SFD_RUNTIME_DIR: join(f.home, "runtime"), SFD_POLICY: join(f.home, "policy.json") },
      load: name => {
        if (name === "@salesforce/core") return {
          Org: { create: async () => ({ getUsername: () => "u", getOrgId: () => "o", getConnection: () => f.conn, tracksSource: async () => false }) },
          AuthInfo: { create: async () => ({ getFields: () => ({ devHubUsername: "hub" }) }) },
          StateAggregator: { clearInstanceAsync: async () => {} },
          SfProject: { clearInstances: () => {}, resolve: async () => ({ getUniquePackageDirectories: () => [{ fullPath: f.home }], getSfProjectJson: () => ({ get: () => "66.0" }) }) }
        };
        if (name === "@salesforce/kit") return { Duration: { seconds: n => n * 1000, minutes: n => n * 60000 } };
        if (name === "@salesforce/source-deploy-retrieve") return { ComponentSetBuilder: { build: async () => ({
          size: 1,
          deploy: async () => ({
            id: "0Af000000000001",
            onUpdate: cb => { onUpdateFn = cb; },
            cancel: async () => { cancelCalls++; },
            pollStatus: () => {
              onUpdateFn?.({ status: "InProgress", numberComponentsDeployed: 1, numberComponentsTotal: 3 });
              startedPoll.resolve();
              return poll.promise;
            }
          })
        }) } };
        throw new Error(`unexpected ${name}`);
      }
    });
    void projectFile;
  });

  // Client disconnect on sync deploy must NOT call deploy.cancel().
  const controller = new AbortController();
  const syncPromise = customHandlers.deploy({ org: "dev", projectDir: f.home, metadata: ["ApexClass:Foo"] }, { signal: controller.signal });
  await startedPoll.promise;
  controller.abort();
  await assert.rejects(syncPromise, { name: "Aborted" });
  assert.equal(cancelCalls, 0);

  // Explicit job cancel on async deploy MUST call deploy.cancel().
  const startedPoll2 = deferred();
  const poll2 = deferred();
  const customHandlers2 = await import("../src/handlers.mjs").then(({ createHandlers }) => createHandlers(undefined, {
    home: f.home,
    env: { SFD_RUNTIME_DIR: join(f.home, "runtime"), SFD_POLICY: join(f.home, "policy.json") },
    load: name => {
      if (name === "@salesforce/core") return {
        Org: { create: async () => ({ getUsername: () => "u", getOrgId: () => "o", getConnection: () => f.conn, tracksSource: async () => false }) },
        AuthInfo: { create: async () => ({ getFields: () => ({ devHubUsername: "hub" }) }) },
        StateAggregator: { clearInstanceAsync: async () => {} },
        SfProject: { clearInstances: () => {}, resolve: async () => ({ getUniquePackageDirectories: () => [{ fullPath: f.home }], getSfProjectJson: () => ({ get: () => "66.0" }) }) }
      };
      if (name === "@salesforce/kit") return { Duration: { seconds: n => n * 1000, minutes: n => n * 60000 } };
      if (name === "@salesforce/source-deploy-retrieve") return { ComponentSetBuilder: { build: async () => ({
        size: 1,
        deploy: async () => ({
          id: "0Af000000000002",
          onUpdate: cb => { onUpdateFn = cb; },
          cancel: async () => { cancelCalls++; },
          pollStatus: () => {
            onUpdateFn?.({ status: "InProgress", numberComponentsDeployed: 2, numberComponentsTotal: 5 });
            startedPoll2.resolve();
            return poll2.promise;
          }
        })
      }) } };
      throw new Error(`unexpected ${name}`);
    }
  }));

  const { jobId } = await customHandlers2.deploy({ org: "dev", projectDir: f.home, metadata: ["ApexClass:Foo"], async: true });
  await startedPoll2.promise;
  const status = await customHandlers2.jobStatus({ id: jobId });
  assert.equal(status.latestEvent.phase, "InProgress");
  assert.equal(status.latestEvent.done, 2);
  assert.equal(status.latestEvent.total, 5);

  await customHandlers2.jobCancel({ id: jobId });
  assert.equal(cancelCalls, 1);
  const done = await customHandlers2.jobWait({ id: jobId });
  assert.equal(done.status, "canceled");
  poll.resolve({ response: { success: true } });
  poll2.resolve({ response: { success: true } });
  void handlers; void home;
});

test("CLI deploy --async, job status, job wait, job list and job cancel work end to end", async t => {
  const bin = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
  const runtime = mkdtempSync(join(tmpdir(), "sfd-cli-jobs-"));
  const sfRoot = mkdtempSync(join(tmpdir(), "sfd-sfroot-jobs-"));
  const projectDir = mkdtempSync(join(tmpdir(), "sfd-proj-jobs-"));
  writeFileSync(join(sfRoot, "package.json"), JSON.stringify({ name: "@salesforce/cli", version: "9.9.9" }));
  writeFileSync(join(projectDir, "sfdx-project.json"), JSON.stringify({ packageDirectories: [{ path: "force-app", default: true }] }));
  const env = {
    ...process.env,
    SFD_RUNTIME_DIR: runtime,
    SFD_SF_ROOT: sfRoot,
    SFD_HANDLERS_MODULE: fileURLToPath(new URL("./fixtures/stub-handlers.mjs", import.meta.url)),
    SFD_PLUGIN_PATHS_ONLY: "1",
    SFD_PLUGIN_PATHS: fileURLToPath(new URL("./fixtures/plugins/echo", import.meta.url)),
    SF_TARGET_ORG: "stub-org"
  };
  const sfd = (args, runEnv = env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env: runEnv, cwd: projectDir });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", status => resolve({ status, stdout, stderr }));
  });
  t.after(async () => {
    await sfd(["stop"]);
    rmSync(runtime, { recursive: true, force: true });
    rmSync(sfRoot, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  // Warm the daemon once with the synchronous deploy, then overlap the
  // independent CLI flows while preserving each flow's internal ordering.
  const syncDeploy = await sfd(["deploy", "-m", "ApexClass:Demo", "--json"]);
  assert.equal(syncDeploy.status, 0, syncDeploy.stderr);

  // Sync deploy vs async deploy + job wait return the same result.
  const deployFlow = (async () => {
    const asyncDeploy = await sfd(["deploy", "-m", "ApexClass:Demo", "--async", "--json"]);
    assert.equal(asyncDeploy.status, 0, asyncDeploy.stderr);
    const { jobId } = JSON.parse(asyncDeploy.stdout).result;
    assert.match(jobId, /^job-/);

    const waited = await sfd(["job", "wait", jobId, "--json"]);
    assert.equal(waited.status, 0, waited.stderr);
    assert.deepEqual(JSON.parse(waited.stdout).result.result, JSON.parse(syncDeploy.stdout).result);

    // Snapshot exists in runtime dir and survives client restart.
    assert.equal(existsSync(join(runtime, "jobs.json")), true);
    const status = await sfd(["job", "status", jobId, "--json"]);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).result.status, "succeeded");
  })();

  // Slow deploy can be canceled cleanly.
  const slowFlow = (async () => {
    const slow = await sfd(["deploy", "-m", "ApexClass:Slow", "--async", "--json"]);
    assert.equal(slow.status, 0, slow.stderr);
    const slowId = JSON.parse(slow.stdout).result.jobId;
    const list = await sfd(["job", "list", "--json"]);
    assert.equal(list.status, 0, list.stderr);
    assert.ok(JSON.parse(list.stdout).result.jobs.some(j => j.id === slowId));
    const cancel = await sfd(["job", "cancel", slowId, "--json"]);
    assert.equal(cancel.status, 0, cancel.stderr);
    assert.equal(JSON.parse(cancel.stdout).result.canceled, true, cancel.stdout);
    const slowWait = await sfd(["job", "wait", slowId, "--json"]);
    assert.equal(slowWait.status, 1, slowWait.stderr);
    assert.equal(JSON.parse(slowWait.stdout).result.status, "canceled");
  })();

  // Async plugin op works and --plan + --async is a usage error (exit 2).
  const badPlanFlow = (async () => {
    const badPlan = await sfd(["op", "echo.say", "--plan", "--async"]);
    assert.equal(badPlan.status, 2);
  })();
  // Start the first plugin lookup before the other plugin flows so the registry
  // cache is warm when they run, matching sequential cache-hit coverage.
  const pluginAsyncStarted = sfd(["op", "echo.say", "--options-json", '{"text":"hi"}', "--async", "--json"]);
  const pluginFlow = (async () => {
    const pluginAsync = await pluginAsyncStarted;
    assert.equal(pluginAsync.status, 0, pluginAsync.stderr);
    const pluginJobId = JSON.parse(pluginAsync.stdout).jobId;
    const pluginWait = await sfd(["job", "wait", pluginJobId, "--json"]);
    assert.equal(pluginWait.status, 0, pluginWait.stderr);
    assert.equal(JSON.parse(pluginWait.stdout).result.result.data.text, "hi");
  })();

  // Unknown job exits 1.
  const missingFlow = (async () => {
    const missing = await sfd(["job", "status", "job-doesnotexist"]);
    assert.equal(missing.status, 1);
  })();

  // Plugin usage error inside a job exits 2 in BOTH --json and plain modes.
  const usageFlow = (async () => {
    const envNoOrg = { ...env };
    delete envNoOrg.SF_TARGET_ORG;
    await pluginAsyncStarted;
    const usageAsync = await sfd(["op", "echo.whoami", "--async", "--json"], envNoOrg);
    assert.equal(usageAsync.status, 0, usageAsync.stderr);
    const usageJobId = JSON.parse(usageAsync.stdout).jobId;
    const usageWaitJson = await sfd(["job", "wait", usageJobId, "--json"]);
    assert.equal(usageWaitJson.status, 2, usageWaitJson.stdout + usageWaitJson.stderr);
    assert.equal(JSON.parse(usageWaitJson.stdout).result.status, "failed");
    assert.equal(JSON.parse(usageWaitJson.stdout).result.result.code, "usage");
    const usageWaitPlain = await sfd(["job", "wait", usageJobId]);
    assert.equal(usageWaitPlain.status, 2, usageWaitPlain.stdout + usageWaitPlain.stderr);
    assert.match(usageWaitPlain.stderr, /^usage:/);
  })();

  // Unknown plugin operation fails the job (never falsely succeeded).
  const unknownOpFlow = (async () => {
    await pluginAsyncStarted;
    const unknownOp = await sfd(["op", "echo.missing", "--async", "--json"]);
    assert.equal(unknownOp.status, 0, unknownOp.stderr);
    const unknownOpId = JSON.parse(unknownOp.stdout).jobId;
    const unknownOpWait = await sfd(["job", "wait", unknownOpId, "--json"]);
    assert.equal(unknownOpWait.status, 1);
    assert.equal(JSON.parse(unknownOpWait.stdout).result.status, "failed");
    assert.equal(JSON.parse(unknownOpWait.stdout).result.error.errorCode, "unknown-operation");
  })();

  // Async test success and failure (stub returns failing: 1 for --logs).
  const testOkFlow = (async () => {
    const testOk = await sfd(["test", "-n", "DemoTest", "-y", "--async", "--json"]);
    assert.equal(testOk.status, 0, testOk.stderr);
    const testOkId = JSON.parse(testOk.stdout).result.jobId;
    const testOkWait = await sfd(["job", "wait", testOkId, "--json"]);
    assert.equal(testOkWait.status, 0, testOkWait.stderr);
    assert.equal(JSON.parse(testOkWait.stdout).result.status, "succeeded");
  })();
  const testFailFlow = (async () => {
    const testFail = await sfd(["test", "-n", "DemoTest", "--logs", "--async", "--json"]);
    assert.equal(testFail.status, 0, testFail.stderr);
    const testFailId = JSON.parse(testFail.stdout).result.jobId;
    const testFailWait = await sfd(["job", "wait", testFailId, "--json"]);
    assert.equal(testFailWait.status, 1);
    const testFailBody = JSON.parse(testFailWait.stdout).result;
    assert.equal(testFailBody.status, "failed");
    assert.equal(testFailBody.result.failing, 1);
  })();

  // Direct plugin command supports --async and returns bare { jobId, ... }.
  const directFlow = (async () => {
    await pluginAsyncStarted;
    const directAsync = await sfd(["echo", "say", "--text", "direct", "--async", "--json"]);
    assert.equal(directAsync.status, 0, directAsync.stderr);
    const directJobId = JSON.parse(directAsync.stdout).jobId;
    const directWait = await sfd(["job", "wait", directJobId, "--json"]);
    assert.equal(directWait.status, 0, directWait.stderr);
    assert.equal(JSON.parse(directWait.stdout).result.result.data.text, "direct");
  })();

  // CLI wait timeout returns exit 1 while leaving the job running.
  const timeoutFlow = (async () => {
    const slow2 = await sfd(["deploy", "-m", "ApexClass:Slow", "--async", "--json"]);
    assert.equal(slow2.status, 0, slow2.stderr);
    const slow2Id = JSON.parse(slow2.stdout).result.jobId;
    const timedOut = await sfd(["job", "wait", slow2Id, "--timeout", "0.001"]);
    assert.equal(timedOut.status, 1, timedOut.stderr);
    assert.match(timedOut.stdout, /still running/, timedOut.stderr);
    const slow2Cancel = await sfd(["job", "cancel", slow2Id, "--json"]);
    assert.equal(slow2Cancel.status, 0, slow2Cancel.stderr);
  })();

  await Promise.all([
    deployFlow, slowFlow, badPlanFlow, pluginFlow, missingFlow, usageFlow,
    unknownOpFlow, testOkFlow, testFailFlow, directFlow, timeoutFlow
  ]);
});

test("job store derives failed status from unsuccessful deploy, test and plugin results while retaining result", async () => {
  const store = createJobStore();
  const cases = [
    {
      op: "deploy",
      result: { success: false, status: "Failed", numberComponentErrors: 1, errorMessage: "Compile error" },
      errorName: "DeployFailed",
      errorCode: "Failed",
      exitCode: 1
    },
    {
      op: "test",
      result: { failing: 2, setupFailures: [], outcome: "Failed" },
      errorName: "TestsFailed",
      exitCode: 1
    },
    {
      op: "test",
      result: { failing: 0, setupFailures: [{ name: "Setup", message: "boom" }], outcome: "Failed" },
      errorName: "TestsFailed",
      exitCode: 1
    },
    {
      op: "plugin",
      result: { ok: false, code: "unknown-operation", message: "Unknown operation: x.y", actions: [] },
      errorName: "unknown-operation",
      errorCode: "unknown-operation",
      exitCode: 1
    },
    {
      op: "plugin",
      result: { ok: false, code: "usage", message: "Missing -o", actions: [] },
      errorName: "usage",
      errorCode: "usage",
      exitCode: 2
    },
    {
      op: "plugin",
      result: { ok: true, data: { items: [] }, warnings: [], failures: 3 },
      errorName: "PluginFailures",
      exitCode: 1
    }
  ];

  for (const c of cases) {
    const { jobId } = store.start({ op: c.op, org: "dev", run: async () => c.result });
    const waited = await store.wait(jobId);
    assert.equal(waited.status, "failed", `${c.op} ${c.errorName}`);
    assert.equal(waited.error.name, c.errorName);
    if (c.errorCode) assert.equal(waited.error.errorCode, c.errorCode);
    assert.equal(waited.error.exitCode, c.exitCode);
    assert.deepEqual(waited.result, c.result);
    const status = store.get(jobId);
    assert.equal(status.status, "failed");
    assert.ok(status.error.message);
  }
});

test("job snapshot allowlists safe metadata and never persists sensitive events, errors or plans", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-jobs-redact-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createJobStore({ runtimeDir: dir });

  const pluginJob = store.start({
    op: "plugin",
    operation: "echo.say",
    org: "dev",
    run: async ctx => {
      ctx.emit({
        event: "progress",
        phase: "SECRET_PHASE_TOKEN",
        done: 1,
        total: 2,
        message: "Bearer SUPER_SECRET_MSG",
        accessToken: "00D000000000001!ACCESS_SECRET",
        nested: { password: "PASSWORD_SECRET" }
      });
      throw Object.assign(new Error("failed with 00D000000000001!ERR_SECRET"), {
        name: "PolicyDenied",
        errorCode: "policy-denied",
        exitCode: 4,
        approvalRequired: { hash: "h1", secret: "APPROVAL_SECRET" },
        summary: "SUMMARY_SECRET",
        plan: { token: "PLAN_SECRET" },
        trace: { id: "7tfTRACE_SECRET" },
        actions: ["ACTION_SECRET"]
      });
    }
  });
  const waited = await store.wait(pluginJob.jobId);
  assert.equal(waited.status, "failed");
  assert.equal(waited.error.exitCode, 4);
  assert.equal(waited.error.plan.token, "PLAN_SECRET");

  const raw = readFileSync(join(dir, "jobs.json"), "utf8");
  for (const secret of [
    "SECRET_PHASE_TOKEN", "SUPER_SECRET_MSG", "ACCESS_SECRET", "PASSWORD_SECRET",
    "ERR_SECRET", "APPROVAL_SECRET", "SUMMARY_SECRET", "PLAN_SECRET", "TRACE_SECRET", "ACTION_SECRET"
  ]) {
    assert.equal(raw.includes(secret), false, `snapshot leaked ${secret}`);
  }
  const snapJob = JSON.parse(raw).jobs.find(j => j.id === pluginJob.jobId);
  assert.equal(snapJob.status, "failed");
  assert.equal(snapJob.latestEvent.done, 1);
  assert.equal(snapJob.latestEvent.total, 2);
  assert.equal("phase" in snapJob.latestEvent, false);
  assert.equal("message" in snapJob.latestEvent, false);
  assert.equal("accessToken" in snapJob.latestEvent, false);
  assert.deepEqual(snapJob.error, { name: "PolicyDenied", errorCode: "policy-denied", exitCode: 4 });
  assert.equal("result" in snapJob, false);
  assert.equal("events" in snapJob, false);

  // Identifier-shaped secrets in plugin error codes/names and deployId/testRunId must not reach disk.
  const pluginCodeJob = store.start({
    op: "plugin",
    operation: "echo.say",
    org: "dev",
    run: async ctx => {
      ctx.emit({
        event: "progress",
        phase: "running",
        deployId: "SECRET0123456789AB",
        testRunId: "TOKEN0123456789XYZ"
      });
      return { ok: false, code: "SYNTHETIC_SECRET_123", message: "fail" };
    }
  });
  const pluginCodeWaited = await store.wait(pluginCodeJob.jobId);
  assert.equal(pluginCodeWaited.error.errorCode, "SYNTHETIC_SECRET_123");

  const pluginThrowJob = store.start({
    op: "plugin",
    operation: "echo.say",
    org: "dev",
    run: async () => {
      throw Object.assign(new Error("boom"), { name: "SECRET_ERR_NAME_123", errorCode: "SECRET_ERR_CODE_456" });
    }
  });
  await store.wait(pluginThrowJob.jobId);

  const pluginKnownJob = store.start({
    op: "plugin",
    operation: "echo.say",
    org: "dev",
    run: async () => ({ ok: false, code: "unknown-operation", message: "Missing op" })
  });
  await store.wait(pluginKnownJob.jobId);

  const deployEventJob = store.start({
    op: "deploy",
    org: "dev",
    run: async ctx => {
      ctx.emit({ event: "progress", phase: "InProgress", deployId: "0Af000000000099AAA", testRunId: "707000000000099AAA" });
      throw Object.assign(new Error("boom"), { name: "DEPLOY_SECRET_NAME_1", errorCode: "DEPLOY_SECRET_CODE_1" });
    }
  });
  await store.wait(deployEventJob.jobId);

  const testEventJob = store.start({
    op: "test",
    org: "dev",
    run: async ctx => {
      ctx.emit({ event: "progress", phase: "Processing", deployId: "0Af000000000088AAA", testRunId: "707000000000088AAA" });
      return { failing: 0, setupFailures: [] };
    }
  });
  await store.wait(testEventJob.jobId);

  const raw2 = readFileSync(join(dir, "jobs.json"), "utf8");
  for (const secret of [
    "SYNTHETIC_SECRET_123", "SECRET_ERR_NAME_123", "SECRET_ERR_CODE_456",
    "SECRET0123456789AB", "TOKEN0123456789XYZ",
    "DEPLOY_SECRET_NAME_1", "DEPLOY_SECRET_CODE_1",
    "707000000000099AAA", "0Af000000000088AAA"
  ]) {
    assert.equal(raw2.includes(secret), false, `snapshot leaked ${secret}`);
  }
  const snap2 = JSON.parse(raw2).jobs;
  const snapPluginCode = snap2.find(j => j.id === pluginCodeJob.jobId);
  assert.deepEqual(snapPluginCode.error, { name: "PluginError", exitCode: 1 });
  assert.equal("deployId" in snapPluginCode.latestEvent, false);
  assert.equal("testRunId" in snapPluginCode.latestEvent, false);

  const snapPluginThrow = snap2.find(j => j.id === pluginThrowJob.jobId);
  assert.deepEqual(snapPluginThrow.error, { name: "PluginError" });

  const snapPluginKnown = snap2.find(j => j.id === pluginKnownJob.jobId);
  assert.deepEqual(snapPluginKnown.error, { name: "unknown-operation", errorCode: "unknown-operation", exitCode: 1 });

  const snapDeployEvent = snap2.find(j => j.id === deployEventJob.jobId);
  assert.equal(snapDeployEvent.latestEvent.deployId, "0Af000000000099AAA");
  assert.equal("testRunId" in snapDeployEvent.latestEvent, false);
  assert.deepEqual(snapDeployEvent.error, { name: "Error" });

  const snapTestEvent = snap2.find(j => j.id === testEventJob.jobId);
  assert.equal(snapTestEvent.latestEvent.testRunId, "707000000000088AAA");
  assert.equal("deployId" in snapTestEvent.latestEvent, false);
  store.shutdown();
});

test("shutdown ends a pending wait on a job that ignores the abort", { timeout: 5_000 }, async () => {
  const store = createJobStore();
  const { jobId } = store.start({ op: "deploy", org: "dev", run: () => new Promise(() => {}) });
  const waits = [store.wait(jobId), store.wait(jobId, { timeoutMs: 60_000 })];
  store.shutdown();
  for (const wait of waits) await assert.rejects(wait, { name: "Aborted", message: /exited before job/ });
});

test("a closed store rejects new jobs without running them", async () => {
  const store = createJobStore();
  store.shutdown();
  let ran = false;
  assert.throws(
    () => store.start({ op: "deploy", org: "dev", run: async () => { ran = true; } }),
    { name: "Aborted", message: /job was not started/ }
  );
  // start() defers run() to a microtask, so give it the chance to fire.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ran, false);
  assert.equal(store.activeCount(), 0);
});

test("job store prunes expired jobs automatically without any job-management request", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-jobs-expiry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createJobStore({ runtimeDir: dir, ttlMs: 40, pruneIntervalMs: 40 });
  t.after(() => store.shutdown());

  const { jobId } = store.start({
    op: "deploy",
    org: "dev",
    run: async () => ({ success: true, payload: "large-result" })
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  const before = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
  assert.equal(before.jobs.some(j => j.id === jobId), true);

  // Wait past TTL without calling start/get/list/wait/cancel/prune.
  await new Promise(resolve => setTimeout(resolve, 140));
  const after = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
  assert.equal(after.jobs.length, 0);
  assert.equal(store.get(jobId), undefined);
});

test("deploy cancellation waits for delayed/rejected hooks and handles cancel during submission", async () => {
  const makeHandlers = (f, makeDeploy) => import("../src/handlers.mjs").then(({ createHandlers }) => createHandlers(undefined, {
    home: f.home,
    env: { SFD_RUNTIME_DIR: join(f.home, "runtime"), SFD_POLICY: join(f.home, "policy.json") },
    load: name => {
      if (name === "@salesforce/core") return {
        Org: { create: async () => ({ getUsername: () => "u", getOrgId: () => "o", getConnection: () => f.conn, tracksSource: async () => false }) },
        AuthInfo: { create: async () => ({ getFields: () => ({ devHubUsername: "hub" }) }) },
        StateAggregator: { clearInstanceAsync: async () => {} },
        SfProject: { clearInstances: () => {}, resolve: async () => ({ getUniquePackageDirectories: () => [{ fullPath: f.home }], getSfProjectJson: () => ({ get: () => "66.0" }) }) }
      };
      if (name === "@salesforce/kit") return { Duration: { seconds: n => n * 1000, minutes: n => n * 60000 } };
      if (name === "@salesforce/source-deploy-retrieve") return { ComponentSetBuilder: { build: async () => ({ size: 1, deploy: makeDeploy }) } };
      throw new Error(`unexpected ${name}`);
    }
  }));

  // 1. Delayed cancel hook keeps job running and project queue held until it resolves.
  {
    const f = fixture();
    const pollStarted = deferred();
    const cancelGate = deferred();
    const pollGate = deferred();
    let queueEntered = false;
    const handlers = await makeHandlers(f, async () => ({
      id: "0Af000000000010",
      cancel: () => cancelGate.promise,
      pollStatus: () => { pollStarted.resolve(); return pollGate.promise; }
    }));

    const { jobId } = await handlers.deploy({ org: "dev", projectDir: f.home, metadata: ["ApexClass:Foo"], async: true });
    await pollStarted.promise;

    const cancelPromise = handlers.jobCancel({ id: jobId });
    await new Promise(resolve => setImmediate(resolve));
    const midStatus = await handlers.jobStatus({ id: jobId });
    assert.equal(midStatus.status, "running");
    assert.equal(midStatus.cancelRequested, true);

    // A queued project operation (retrieve) must NOT start while cancelDeploy is pending.
    const retrievePromise = handlers.retrieve({ org: "dev", projectDir: f.home, metadata: ["ApexClass:Foo"] }).catch(() => {}).then(() => { queueEntered = true; });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(queueEntered, false);

    let waitSettled = false;
    const waitPromise = handlers.jobWait({ id: jobId }).then(res => { waitSettled = true; return res; });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(waitSettled, false);

    cancelGate.resolve();
    const canceled = await cancelPromise;
    assert.equal(canceled.canceled, true);
    const done = await waitPromise;
    assert.equal(done.status, "canceled");
    await retrievePromise;
    assert.equal(queueEntered, true);
    pollGate.resolve({ response: { success: true } });
    handlers.jobs.shutdown();
  }

  // 2. Rejected cancel hook marks job failed with remoteState: uncertain and never leaks warning to snapshot.
  {
    const f = fixture();
    const pollStarted = deferred();
    const cancelGate = deferred();
    const pollGate = deferred();
    const handlers = await makeHandlers(f, async () => ({
      id: "0Af000000000011",
      cancel: () => cancelGate.promise,
      pollStatus: () => { pollStarted.resolve(); return pollGate.promise; }
    }));

    const { jobId } = await handlers.deploy({ org: "dev", projectDir: f.home, metadata: ["ApexClass:Foo"], async: true });
    await pollStarted.promise;

    const cancelPromise = handlers.jobCancel({ id: jobId });
    cancelGate.reject(new Error("SOAP cancel fault SECRET_FAULT"));
    const cancelResult = await cancelPromise;
    assert.equal(cancelResult.canceled, false);
    assert.equal(cancelResult.cancelFailed, true);

    const done = await handlers.jobWait({ id: jobId });
    assert.equal(done.status, "failed");
    assert.equal(done.remoteState, "uncertain");
    assert.equal(done.cancelFailed, true);
    assert.equal(done.error.errorCode, "cancel-failed");
    assert.match(done.cancelWarning, /SOAP cancel fault/);
    pollGate.resolve({ response: { success: true } });
    handlers.jobs.shutdown();
  }

  // 3. Cancellation during cs.deploy() submission invokes and awaits deploy.cancel() before releasing queue.
  {
    const f = fixture();
    const submitStarted = deferred();
    const submitGate = deferred();
    const cancelGate = deferred();
    let cancelCalls = 0;
    const handlers = await makeHandlers(f, async () => {
      submitStarted.resolve();
      await submitGate.promise;
      return {
        id: "0Af000000000012",
        cancel: async () => { cancelCalls++; await cancelGate.promise; },
        pollStatus: () => new Promise(() => {})
      };
    });

    const { jobId } = await handlers.deploy({ org: "dev", projectDir: f.home, metadata: ["ApexClass:Foo"], async: true });
    await submitStarted.promise;

    await handlers.jobCancel({ id: jobId });
    const waitPromise = handlers.jobWait({ id: jobId });
    submitGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(cancelCalls, 1);
    assert.equal((await handlers.jobStatus({ id: jobId })).status, "running");

    cancelGate.reject(new Error("submit cancel failed"));
    const done = await waitPromise;
    assert.equal(done.status, "failed");
    assert.equal(done.remoteState, "uncertain");
    assert.equal(done.error.errorCode, "cancel-failed");
    handlers.jobs.shutdown();
  }
});

test("deploy disconnect and daemon shutdown during submission leave remote work running, log disconnect and clear caches", async () => {
  const { default: deployOp } = await import("../src/ops/deploy.mjs");
  const makeCtx = (extra = {}) => {
    const warnings = [];
    let clearedDescribes = 0;
    let clearedImpact = 0;
    let cancelCalls = 0;
    const submitStarted = deferred();
    const submitGate = deferred();
    const controller = new AbortController();
    const ctx = {
      conn: {},
      org: { getUsername: () => "u", tracksSource: async () => false },
      core: { SfProject: { resolve: async () => ({ getUniquePackageDirectories: () => [{ fullPath: "/proj" }], getSfProjectJson: () => ({ get: () => "66.0" }) }) } },
      Duration: { seconds: n => n * 1000, minutes: n => n * 60000 },
      sdr: () => ({ ComponentSetBuilder: { build: async () => ({
        size: 1,
        deploy: async () => {
          submitStarted.resolve();
          await submitGate.promise;
          return {
            id: "0Af000000000055",
            cancel: async () => { cancelCalls++; },
            pollStatus: () => new Promise(() => {})
          };
        }
      }) } }),
      clearProjects: () => {},
      session: {
        clearDescribes: () => { clearedDescribes++; },
        clearImpact: () => { clearedImpact++; }
      },
      signal: controller.signal,
      warn: msg => warnings.push(msg),
      state: {},
      ...extra
    };
    return {
      ctx,
      controller,
      submitStarted,
      submitGate,
      stats: () => ({ warnings, clearedDescribes, clearedImpact, cancelCalls })
    };
  };

  // 1. Synchronous client disconnect during cs.deploy() must NOT call deploy.cancel().
  {
    const s = makeCtx();
    const run = deployOp.run(s.ctx, { op: "deploy", org: "dev", projectDir: "/proj", metadata: ["ApexClass:Foo"] });
    await s.submitStarted.promise;
    s.controller.abort();
    s.submitGate.resolve();
    await assert.rejects(run, { name: "Aborted" });
    const st = s.stats();
    assert.equal(st.cancelCalls, 0);
    assert.equal(st.clearedDescribes, 1);
    assert.equal(st.clearedImpact, 1);
    assert.equal(st.warnings.length, 1);
    assert.match(st.warnings[0], /client disconnected: deploy org dev; deploy 0Af000000000055/);
  }

  // 2. Daemon shutdown abort during cs.deploy() in an async job must NOT call deploy.cancel().
  {
    const store = createJobStore();
    const s = makeCtx();
    const runExited = deferred();
    store.start({
      op: "deploy",
      org: "dev",
      run: async jobCtx => {
        try {
          await deployOp.run({
            ...s.ctx,
            signal: jobCtx.signal,
            emit: jobCtx.emit,
            onCancel: jobCtx.onCancel,
            isCancelRequested: jobCtx.isCancelRequested
          }, { op: "deploy", org: "dev", projectDir: "/proj", metadata: ["ApexClass:Foo"] });
        } finally {
          runExited.resolve();
        }
      }
    });
    await s.submitStarted.promise;
    store.shutdown();
    s.submitGate.resolve();
    await runExited.promise;

    const st = s.stats();
    assert.equal(st.cancelCalls, 0);
    assert.equal(st.clearedDescribes, 1);
    assert.equal(st.clearedImpact, 1);
    assert.equal(st.warnings.length, 1);
    assert.match(st.warnings[0], /client disconnected: deploy org dev; deploy 0Af000000000055/);
  }

  // 3. Real handlers wiring: shutdown abort during cs.deploy() never invokes deploy.cancel().
  {
    const f = fixture();
    const warnings = [];
    const submitStarted = deferred();
    const submitGate = deferred();
    const cancelHookSettled = deferred();
    let cancelCalls = 0;
    const handlers = await import("../src/handlers.mjs").then(({ createHandlers }) => createHandlers(undefined, {
      home: f.home,
      log: msg => warnings.push(msg),
      env: { SFD_RUNTIME_DIR: join(f.home, "runtime"), SFD_POLICY: join(f.home, "policy.json") },
      load: name => {
        if (name === "@salesforce/core") return {
          Org: { create: async () => ({ getUsername: () => "u", getOrgId: () => "o", getConnection: () => f.conn, tracksSource: async () => false }) },
          AuthInfo: { create: async () => ({ getFields: () => ({ devHubUsername: "hub" }) }) },
          StateAggregator: { clearInstanceAsync: async () => {} },
          SfProject: { clearInstances: () => {}, resolve: async () => ({ getUniquePackageDirectories: () => [{ fullPath: f.home }], getSfProjectJson: () => ({ get: () => "66.0" }) }) }
        };
        if (name === "@salesforce/kit") return { Duration: { seconds: n => n * 1000, minutes: n => n * 60000 } };
        if (name === "@salesforce/source-deploy-retrieve") return { ComponentSetBuilder: { build: async () => ({
          size: 1,
          deploy: async () => {
            submitStarted.resolve();
            await submitGate.promise;
            queueMicrotask(() => cancelHookSettled.resolve());
            return {
              id: "0Af000000000057",
              cancel: async () => { cancelCalls++; },
              pollStatus: () => new Promise(() => {})
            };
          }
        }) } };
        throw new Error(`unexpected ${name}`);
      }
    }));

    await handlers.deploy({ org: "dev", projectDir: f.home, metadata: ["ApexClass:Foo"], async: true });
    await submitStarted.promise;
    handlers.jobs.shutdown();
    submitGate.resolve();
    await cancelHookSettled.promise;
    await new Promise(resolve => setTimeout(resolve, 25));

    assert.equal(cancelCalls, 0);
    assert.ok(warnings.some(w => /client disconnected: deploy org dev; deploy 0Af000000000057/.test(w)));
  }
});

test("job snapshot ownership protects live snapshots across losing startup and draining replacement", async t => {
  const { startServer } = await import("../src/server.mjs");
  const { socketPath } = await import("../src/paths.mjs");
  const { tryAcquireStartLock, startLockPath, writePipeEndpoint, randomPipeName, PIPE_AUTH_VERSION } = await import("../src/pipe-auth.mjs");
  const { PROTOCOL } = await import("../src/version.mjs");
  const net = await import("node:net");

  // 1. Direct store: deferred snapshot does not touch disk before activateSnapshot,
  //    and release/shutdown never removes a different owner's snapshot.
  {
    const dir = mkdtempSync(join(tmpdir(), "sfd-jobs-own-direct-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const snapPath = join(dir, "jobs.json");
    const sentinel = JSON.stringify({ version: 1, pid: 123, owner: "live-owner", jobs: [{ id: "job-000000000001" }] });
    writeFileSync(snapPath, sentinel);

    const loser = createJobStore({ runtimeDir: dir, deferSnapshot: true });
    assert.equal(readFileSync(snapPath, "utf8"), sentinel);
    const { jobId: loserJob } = loser.start({ op: "deploy", org: "dev", run: async () => ({ success: true }) });
    await loser.wait(loserJob);
    assert.equal(readFileSync(snapPath, "utf8"), sentinel);
    loser.shutdown();
    assert.equal(readFileSync(snapPath, "utf8"), sentinel);

    // Store A activates, then Store B replaces the snapshot; A's release/shutdown leave B intact.
    const storeA = createJobStore({ runtimeDir: dir, deferSnapshot: true });
    storeA.activateSnapshot();
    const { jobId: jobA } = storeA.start({ op: "deploy", org: "dev", run: async () => ({ success: true }) });
    await storeA.wait(jobA);
    const ownerA = JSON.parse(readFileSync(snapPath, "utf8")).owner;
    assert.ok(ownerA);

    const storeB = createJobStore({ runtimeDir: dir, deferSnapshot: true });
    storeB.activateSnapshot();
    const { jobId: jobB } = storeB.start({ op: "deploy", org: "dev", run: async () => ({ success: true }) });
    await storeB.wait(jobB);
    const snapB = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.notEqual(snapB.owner, ownerA);
    assert.equal(snapB.jobs[0].id, jobB);

    storeA.releaseSnapshot({ unlink: true });
    storeA.shutdown();
    assert.deepEqual(JSON.parse(readFileSync(snapPath, "utf8")), snapB);
    storeB.shutdown();
    assert.equal(existsSync(snapPath), false);
  }

  // 2. Real daemon subprocess: losing startup leaves the running daemon's jobs.json intact.
  {
    const runtime = mkdtempSync(join(tmpdir(), "sfd-jobs-own-rt-"));
    const sfRoot = mkdtempSync(join(tmpdir(), "sfd-jobs-own-sf-"));
    const projectDir = mkdtempSync(join(tmpdir(), "sfd-jobs-own-proj-"));
    writeFileSync(join(sfRoot, "package.json"), JSON.stringify({ name: "@salesforce/cli", version: "2.0.0" }));
    writeFileSync(join(projectDir, "sfdx-project.json"), JSON.stringify({ packageDirectories: [{ path: "force-app", default: true }] }));
    const bin = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
    const daemonScript = fileURLToPath(new URL("../src/daemon.mjs", import.meta.url));
    const env = {
      ...process.env,
      SFD_RUNTIME_DIR: runtime,
      SFD_SF_ROOT: sfRoot,
      SFD_HANDLERS_MODULE: fileURLToPath(new URL("./fixtures/stub-handlers.mjs", import.meta.url)),
      SF_TARGET_ORG: "stub-org"
    };
    t.after(() => {
      spawnSync(process.execPath, [bin, "stop"], { env, cwd: projectDir, encoding: "utf8" });
      rmSync(runtime, { recursive: true, force: true });
      rmSync(sfRoot, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    });

    const started = spawnSync(process.execPath, [bin, "deploy", "-m", "ApexClass:Demo", "--async", "--json"], { env, cwd: projectDir, encoding: "utf8" });
    assert.equal(started.status, 0, started.stderr);
    const { jobId } = JSON.parse(started.stdout).result;
    const snapPath = join(runtime, "jobs.json");
    const before = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.ok(before.owner);
    assert.ok(before.jobs.some(j => j.id === jobId));

    // A competing daemon hits AlreadyRunning and must not unlink the winner's snapshot.
    const loser = spawnSync(process.execPath, [daemonScript], { env, cwd: projectDir, encoding: "utf8" });
    assert.equal(loser.status, 0, loser.stderr);
    const after = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.deepEqual(after, before);
  }

  // 3. Draining predecessor with in-flight request (POSIX socket): successor snapshot
  //    is never overwritten by predecessor job events/completion or unlinked on exit.
  if (process.platform !== "win32") {
    const dir = mkdtempSync(join(tmpdir(), "sfd-jobs-own-posix-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const sock = join(dir, "sfd.sock");
    const snapPath = join(dir, "jobs.json");

    const reqStarted = deferred();
    const reqGate = deferred();
    const jobAGate = deferred();
    const jobAExited = deferred();
    const oldExited = deferred();
    const newExited = deferred();

    const storeA = createJobStore({ runtimeDir: dir, deferSnapshot: true });
    const srvA = await startServer({
      socket: sock,
      version: PROTOCOL,
      handlers: {
        slow: async () => { reqStarted.resolve(); await reqGate.promise; return { ok: true }; }
      },
      onElected: () => storeA.activateSnapshot(),
      onDrain: () => storeA.releaseSnapshot({ unlink: true }),
      onEndpointRemoved: () => storeA.releaseSnapshot({ unlink: true }),
      onExit: reason => { storeA.shutdown(); oldExited.resolve(reason); }
    });

    const { jobId: jobA } = storeA.start({
      op: "deploy",
      org: "dev",
      run: async ctx => {
        ctx.emit({ event: "progress", phase: "Pending", done: 0, total: 2 });
        await jobAGate.promise;
        ctx.emit({ event: "progress", phase: "InProgress", done: 1, total: 2 });
        jobAExited.resolve();
        return { success: true };
      }
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(JSON.parse(readFileSync(snapPath, "utf8")).jobs[0].id, jobA);

    // Keep srvA alive with an in-flight request while draining.
    const inflight = new Promise(resolve => {
      const c = net.connect(sock, () => c.write(JSON.stringify({ op: "slow", v: PROTOCOL }) + "\n"));
      let buf = "";
      c.setEncoding("utf8");
      c.on("data", chunk => { buf += chunk; });
      c.on("end", () => resolve(buf));
    });
    await reqStarted.promise;

    srvA.drain("stop");
    assert.equal(existsSync(snapPath), false);

    // Successor daemon takes over immediately and publishes its own job snapshot.
    const storeB = createJobStore({ runtimeDir: dir, deferSnapshot: true });
    const srvB = await startServer({
      socket: sock,
      version: PROTOCOL,
      handlers: {},
      onElected: () => storeB.activateSnapshot(),
      onDrain: () => storeB.releaseSnapshot({ unlink: true }),
      onEndpointRemoved: () => storeB.releaseSnapshot({ unlink: true }),
      onExit: reason => { storeB.shutdown(); newExited.resolve(reason); }
    });
    const { jobId: jobB } = storeB.start({
      op: "deploy",
      org: "dev",
      run: async () => { await new Promise(() => {}); }
    });
    const snapB = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(snapB.jobs[0].id, jobB);

    // Predecessor job emits and completes while draining: must NOT overwrite storeB's snapshot.
    jobAGate.resolve();
    await jobAExited.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(JSON.parse(readFileSync(snapPath, "utf8")), snapB);

    // Predecessor finishes its in-flight request and shuts down: must NOT unlink storeB's snapshot.
    reqGate.resolve();
    await inflight;
    await oldExited.promise;
    assert.deepEqual(JSON.parse(readFileSync(snapPath, "utf8")), snapB);

    srvB.drain("stop");
    await newExited.promise;
    assert.equal(existsSync(snapPath), false);
  }

  // 4. Draining predecessor with contended sfd.lock (pipeFile mode): deferred cleanup
  //    sees successor owns the endpoint and leaves successor's jobs.json intact.
  {
    const dir = mkdtempSync(join(tmpdir(), "sfd-jobs-own-pipe-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const sock = socketPath(dir);
    const pipeFile = join(dir, "sfd.pipe.json");
    const snapPath = join(dir, "jobs.json");
    const oldExited = deferred();

    const storeA = createJobStore({ runtimeDir: dir, deferSnapshot: true });
    const srvA = await startServer({
      socket: sock,
      pipeFile,
      version: PROTOCOL,
      handlers: {},
      onElected: () => storeA.activateSnapshot(),
      onDrain: () => storeA.releaseSnapshot({ unlink: false }),
      onEndpointRemoved: () => storeA.releaseSnapshot({ unlink: true }),
      onExit: reason => { storeA.shutdown(); oldExited.resolve(reason); }
    });
    const { jobId: jobA } = storeA.start({
      op: "deploy",
      org: "dev",
      run: async () => { await new Promise(() => {}); }
    });
    assert.equal(JSON.parse(readFileSync(snapPath, "utf8")).jobs[0].id, jobA);

    // Hold sfd.lock while srvA drains, simulating a successor electing concurrently.
    const lock = tryAcquireStartLock(startLockPath(pipeFile));
    assert.ok(lock);
    srvA.drain("stop");

    // Successor publishes a new endpoint and snapshot while holding sfd.lock.
    const successorPipe = process.platform === "win32" ? randomPipeName() : join(dir, "successor.sock");
    writePipeEndpoint(pipeFile, { v: PIPE_AUTH_VERSION, pipe: successorPipe, secret: "a".repeat(64) }, { restrictAcl: false });
    const storeB = createJobStore({ runtimeDir: dir, deferSnapshot: true });
    storeB.activateSnapshot();
    const { jobId: jobB } = storeB.start({
      op: "deploy",
      org: "dev",
      run: async () => { await new Promise(() => {}); }
    });
    const snapB = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(snapB.jobs[0].id, jobB);

    lock.release();
    await oldExited.promise;

    assert.equal(existsSync(pipeFile), true);
    assert.deepEqual(JSON.parse(readFileSync(snapPath, "utf8")), snapB);
    storeB.shutdown();
  }
});

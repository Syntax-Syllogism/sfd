import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../src/server.mjs";
import { createHandlers } from "../src/handlers.mjs";
import { createJobStore } from "../src/jobs.mjs";
import { deferred, fixture } from "./fixtures/sf-modules.mjs";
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
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-cancel-"));
  const env = { ...process.env, SFD_RUNTIME_DIR: dir };
  const p = paths(env);
  const srv = await startServer({ socket: p.socket, pipeFile: p.pipeFile, version: PROTOCOL, handlers });
  t.after(async () => {
    await new Promise(resolve => { srv.server.close(() => resolve()); });
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, env };
}

test("job cancel validates arguments and reports a missing daemon", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-cancel-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, SFD_RUNTIME_DIR: dir };

  for (const args of [["job", "cancel"], ["job", "cancel", "a", "b"]]) {
    const res = await runCli(args, env);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.equal(res.stderr, "job cancel needs exactly one job id.\n");
  }

  const plain = await runCli(["job", "cancel", "job-missing"], env);
  assert.equal(plain.status, 1);
  assert.equal(plain.stdout, "");
  assert.equal(plain.stderr, "Job not found (daemon not running): job-missing\n");

  const json = await runCli(["job", "cancel", "job-missing", "--json"], env);
  assert.equal(json.status, 1);
  assert.equal(json.stderr, "");
  assert.equal(json.stdout, `${JSON.stringify({ status: 1, name: "JobNotFound", message: "Job not found (daemon not running): job-missing" }, null, 2)}\n`);
});

test("job cancel renders each cancel outcome in plain and JSON modes", async t => {
  const summary = (id, status, extra = {}) => ({ id, op: "deploy", org: "dev", status, createdAt: CREATED_AT, ...extra });
  const results = {
    "job-already": { job: summary("job-already", "succeeded"), canceled: false, alreadyDone: true },
    "job-cancel-failed": {
      job: summary("job-cancel-failed", "failed", { remoteState: "uncertain", cancelWarning: "timed out" }),
      canceled: false, alreadyDone: false, cancelFailed: true
    },
    "job-canceling": {
      job: summary("job-canceling", "running", { cancelRequested: true }),
      canceled: true, alreadyDone: false
    },
    "job-canceled": {
      job: summary("job-canceled", "canceled", { cancelRequested: true }),
      canceled: true, alreadyDone: false
    }
  };
  /** @type {any[]} */
  const requests = [];
  const { env } = await startRuntime(t, {
    jobCancel: async req => {
      requests.push(req);
      if (req.id === "job-error") throw new Error("nope");
      const found = results[req.id];
      if (!found) throw Object.assign(new Error(`Job not found: ${req.id}`), { name: "JobNotFound" });
      return found;
    }
  });

  const already = await runCli(["job", "cancel", "job-already"], env);
  assert.equal(already.status, 0);
  assert.equal(already.stderr, "");
  assert.equal(already.stdout, "Job job-already already succeeded\n");

  const cancelFailed = await runCli(["job", "cancel", "job-cancel-failed"], env);
  assert.equal(cancelFailed.status, 1);
  assert.equal(cancelFailed.stdout, "");
  assert.equal(cancelFailed.stderr, "Failed to cancel job job-cancel-failed (job-cancel-failed  failed  deploy  dev  2026-01-01T00:00:00.000Z  remote-state: uncertain  cancel-warning: timed out)\n");

  const canceling = await runCli(["job", "cancel", "job-canceling"], env);
  assert.equal(canceling.status, 0);
  assert.equal(canceling.stderr, "");
  assert.equal(canceling.stdout, "Cancel requested for job job-canceling (job-canceling  canceling  deploy  dev  2026-01-01T00:00:00.000Z)\n");

  const canceled = await runCli(["job", "cancel", "job-canceled"], env);
  assert.equal(canceled.status, 0);
  assert.equal(canceled.stderr, "");
  assert.equal(canceled.stdout, "Canceled job job-canceled (job-canceled  canceled  deploy  dev  2026-01-01T00:00:00.000Z)\n");

  const jsonFailed = await runCli(["job", "cancel", "job-cancel-failed", "--json"], env);
  assert.equal(jsonFailed.status, 1);
  assert.equal(jsonFailed.stderr, "");
  assert.deepEqual(JSON.parse(jsonFailed.stdout), { status: 0, result: results["job-cancel-failed"] });

  const jsonOk = await runCli(["job", "cancel", "job-canceled", "--json"], env);
  assert.equal(jsonOk.status, 0);
  assert.equal(jsonOk.stderr, "");
  assert.deepEqual(JSON.parse(jsonOk.stdout), { status: 0, result: results["job-canceled"] });

  const error = await runCli(["job", "cancel", "job-error"], env);
  assert.equal(error.status, 1);
  assert.equal(error.stdout, "");
  assert.equal(error.stderr, "sfd: nope\n");

  assert.ok(requests.every(req => req.op === "jobCancel" && typeof req.id === "string"));
});

/**
 * Real handlers over stub libraries. Each alias resolves to `<alias>-user`; usernames resolve to themselves.
 * `prod*` users are production, `sandbox*` sandboxes and everything else scratch.
 */
function policyRuntime(t, { orgs = {} } = {}) {
  const f = fixture();
  const state = { aliases: {}, cancelCalls: 0, lookups: [], finish: deferred() };
  const policyFile = join(f.home, "policy.json");
  writeFileSync(policyFile, JSON.stringify({ version: 1, orgs }));
  const handlers = createHandlers(undefined, {
    home: f.home,
    env: { SFD_RUNTIME_DIR: join(f.home, "runtime"), SFD_POLICY: policyFile },
    load: name => {
      if (name === "@salesforce/core") return {
        Org: { create: async ({ aliasOrUsername }) => {
          state.lookups.push(aliasOrUsername);
          const username = state.aliases[aliasOrUsername] ?? (aliasOrUsername.endsWith("-user") ? aliasOrUsername : `${aliasOrUsername}-user`);
          const conn = { ...f.conn, query: async () => ({ records: [{ IsSandbox: username.startsWith("sandbox") }] }) };
          return { getUsername: () => username, getOrgId: () => "o", getConnection: () => conn, tracksSource: async () => false };
        } },
        AuthInfo: { create: async ({ username }) => ({ getFields: () => /^(prod|sandbox)/.test(username) ? {} : { devHubUsername: "hub" } }) },
        StateAggregator: { clearInstanceAsync: async () => {} },
        SfProject: { clearInstances: () => {}, resolve: async () => ({ getUniquePackageDirectories: () => [{ fullPath: f.home }], getSfProjectJson: () => ({ get: () => "66.0" }) }) }
      };
      if (name === "@salesforce/kit") return { Duration: { seconds: n => n * 1000, minutes: n => n * 60000 } };
      if (name === "@salesforce/source-deploy-retrieve") return { ComponentSetBuilder: { build: async () => ({ size: 1, deploy: async () => ({
        id: "0Af000000000001",
        cancel: async () => { state.cancelCalls++; },
        pollStatus: () => state.finish.promise
      }) }) } };
      throw new Error(`unexpected ${name}`);
    }
  });
  t.after(() => { handlers.jobs.shutdown(); rmSync(f.home, { recursive: true, force: true }); });
  const approve = async run => {
    try { return await run(); }
    catch (e) {
      if (e.exitCode !== 4) throw e;
      return run(e.approvalRequired.hash);
    }
  };
  const deploy = org => approve(confirm => handlers.deploy({ op: "deploy", org, projectDir: f.home, metadata: ["ApexClass:Foo"], async: true, ...(confirm ? { confirm } : {}) }));
  const cancel = (id, confirm) => handlers.jobCancel({ op: "jobCancel", id, ...(confirm ? { confirm } : {}) });
  return { handlers, state, deploy, cancel };
}

const approvalFor = username => err => err.exitCode === 4 && err.approvalRequired.effect === "org-write" && err.message.includes(username);

test("canceling a production deploy job asks first and cancels once confirmed", async t => {
  const { handlers, state, deploy, cancel } = policyRuntime(t);
  const { jobId } = await deploy("prod");
  // Repointing the alias must not move the gate to a weaker org.
  state.aliases.prod = "scratch-user";

  let hash;
  await assert.rejects(cancel(jobId), err => { hash = err.approvalRequired?.hash; return approvalFor("prod-user")(err); });
  assert.equal(state.cancelCalls, 0);
  const job = await handlers.jobStatus({ id: jobId });
  assert.equal(job.status, "running");
  assert.equal(job.cancelRequested, undefined);

  assert.equal((await cancel(jobId, hash)).canceled, true);
  assert.equal(state.cancelCalls, 1);
});

test("an alias spelled like the job's username cannot move the cancel gate to another org", async t => {
  const { handlers, state, deploy, cancel } = policyRuntime(t);
  const { jobId } = await deploy("prod");
  // The recorded username now resolves, as an alias, to an org where cancel needs no approval.
  state.aliases["prod-user"] = "scratch-user";

  await assert.rejects(cancel(jobId), err => err.errorCode === "org-changed" && err.message.includes("prod-user"));
  assert.equal(state.cancelCalls, 0);
  const job = await handlers.jobStatus({ id: jobId });
  assert.equal(job.status, "running");
  assert.equal(job.cancelRequested, undefined);
});

test("canceling a deploy job is allowed on scratch and sandbox orgs", async t => {
  const { state, deploy, cancel } = policyRuntime(t);
  for (const org of ["scratch", "sandbox"]) {
    const { jobId } = await deploy(org);
    assert.equal((await cancel(jobId)).canceled, true, org);
  }
  assert.equal(state.cancelCalls, 2);
});

test("a policy override on the job's alias applies to cancel", async t => {
  const { state, deploy, cancel } = policyRuntime(t, { orgs: { guarded: "production" } });
  const { jobId } = await deploy("guarded");
  await assert.rejects(cancel(jobId), approvalFor("guarded-user"));
  assert.equal(state.cancelCalls, 0);
});

test("missing, finished and local-only jobs cancel without a policy check", async t => {
  const { handlers, state, deploy, cancel } = policyRuntime(t);
  const { jobId } = await deploy("prod");
  state.finish.resolve({ response: { success: true } });
  await handlers.jobWait({ id: jobId });
  const local = handlers.jobs.start({ op: "test", org: "prod", run: () => new Promise(() => {}) });
  const lookups = state.lookups.length;

  assert.equal((await cancel(jobId)).alreadyDone, true);
  await assert.rejects(cancel("job-missing"), { name: "JobNotFound" });
  assert.equal((await cancel(local.jobId)).canceled, true);
  assert.equal(state.lookups.length, lookups);
  assert.equal(state.cancelCalls, 0);
});

test("job cancel forwards --confirm and reports an approval request", async t => {
  const approvalRequired = { hash: "0123456789ab" };
  const { env } = await startRuntime(t, {
    jobCancel: async req => {
      if (req.confirm === approvalRequired.hash) return { job: { id: req.id, op: "deploy", status: "canceled", createdAt: CREATED_AT }, canceled: true, alreadyDone: false };
      throw Object.assign(new Error("approval required: org-write on production org prod"), { exitCode: 4, approvalRequired });
    }
  });
  const asked = await runCli(["job", "cancel", "job-x"], env);
  assert.equal(asked.status, 4);
  assert.match(asked.stderr, /re-run with: --confirm 0123456789ab/);
  const confirmed = await runCli(["job", "cancel", "job-x", "--confirm", approvalRequired.hash], env);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.match(confirmed.stdout, /Canceled job job-x/);
});

test("the job's approved username stays in memory, and shutdown ends a waiter with an error", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-username-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createJobStore({ runtimeDir: dir });
  const { jobId } = store.start({ op: "deploy", org: "prod", username: "private-user@example.com",
    run: ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
  assert.deepEqual(store.cancelTarget(jobId), { org: "prod", username: "private-user@example.com" });
  for (const text of [JSON.stringify(store.get(jobId)), readFileSync(join(dir, "jobs.json"), "utf8")]) {
    assert.doesNotMatch(text, /private-user/);
  }
  const waiting = store.wait(jobId);
  // Let `run` start, so its abort listener is in place.
  await new Promise(resolve => setImmediate(resolve));
  store.shutdown();
  await assert.rejects(waiting, /daemon exited before job/);
});

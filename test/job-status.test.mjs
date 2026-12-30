import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonError } from "../src/client.mjs";
import { startServer } from "../src/server.mjs";
import { paths } from "../src/paths.mjs";
import { PROTOCOL } from "../src/version.mjs";
import { UsageError } from "../src/usage-error.mjs";
import jobStatus from "../src/cli/job-status.mjs";

const CREATED_AT = "2026-01-01T00:00:00.000Z";
const COMMAND_URL = new URL("../src/cli/job-status.mjs", import.meta.url).href;

function useRuntime(t, dir) {
  const saved = process.env.SFD_RUNTIME_DIR;
  process.env.SFD_RUNTIME_DIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.SFD_RUNTIME_DIR;
    else process.env.SFD_RUNTIME_DIR = saved;
  });
}

async function runCommand(t, cases) {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-status-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = join(dir, "runner.mjs");
  writeFileSync(runner, [
    `import command from ${JSON.stringify(COMMAND_URL)};`,
    "const cases = JSON.parse(process.argv[2]);",
    "const results = [];",
    "for (const c of cases) {",
    "  const stdout = [], stderr = [];",
    "  const originalStdout = process.stdout.write;",
    "  const originalStderr = process.stderr.write;",
    "  process.stdout.write = chunk => { stdout.push(String(chunk)); return true; };",
    "  process.stderr.write = chunk => { stderr.push(String(chunk)); return true; };",
    "  let code;",
    "  try { code = await command.run({ values: c.values, rest: c.rest }); }",
    "  finally {",
    "    process.stdout.write = originalStdout;",
    "    process.stderr.write = originalStderr;",
    "  }",
    "  results.push({ code, hasCode: code !== undefined, stdout: stdout.join(\"\"), stderr: stderr.join(\"\") });",
    "}",
    "process.stdout.write(JSON.stringify(results) + \"\\n\");"
  ].join("\n"));

  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runner, JSON.stringify(cases)], { env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", status => resolve({ status, stdout, stderr }));
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("job status requires exactly one job id", async () => {
  for (const rest of [[], ["a", "b"]]) {
    await assert.rejects(
      () => jobStatus.run({ values: { json: false }, rest }),
      err => {
        assert.ok(err instanceof UsageError);
        assert.equal(err.name, "UsageError");
        assert.equal(err.message, "job status needs exactly one job id.");
        return true;
      }
    );
  }
});

test("job status treats a missing daemon as a missing job in plain and JSON modes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-status-missing-"));
  useRuntime(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const results = await runCommand(t, [
    { values: { json: false }, rest: ["job-missing"] },
    { values: { json: true }, rest: ["job-missing"] }
  ]);
  const expected = { status: 1, name: "JobNotFound", message: "Job not found (daemon not running): job-missing" };
  assert.deepEqual(results, [
    { code: 1, hasCode: true, stdout: "", stderr: "Job not found (daemon not running): job-missing\n" },
    { code: 1, hasCode: true, stdout: `${JSON.stringify(expected, null, 2)}\n`, stderr: "" }
  ]);
});

test("job status renders success and daemon error envelopes with exact return codes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-status-runtime-"));
  useRuntime(t, dir);
  const env = { ...process.env, SFD_RUNTIME_DIR: dir };
  const p = paths(env);
  const job = { id: "job-1", op: "deploy", org: "dev", status: "succeeded", createdAt: CREATED_AT };
  /** @type {any[]} */
  const requests = [];
  const srv = await startServer({
    socket: p.socket,
    pipeFile: p.pipeFile,
    version: PROTOCOL,
    handlers: {
      jobStatus: async req => {
        requests.push(req);
        if (req.id === "job-error") throw new Error("nope");
        return job;
      }
    }
  });
  t.after(async () => {
    await new Promise(resolve => { srv.server.close(() => resolve()); });
    rmSync(dir, { recursive: true, force: true });
  });

  const results = await runCommand(t, [
    { values: { json: false }, rest: ["job-1"] },
    { values: { json: true }, rest: ["job-1"] },
    { values: { json: false }, rest: ["job-error"] },
    { values: { json: true }, rest: ["job-error"] }
  ]);
  assert.deepEqual(results, [
    { code: 0, hasCode: true, stdout: `${job.id}  ${job.status}  ${job.op}  ${job.org}  ${job.createdAt}\n`, stderr: "" },
    { code: 0, hasCode: true, stdout: `${JSON.stringify({ status: 0, result: job }, null, 2)}\n`, stderr: "" },
    { code: 1, hasCode: true, stdout: "", stderr: "sfd: nope\n" },
    { code: 1, hasCode: true, stdout: `${JSON.stringify({ status: 1, name: "Error", message: "nope" }, null, 2)}\n`, stderr: "" }
  ]);
  assert.deepEqual(requests, [
    { id: "job-1", op: "jobStatus", v: PROTOCOL },
    { id: "job-1", op: "jobStatus", v: PROTOCOL },
    { id: "job-error", op: "jobStatus", v: PROTOCOL },
    { id: "job-error", op: "jobStatus", v: PROTOCOL }
  ]);
});

test("job status rethrows non-missing-daemon client errors", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-status-rethrow-"));
  useRuntime(t, dir);
  const env = { ...process.env, SFD_RUNTIME_DIR: dir };
  const savedTimeout = process.env.SFD_TIMEOUT_SECONDS;
  process.env.SFD_TIMEOUT_SECONDS = "0.05";
  t.after(() => {
    if (savedTimeout === undefined) delete process.env.SFD_TIMEOUT_SECONDS;
    else process.env.SFD_TIMEOUT_SECONDS = savedTimeout;
  });
  const p = paths(env);
  const srv = await startServer({
    socket: p.socket,
    pipeFile: p.pipeFile,
    version: PROTOCOL,
    handlers: { jobStatus: () => new Promise(() => {}) }
  });
  t.after(async () => {
    await new Promise(resolve => { srv.server.close(() => resolve()); });
    rmSync(dir, { recursive: true, force: true });
  });

  await assert.rejects(
    () => jobStatus.run({ values: { json: false }, rest: ["job-1"] }),
    err => {
      assert.ok(err instanceof DaemonError);
      assert.match(err.message, /timed out/);
      return true;
    }
  );
});

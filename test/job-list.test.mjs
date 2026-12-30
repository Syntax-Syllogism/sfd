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
import jobList from "../src/cli/job-list.mjs";

const CREATED_AT = "2026-01-01T00:00:00.000Z";
const COMMAND_URL = new URL("../src/cli/job-list.mjs", import.meta.url).href;

function useRuntime(t, dir) {
  const saved = process.env.SFD_RUNTIME_DIR;
  process.env.SFD_RUNTIME_DIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.SFD_RUNTIME_DIR;
    else process.env.SFD_RUNTIME_DIR = saved;
  });
}

async function runCommand(t, cases) {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-list-runner-"));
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

test("job list rejects arguments", async () => {
  await assert.rejects(
    () => jobList.run({ values: { json: false }, rest: ["extra"] }),
    err => {
      assert.ok(err instanceof UsageError);
      assert.equal(err.name, "UsageError");
      assert.equal(err.message, "job list takes no arguments.");
      return true;
    }
  );
});

test("job list treats a missing daemon as an empty job list in plain and JSON modes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-list-missing-"));
  useRuntime(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const results = await runCommand(t, [
    { values: { json: false }, rest: [] },
    { values: { json: true }, rest: [] }
  ]);
  const empty = { status: 0, result: { jobs: [] } };
  assert.deepEqual(results, [
    { code: 0, hasCode: true, stdout: "No jobs.\n", stderr: "" },
    { code: 0, hasCode: true, stdout: `${JSON.stringify(empty, null, 2)}\n`, stderr: "" }
  ]);
});

test("job list renders jobs and daemon error envelopes with exact return codes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-list-runtime-"));
  useRuntime(t, dir);
  const env = { ...process.env, SFD_RUNTIME_DIR: dir };
  const p = paths(env);
  const jobs = [
    { id: "job-1", op: "deploy", org: "dev", status: "succeeded", createdAt: CREATED_AT },
    { id: "job-2", op: "test", org: "uat", status: "running", createdAt: CREATED_AT, cancelRequested: true,
      latestEvent: { phase: "InProgress", done: 1, total: 2 } }
  ];
  /** @type {any[]} */
  const requests = [];
  const srv = await startServer({
    socket: p.socket,
    pipeFile: p.pipeFile,
    version: PROTOCOL,
    handlers: {
      jobList: async req => {
        requests.push(req);
        if (requests.length > 2) throw new Error("nope");
        return { jobs };
      }
    }
  });
  t.after(async () => {
    await new Promise(resolve => { srv.server.close(() => resolve()); });
    rmSync(dir, { recursive: true, force: true });
  });

  const results = await runCommand(t, [
    { values: { json: false }, rest: [] },
    { values: { json: true }, rest: [] },
    { values: { json: false }, rest: [] },
    { values: { json: true }, rest: [] }
  ]);
  assert.deepEqual(results, [
    {
      code: 0, hasCode: true,
      stdout: [
        "job-1  succeeded  deploy  dev  2026-01-01T00:00:00.000Z",
        "job-2  canceling  test  uat  2026-01-01T00:00:00.000Z  [InProgress 1/2]"
      ].join("\n") + "\n",
      stderr: ""
    },
    { code: 0, hasCode: true, stdout: `${JSON.stringify({ status: 0, result: { jobs } }, null, 2)}\n`, stderr: "" },
    { code: 1, hasCode: true, stdout: "", stderr: "sfd: nope\n" },
    { code: 1, hasCode: true, stdout: `${JSON.stringify({ status: 1, name: "Error", message: "nope" }, null, 2)}\n`, stderr: "" }
  ]);
  assert.deepEqual(requests, Array.from({ length: 4 }, () => ({ op: "jobList", v: PROTOCOL })));
});

test("job list rethrows non-missing-daemon client errors", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-job-list-rethrow-"));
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
    handlers: { jobList: () => new Promise(() => {}) }
  });
  t.after(async () => {
    await new Promise(resolve => { srv.server.close(() => resolve()); });
    rmSync(dir, { recursive: true, force: true });
  });

  await assert.rejects(
    () => jobList.run({ values: { json: false }, rest: [] }),
    err => {
      assert.ok(err instanceof DaemonError);
      assert.match(err.message, /timed out/);
      return true;
    }
  );
});

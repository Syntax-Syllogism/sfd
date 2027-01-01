import { socketPath } from '../src/paths.mjs';
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { PROTOCOL } from "../src/version.mjs";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, cpSync, readdirSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS, COMMON_FLAGS, SHARED_OPTIONS, DEFAULT_QUERY_LIMIT } from "../src/commands.mjs";
import { pluginRequestArgs } from "../src/cli/util.mjs";
import { VERSION } from "../src/version.mjs";

const bin = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
const runtime = mkdtempSync(join(tmpdir(), "sfd-cli-"));
const sfRoot = mkdtempSync(join(tmpdir(), "sfd-sfroot-"));
writeFileSync(join(sfRoot, "package.json"), JSON.stringify({ name: "@salesforce/cli", version: "9.9.9" }));

const env = {
  ...process.env,
  SFD_RUNTIME_DIR: runtime,
  NODE_COMPILE_CACHE: join(runtime, "node-compile-cache"),
  SFD_SF_ROOT: sfRoot,
  SFD_HANDLERS_MODULE: fileURLToPath(new URL("./fixtures/stub-handlers.mjs", import.meta.url)),
  SFD_PLUGIN_PATHS_ONLY: "1",
  SFD_PLUGIN_PATHS: fileURLToPath(new URL("./fixtures/plugins/echo", import.meta.url)),
  SF_TARGET_ORG: "stub-org"
};
const sfd = (args, input) => spawnSync(process.execPath, [bin, ...args], { env, input, encoding: "utf8" });
const warmRuntime = mkdtempSync(join(tmpdir(), "sfd-cli-warm-"));
const warmEnv = { ...env, SFD_RUNTIME_DIR: warmRuntime };
// Populate the Node compile cache for the CLI module graph so repeated child
// invocations start faster without caching bin/sfd.mjs itself.
spawnSync(process.execPath, [fileURLToPath(new URL("./fixtures/cli-warm.mjs", import.meta.url))], { env, encoding: "utf8" });
{
  const cacheDir = join(runtime, "node-compile-cache");
  const freeze = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) freeze(path); else chmodSync(path, 0o444);
    }
    chmodSync(dir, 0o555);
  };
  freeze(cacheDir);
}
const sfdAsync = (args, { input, env: runEnv = warmEnv, cwd } = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [bin, ...args], {
    env: runEnv, cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("error", (error) => resolve({ status: null, stdout, stderr, error }));
  child.on("close", (status) => resolve({ status, stdout, stderr, error: null }));
  if (input !== undefined) child.stdin.end(input);
});
const waitFor = async (predicate, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return true;
};

test.after(async () => {
  await sfdAsync(["stop"], { env: warmEnv });
  sfd(["stop"]);
});

// Warm the shared runtime daemon before the timing of tests that exercise
// CLI output and validation, matching the state earlier tests leave behind.
await sfdAsync(["status"], { env: warmEnv });

test("version is printed without starting the daemon", () => {
  const result = sfd(["--version", "query", "ignored", "--sf-json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `sfd ${VERSION}\n`, JSON.stringify(result));
  assert.equal(result.stderr, "");
  assert.equal(existsSync(join(runtime, "sfd.sock")), false);
  assert.equal(existsSync(join(runtime, "sfd.pid")), false);
});

test("help lists commands and guides and renders command manuals without starting the daemon", async () => {
  const helpCalls = [["help"], ["help", "-a"], ["help", "--all"], ["help", "-g"], ["help", "--guides"], ["help", "logs", "get"], ["help", "agent-hooks"], ["help", "--help"]];
  const helpResults = await Promise.all(helpCalls.map(args => sfdAsync(args)));
  for (const [index, result] of helpResults.entries()) {
    const args = helpCalls[index];
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stderr, "", args.join(" "));
  }
  const [allHelp, guidesHelp, logsHelp, guideHelp, helpHelp, unknown] = await Promise.all([
    sfdAsync(["help"]), sfdAsync(["help", "-g"]), sfdAsync(["help", "logs", "get"]),
    sfdAsync(["help", "agent-hooks"]), sfdAsync(["help", "--help"]), sfdAsync(["help", "nope"])
  ]);
  assert.match(allHelp.stdout, /Commands:/);
  assert.match(allHelp.stdout, /Guides:/);
  assert.match(allHelp.stdout, /agent-hooks/);
  assert.doesNotMatch(guidesHelp.stdout, /Commands:/);
  assert.match(guidesHelp.stdout, /debug-logs/);
  assert.match(logsHelp.stdout, /Filtered output/);
  assert.match(logsHelp.stdout, /Tips for agents/);
  assert.match(guideHelp.stdout, /^# Agent hooks/m);
  assert.match(helpHelp.stdout, /--guides\s+List guides only/);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown help topic: nope/);
  assert.match(unknown.stderr, /sfd help -a/);
  assert.equal(unknown.stdout, "");
  assert.equal(existsSync(join(runtime, "sfd.sock")), false);
  assert.equal(existsSync(join(runtime, "sfd.pid")), false);
});

test("agent setup help shows project instructions without an org or npx", () => {
  const manual = sfd(["help", "agents", "install"]);
  const short = sfd(["agents", "install", "--help"]);
  for (const result of [manual, short]) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: sfd agents install \[--agent <id>\] \[--yes\]/);
    assert.doesNotMatch(result.stdout, /--target-org|--json/);
  }
  assert.match(manual.stdout, /sfdx-project\.json/);
  assert.match(manual.stdout, /\.agents\/skills\/sfd\/SKILL\.md/);
});

test("discover manual and short help list the supported flags in their usage", () => {
  const manual = sfd(["help", "discover"]);
  const short = sfd(["discover", "--help"]);
  const alias = sfd(["discover", "-h"]);
  for (const result of [manual, short, alias]) {
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }

  const usage = "sfd discover [--since 30d] [--agent claude|codex|gemini]… [--project <path>] [--top 10] [--all] [--json] [-h|--help]";
  assert.equal(manual.stdout.split("\n")[0], `Usage: ${usage} [options]`);
  assert.doesNotMatch(manual.stdout, /-o, --target-org/);
  assert.equal(short.stdout.trim(), usage);
  assert.equal(alias.stdout, short.stdout);
});

test("command help is specific for every registered command", async () => {
  const commandResults = await Promise.all(COMMANDS.map(async (entry) => {
    const args = [...entry.name.split(" "), "--help"];
    return { entry, result: await sfdAsync(args) };
  }));
  const noOrgNames = ["org list", "agents-snippet", "start", "stop", "status", "reload"];
  const noOrgResults = await Promise.all(noOrgNames.map(async (name) => ({ name, result: await sfdAsync([...name.split(" "), "--help"]) })));
  const noJsonNames = ["agents-snippet", "start", "stop", "reload"];
  const noJsonResults = await Promise.all(noJsonNames.map(async (name) => ({ name, result: await sfdAsync([name, "--help"]) })));
  const hasJsonNames = ["query", "org list", "status"];
  const hasJsonResults = await Promise.all(hasJsonNames.map(async (name) => ({ name, result: await sfdAsync([...name.split(" "), "--help"]) })));
  const [queryOrg, all, unknown] = await Promise.all([
    sfdAsync(["query", "--help"]),
    sfdAsync(["--help"]),
    sfdAsync(["bogus", "--help"])
  ]);

  for (const { entry, result } of commandResults) {
    assert.equal(result.status, 0, `${entry.name}: ${result.stderr}`);
    assert.equal(result.stderr, "", entry.name);
    if (entry.name === "hook") {
      assert.match(result.stdout, /Usage: sfd hook/);
    } else if (entry.name === "discover") {
      assert.match(result.stdout, /sfd discover/);
    } else {
      assert.ok(result.stdout.startsWith(`Usage: sfd ${entry.name}`), `${entry.name}: ${result.stdout}`);
      assert.ok(result.stdout.includes(entry.summary.split("\n")[0]), entry.name);
    }
  }
  for (const { name, result } of noOrgResults) {
    assert.doesNotMatch(result.stdout, /-o, --target-org/, name);
  }
  for (const { name, result } of noJsonResults) {
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /--json/, name);
    assert.match(result.stdout, /-h, --help/, name);
  }
  for (const { name, result } of hasJsonResults) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--json/, name);
  }
  assert.match(queryOrg.stdout, /-o, --target-org/);
  assert.equal(all.status, 0);
  assert.match(all.stdout, /--version\s+Print the sfd version/);
  for (const { name } of COMMANDS) assert.ok(all.stdout.includes(name), name);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown command: bogus/);
  assert.match(unknown.stderr, /Run sfd --help/);
  assert.equal(unknown.stdout, "");
});


test("invalid synchronous selectors fail before org resolution or daemon startup", async () => {
  const noOrg = { ...env, SF_TARGET_ORG: "" };
  const selectorCases = [["-s", "S", "-n", "A"], ["-n", "A", "-n", "B"], ["-n", "A,B"], ["-t", "A.x", "-t", "B.y"],
    ["-t", "ns.A.x", "-t", "ns.B.y"], ["-n", "A", "-t", "B.x"], ["-l", "RunLocalTests", "-n", "A"], ["-l", "RunAllTestsInOrg"],
    ["-n", "A", "-s", ","], ["-n", "A", "--test-level="], []];
  const results = await Promise.all(selectorCases.map(selectors => sfdAsync(["test", "-y", ...selectors], { env: noOrg })));
  for (const result of results) {
    assert.equal(result.status, 2, JSON.stringify(result));
    assert.match(result.stderr, /Synchronous/);
    assert.equal(result.stdout, "");
  }
  assert.equal(existsSync(join(runtime, "sfd.pid")), false);
});

test("the shared option table and command flags agree", () => {
  const allowed = new Set([...COMMON_FLAGS, ...COMMANDS.flatMap(entry => entry.flags ?? [])]);
  assert.deepEqual(allowed, new Set(Object.keys(SHARED_OPTIONS)));
});

test("unsupported preview flags fail before any daemon starts", () => {
  for (const [command, selector, flag] of [
    ["deploy", "-d", "--plan"], ["retrieve", "-d", "--check-only"], ["apex", "-f", "--check-only"]
  ]) {
    const result = sfd([command, selector, "x", flag]);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes(`${command} does not accept ${flag}`));
    assert.equal(existsSync(join(runtime, "sfd.pid")), false);
  }
});

test("auto-starts the daemon and runs a query against the resolved org", () => {
  const r = sfd(["query", "SELECT Id FROM Account"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).records, [{ org: "stub-org", q: "SELECT Id FROM Account" }]);
  assert.equal(r.stdout, JSON.stringify({ totalSize: 1, done: true, records: [{ org: "stub-org", q: "SELECT Id FROM Account" }] }, null, 2) + "\n");
  assert.equal(r.stderr, "");
  assert.match(sfd(["status"]).stdout, /running/);
});

test("apex reads stdin and exits 1 on a compile error", () => {
  const ok = sfd(["apex", "-o", "other"], "System.debug('hi');");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "OK\n[1] hi\n");
  const bad = sfd(["apex"], "bad code");
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /COMPILE ERROR/);
});

test("handler errors exit 1 and usage errors exit 2", () => {
  const failed = sfd(["test", "-n", "FooTest"]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /ConnectionError: org unreachable/);
  assert.equal(sfd(["frobnicate"]).status, 2);
  assert.equal(sfd(["query", "--no-such-flag"]).status, 2);
});

test("stop shuts the daemon down", () => {
  assert.equal(sfd(["stop"]).status, 0);
  for (let i = 0; i < 50 && !/not running/.test(sfd(["status"]).stdout); i++) spawnSync("sleep", ["0.05"]);
  assert.match(sfd(["status"]).stdout, /not running/);
});

test("unreadable Apex and REST body files are usage errors with their paths", () => {
  const missing = join(runtime, "missing.apex");
  for (const args of [["apex", "-f", missing], ["apex", missing], ["rest", "/limits", "--body", `@${missing}`]]) {
    const result = sfd(args);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes(missing));
    assert.doesNotMatch(result.stderr, /daemon error/);
  }
});

test("deploy splits comma-separated and repeated source directories before resolving", () => {
  const project = join(runtime, "project");
  mkdirSync(project);
  for (const name of ["one", "two", "three"]) mkdirSync(join(project, name));
  writeFileSync(join(project, "sfdx-project.json"), "{}");
  const result = spawnSync(process.execPath, [bin, "deploy", "-d", "one,two", "-d", "three", "--check-only", "--json"], { cwd: project, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).result.sourcePaths, ["one", "two", "three"].map(name => join(project, name)));
  assert.equal(JSON.parse(result.stdout).result.checkOnly, true);
});


test("retrieve and tracking pass selectors and filters and preserve exit codes in text and JSON", async () => {
  const project = join(runtime, "retrieve-project");
  mkdirSync(project);
  for (const name of ["one", "two"]) mkdirSync(join(project, name));
  writeFileSync(join(project, "sfdx-project.json"), "{}");
  writeFileSync(join(project, "package.xml"), "<Package/>");
  const run = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd: project, env });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", status => resolve({ status, stdout, stderr }));
  });
  // Warm up the daemon once, then run the independent CLI invocations concurrently
  // so their process startups overlap while every command still exercises its real exit path.
  const paths = await run(["retrieve", "-d", "one,two", "-w", "2", "--json"]);
  assert.equal(paths.status, 0, paths.stderr);
  assert.deepEqual(JSON.parse(paths.stdout).result.sourcePaths, ["one", "two"].map(name => join(project, name)));
  assert.equal(JSON.parse(paths.stdout).result.waitMinutes, 2);
  const manifest = run(["retrieve", "-x", "package.xml", "--json"]);
  const metadata = run(["retrieve", "-m", "ApexClass:Foo,ApexClass:Bar", "--json"]);
  const bare = run(["retrieve"]);
  const cases = [[], ["--json"]].map(json => ({
    json,
    conflict: run(["retrieve", "-o", "conflict", ...json]),
    ignored: run(["retrieve", "-o", "conflict", "--ignore-conflicts", ...json]),
    untracked: ["retrieve", "tracking"].map(cmd => run([cmd, "-o", "untracked", ...json]))
  }));
  const noChanges = run(["tracking"]);
  const filters = run(["tracking", "--remote", "--conflicts", "--json"]);
  const invalidArgs = [["retrieve", "-d", "missing"], ["retrieve", "-x", "missing"], ["retrieve", "-d", "one", "-m", "ApexClass"],
    ["retrieve", "-x", "package.xml", "-m", "ApexClass"], ["retrieve", "-w", "0"], ["tracking", "--local", "--remote"]];
  const invalid = invalidArgs.map(args => run(args));
  const [manifestResult, metadataResult, bareResult] = await Promise.all([manifest, metadata, bare]);
  assert.equal(manifestResult.status, 0, manifestResult.stderr);
  assert.equal(JSON.parse(manifestResult.stdout).result.manifest, join(project, "package.xml"));
  assert.equal(metadataResult.status, 0, metadataResult.stderr);
  assert.deepEqual(JSON.parse(metadataResult.stdout).result.metadata, ["ApexClass:Foo", "ApexClass:Bar"]);
  assert.equal(bareResult.status, 0);
  for (const { json, conflict: pendingConflict, ignored: pendingIgnored, untracked: pendingUntracked } of cases) {
    const conflict = await pendingConflict;
    assert.equal(conflict.status, 1, conflict.stderr);
    assert.match(conflict.stdout, json.length ? /"success": false/ : /CONFLICTS/);
    assert.equal((await pendingIgnored).status, 0);
    for (const untracked of await Promise.all(pendingUntracked)) {
      assert.equal(untracked.status, 2, untracked.stderr);
      assert.match(json.length ? untracked.stdout : untracked.stderr, /source tracking/);
    }
  }
  assert.equal((await noChanges).stdout, "No changes.\n");
  const filtersResult = await filters;
  assert.equal(filtersResult.status, 0, filtersResult.stderr);
  const invalidResults = await Promise.all(invalid);
  for (const [index, { status }] of invalidResults.entries()) {
    assert.equal(status, 2, invalidArgs[index].join(" "));
  }
});


test("logs renders lists, notices, filtered/raw/JSON bodies and validates arguments", async () => {
  const listRun = sfdAsync(["logs", "--count", "2", "--user", "agent"]);
  const noTraceRun = sfdAsync(["logs", "--no-trace", "--limit", "3", "--json"]);
  const filteredRun = sfdAsync(["logs", "get", "latest", "--no-trace"]);
  const fullRun = sfdAsync(["logs", "get", "07L000000000001", "--full"]);
  const jsonRun = sfdAsync(["logs", "get", "latest", "--json"]);
  const invalidArgs = [["logs", "get"], ["logs", "other"], ["logs", "get", "latest", "extra"], ["logs", "--count", "0"], ["logs", "--count", "2.5"]];
  const invalidRuns = invalidArgs.map(args => sfdAsync(args));
  const testsRun = sfdAsync(["test", "-n", "FooTest", "--logs", "--no-trace"]);
  const testJsonRun = sfdAsync(["test", "--logs", "--no-trace", "--json"]);
  const list = await listRun;
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout, "07L000000000001 2026-10-22 14:02:11 test Success 2.0 KB 30ms\n");
  assert.match(list.stderr, /sfd: enabled debug logging for agent until .*TraceFlag 7tf/);
  const noTrace = await noTraceRun;
  assert.equal(noTrace.status, 0, noTrace.stderr);
  assert.equal(noTrace.stderr, "");
  assert.equal(JSON.parse(noTrace.stdout).result.noTrace, true);
  assert.equal(JSON.parse(noTrace.stdout).result.count, 3);
  const filtered = await filteredRun;
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.equal(filtered.stdout, "test Failed 30ms 2.0 KB\n[1] hello\n");
  const full = await fullRun;
  assert.equal(full.status, 0, full.stderr);
  assert.equal(full.stdout, "x|EXECUTION_STARTED\nx|USER_DEBUG|[1]|DEBUG|hello\n");
  const json = await jsonRun;
  assert.equal(json.status, 0, json.stderr);
  assert.match(JSON.parse(json.stdout).result.body, /EXECUTION_STARTED/);
  for (const [index, args] of invalidArgs.entries()) {
    assert.equal((await invalidRuns[index]).status, 2, args.join(" "));
  }
  const tests = await testsRun;
  assert.equal(tests.status, 1, tests.stderr);
  assert.match(tests.stdout, /Logs:\n  07L000000000001\n    test Failed.*\n    \[1\] hello/);
  const testJson = await testJsonRun;
  assert.equal(testJson.status, 1);
  assert.equal(JSON.parse(testJson.stdout).result.noTrace, true);
});


test("a partial-coverage notice does not claim debug logging was enabled", () => {
  const result = sfd(["logs", "--user", "scheduled"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "sfd: Partial debug log coverage: scheduled.\n");
});

test("TraceFlag notices survive a subsequent log error in text and JSON", () => {
  for (const flags of [[], ["--json"]]) {
    const result = sfd(["logs", "get", "missing", ...flags]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /enabled debug logging for agent/);
    if (flags.length) assert.equal(JSON.parse(result.stdout).trace.id, "7tf");
    else assert.match(result.stderr, /No debug logs found/);
  }
});


test("query applies the default limit and permits opting out", () => {
  for (const [flags, expected] of [[[], DEFAULT_QUERY_LIMIT], [["--no-limit"], null], [["--limit", "5"], 5], [["--sf-json"], null]]) {
    const result = sfd(["query", "inspect-limit", ...flags]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal((output.result ?? output).records[0].limit, expected);
  }
  const conflict = sfd(["query", "rows", "--limit", "5", "--no-limit"]);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /Use either --limit or --no-limit/);
  const defaultResult = sfd(["query", "rows", "--csv"]);
  assert.equal(defaultResult.status, 0, defaultResult.stderr);
  assert.match(defaultResult.stderr, /use --no-limit for all rows, or narrow the query/);
  const json = sfd(["query", "rows", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).result.truncated, true);
});

test("query CSV and truncation trailers respect stdout, stderr and JSON modes", async () => {
  const trailer = "… 5,011 more rows not shown (totalSize 5,012); raise --limit or narrow the query\n";
  const csvRun = sfdAsync(["query", "rows", "--csv", "--limit", "1"]);
  const uncappedRun = sfdAsync(["query", "rows", "--csv", "--no-limit"]);
  const textRun = sfdAsync(["query", "rows", "--limit", "1"]);
  const jsonRun = sfdAsync(["query", "rows", "--limit", "1", "--csv", "--json"]);
  const emptyRun = sfdAsync(["query", "empty", "--csv"]);
  const limits = ["0", "abc", "-1", "1.5", "Infinity", "9007199254740992"];
  const limitRuns = limits.map(limit => sfdAsync(["query", "rows", `--limit=${limit}`]));
  const csv = await csvRun;
  assert.equal(csv.status, 0, csv.stderr);
  assert.equal(csv.stdout, "Name,Owner.Name\nA,User\n");
  assert.equal(csv.stderr, trailer);
  const uncapped = await uncappedRun;
  assert.equal(uncapped.status, 0, uncapped.stderr);
  assert.equal(uncapped.stdout, "Name,Owner.Name\nA,User\nB,\n");
  assert.equal(uncapped.stderr, "");
  const text = await textRun;
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.endsWith("\n" + trailer));
  assert.equal(JSON.parse(text.stdout.slice(0, -trailer.length)).records.length, 1);
  assert.equal(text.stderr, "");
  const json = await jsonRun;
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).result.truncated, true);
  assert.equal(JSON.parse(json.stdout).result.records.length, 1);
  assert.equal(json.stderr, "");
  const empty = await emptyRun;
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "");
  for (const [index, limit] of limits.entries()) {
    const result = await limitRuns[index];
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /--limit must be a positive integer/);
    assert.equal(result.stdout, "");
  }
});

test("org list dispatches without a target org, renders text and returns the public JSON shape", () => {
  const list = sfd(["org", "list"]);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /\*  dev user Org/);
  const json = sfd(["org", "list", "--all", "--status", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { orgs: [{ alias: "all", username: "user", type: "Org", isDefault: true, status: "Connected" }] });
  for (const args of [["-o", "x"], ["extra"]]) assert.equal(sfd(["org", "list", ...args]).status, 2);
  const display = sfd(["org", "-o", "other", "--json"]);
  assert.equal(display.status, 0, display.stderr);
  assert.equal(JSON.parse(display.stdout).result.alias, "other");
});

test("metadata CLI renders types, members and details and passes selectors", async () => {
  const typesRun = sfdAsync(["list-metadata-types"]);
  const typesJsonRun = sfdAsync(["list-metadata-types", "--json"]);
  const flowRun = sfdAsync(["list-metadata", "-m", "Flow"]);
  const detailsRun = sfdAsync(["list-metadata", "-m", "Flow", "--details"]);
  const multipleRun = sfdAsync(["list-metadata", "-m", "Flow,Layout", "-m", "ApexClass", "-o", "other", "--json"]);
  const folderRun = sfdAsync(["list-metadata", "-m", "Report", "--folder", "Public"]);
  const invalidArgs = [["list-metadata"], ["list-metadata", "-m", ","], ["list-metadata", "-m", "Report,Dashboard", "--folder", "x"]];
  const invalidRuns = invalidArgs.map(args => sfdAsync(args));
  const badModes = [[], ["--json"]];
  const badRuns = badModes.map(json => sfdAsync(["list-metadata", "-m", "ApexClas", ...json]));
  const types = await typesRun;
  assert.equal(types.status, 0, types.stderr);
  assert.equal(types.stdout, "1 metadata types (API v67.0)\nApexClass\n");
  assert.equal(JSON.parse((await typesJsonRun).stdout).result.cached, true);
  assert.equal((await flowRun).stdout, "Name\n");
  assert.equal((await detailsRun).stdout, "Name  unmanaged\n");
  const multiple = await multipleRun;
  assert.equal(multiple.status, 0, multiple.stderr);
  assert.deepEqual(JSON.parse(multiple.stdout).result.types, ["Flow", "Layout", "ApexClass"]);
  assert.equal(JSON.parse(multiple.stdout).result.org, "other");
  const folder = await folderRun;
  assert.equal(folder.status, 0, folder.stderr);
  assert.equal(folder.stdout, "Public/Name\n");
  for (const [index, args] of invalidArgs.entries()) {
    assert.equal((await invalidRuns[index]).status, 2);
  }
  for (const [index, json] of badModes.entries()) {
    const bad = await badRuns[index];
    assert.equal(bad.status, 2);
    assert.match(json.length ? bad.stdout : bad.stderr, /Did you mean ApexClass/);
  }
});

test('--sf-json prints envelopes without stderr and validates combinations', async () => {
  const envelopeCases = [['query', 'q'], ['describe', 'Account'], ['org'], ['org', 'list']];
  const envelopeRuns = envelopeCases.map(args => sfdAsync([...args, '--sf-json']));
  const queryRun = sfdAsync(['query', 'q', '--sf-json']);
  const describeRun = sfdAsync(['describe', 'Account', '--sf-json']);
  const queryErrorRun = sfdAsync(['query', 'bad', '--sf-json']);
  const badRun = sfdAsync(['apex', '--sf-json'], { input: 'bad code' });
  const invalidCases = [['query', 'q', '--csv'], ['query', 'q', '--json'], ['query', 'q', '--limit', '1'], ['status'], ['test'], ['query'], ['hook', 'check', 'sf org display'], ['discover']];
  const invalidRuns = invalidCases.map(args => sfdAsync([...args, '--sf-json']));
  for (const [index, args] of envelopeCases.entries()) {
    const result = await envelopeRuns[index];
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.status, 0);
    assert.ok(Array.isArray(envelope.warnings));
    assert.equal(result.stderr, '');
  }
  const query = JSON.parse((await queryRun).stdout);
  assert.deepEqual(query.result.records[0].attributes, { type: 'Account' });
  assert.deepEqual(query.warnings, []);
  assert.equal(JSON.parse((await describeRun).stdout).result.full, true);
  const queryError = await queryErrorRun;
  assert.equal(queryError.status, 1);
  assert.equal(queryError.stderr, '');
  assert.deepEqual(JSON.parse(queryError.stdout), { name: 'INVALID_FIELD', message: 'Invalid field', exitCode: 1, context: 'DataSoqlQueryCommand', data: { message: 'Invalid field', errorCode: 'INVALID_FIELD' }, warnings: [], code: '1', status: 1, commandName: 'DataSoqlQueryCommand' });
  const bad = await badRun;
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).name, 'executeCompileFailure');
  assert.equal(bad.stderr, '');
  for (const [index, args] of invalidCases.entries()) {
    const result = await invalidRuns[index];
    assert.equal(result.status, 2, result.stdout);
    assert.equal(JSON.parse(result.stdout).exitCode, 2);
    assert.equal(result.stderr, '');
  }
});

test('--sf-json daemon failure remains JSON with exit 3', async () => {
  const { createServer } = await import('node:net');
  const { spawn } = await import('node:child_process');
  const { paths } = await import('../src/paths.mjs');
  const {
    PIPE_AUTH_VERSION,
    formatServerHello,
    generateNonce,
    generatePipeSecret,
    parseClientHello,
    randomPipeName,
    verifyClientProof,
    writePipeEndpoint
  } = await import('../src/pipe-auth.mjs');
  const dir = join(runtime, 'bad-response');
  mkdirSync(dir);
  const testEnv = { ...env, SFD_RUNTIME_DIR: dir };
  const p = paths(testEnv);
  const secret = p.pipeFile ? generatePipeSecret() : undefined;
  const target = p.pipeFile ? randomPipeName() : p.socket;
  const server = createServer(socket => {
    if (!secret) {
      socket.once('data', () => socket.end('invalid JSON'));
      return;
    }
    socket.setEncoding('utf8');
    let buf = '';
    let phase = 'hello';
    let clientNonce;
    let serverNonce;
    const onData = chunk => {
      buf += chunk;
      while (phase !== 'done') {
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (phase === 'hello') {
          clientNonce = parseClientHello(line);
          serverNonce = generateNonce();
          socket.write(formatServerHello(secret, clientNonce, serverNonce));
          phase = 'proof';
        } else if (phase === 'proof') {
          assert.ok(verifyClientProof(line, secret, clientNonce, serverNonce));
          phase = 'request';
        } else {
          phase = 'done';
          socket.off('data', onData);
          socket.end('invalid JSON');
        }
      }
    };
    socket.on('data', onData);
  });
  await new Promise(resolve => server.listen(target, resolve));
  if (p.pipeFile && secret) writePipeEndpoint(p.pipeFile, { v: PIPE_AUTH_VERSION, pipe: target, secret });
  try {
    const child = spawn(process.execPath, [bin, 'query', 'q', '--sf-json'], { env: testEnv });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const status = await new Promise(resolve => child.on('close', resolve));
    assert.equal(status, 3, stderr);
    const envelope = JSON.parse(stdout);
    assert.equal(envelope.exitCode, 3);
    assert.match(envelope.message, /Bad response from sfd/);
    assert.equal(stderr, '');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('--sf-json failed server proof remains JSON with exit 3', { skip: process.platform !== 'win32' }, async () => {
  const { createServer } = await import('node:net');
  const { spawn } = await import('node:child_process');
  const { paths } = await import('../src/paths.mjs');
  const { PIPE_AUTH_VERSION, generatePipeSecret, randomPipeName, writePipeEndpoint } = await import('../src/pipe-auth.mjs');
  const dir = join(runtime, 'bad-proof');
  mkdirSync(dir);
  const testEnv = { ...env, SFD_RUNTIME_DIR: dir };
  const p = paths(testEnv);
  const target = randomPipeName();
  const server = createServer(socket => socket.once('data', () => socket.end('invalid JSON')));
  await new Promise(resolve => server.listen(target, resolve));
  writePipeEndpoint(p.pipeFile, { v: PIPE_AUTH_VERSION, pipe: target, secret: generatePipeSecret() });
  try {
    const child = spawn(process.execPath, [bin, 'query', 'q', '--sf-json'], { env: testEnv });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const status = await new Promise(resolve => child.on('close', resolve));
    assert.equal(status, 3, stderr);
    const envelope = JSON.parse(stdout);
    assert.equal(envelope.exitCode, 3);
    assert.match(envelope.message, /authentication failed/i);
    assert.equal(stderr, '');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('start, status and daemon log report the active endpoint', async t => {
  const { paths } = await import('../src/paths.mjs');
  const { readPipeEndpoint } = await import('../src/pipe-auth.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'sfd-active-endpoint-'));
  const local = { ...env, SFD_RUNTIME_DIR: dir };
  const runLocal = args => spawnSync(process.execPath, [bin, ...args], { env: local, encoding: 'utf8' });
  t.after(() => {
    runLocal(['stop']);
    rmSync(dir, { recursive: true, force: true });
  });
  const started = runLocal(['start']);
  assert.equal(started.status, 0, started.stderr);
  const p = paths(local);
  const expected = p.pipeFile ? readPipeEndpoint(p.pipeFile).pipe : p.socket;
  assert.equal(started.stdout.trim(), `sfd started (${expected})`);
  const status = runLocal(['status', '--json']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).socket, expected);
  const logText = readFileSync(p.log, 'utf8');
  const logRecords = logText.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(logRecords.some(r => typeof r.msg === 'string' && r.msg.includes(`listening on ${expected}`)), logText);
  if (p.legacySocket) {
    assert.match(expected, /^\\\\\.\\pipe\\sfd-[0-9a-f]{32}$/);
    assert.notEqual(expected, p.legacySocket);
    assert.ok(!started.stdout.includes(p.legacySocket));
    assert.ok(!logRecords.some(r => typeof r.msg === 'string' && r.msg.includes(`listening on ${p.legacySocket}`)));
  }
});

test('simultaneous independent daemon starts elect a single daemon', async t => {
  const daemonEntry = fileURLToPath(new URL('../src/daemon.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'sfd-race-start-'));
  const local = { ...env, SFD_RUNTIME_DIR: dir };
  const d1 = spawn(process.execPath, [daemonEntry], { env: local, stdio: 'ignore' });
  const d2 = spawn(process.execPath, [daemonEntry], { env: local, stdio: 'ignore' });
  t.after(() => {
    d1.kill('SIGKILL');
    d2.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  const exited = [];
  const waitExit = child => new Promise(resolve => child.once('exit', code => { exited.push({ pid: child.pid, code }); resolve(); }));
  const p1 = waitExit(d1);
  const p2 = waitExit(d2);
  // One of the two must exit cleanly as AlreadyRunning.
  await Promise.race([p1, p2]);
  assert.equal(exited.length, 1);
  assert.equal(exited[0].code, 0);
  const winnerPid = exited[0].pid === d1.pid ? d2.pid : d1.pid;
  const pidFile = join(dir, 'sfd.pid');
  assert.ok(await waitFor(() => existsSync(pidFile)), 'daemon pid file did not appear');
  assert.equal(Number(readFileSync(pidFile, 'utf8')), winnerPid);
  assert.equal(existsSync(join(dir, 'sfd.lock')), false);
  const status = spawnSync(process.execPath, [bin, 'status', '--json'], { env: local, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).pid, winnerPid);
  assert.equal(spawnSync(process.execPath, [bin, 'stop'], { env: local, encoding: 'utf8' }).status, 0);
  await Promise.all([p1, p2]);
  const logText = readFileSync(join(dir, 'sfd.log'), 'utf8');
  assert.match(logText, /another sfd daemon is already running; exiting/);
});

test('concurrent independent processes recover a stale lock atomically', async t => {
  const { readPipeEndpoint } = await import('../src/pipe-auth.mjs');
  const { send } = await import('../src/client.mjs');
  const serverUrl = new URL('../src/server.mjs', import.meta.url).href;
  const pathsUrl = new URL('../src/paths.mjs', import.meta.url).href;
  const workerCode = `
    import { join } from 'node:path';
    import { startServer, AlreadyRunning } from ${JSON.stringify(serverUrl)};
    import { socketPath } from ${JSON.stringify(pathsUrl)};
    const dir = process.env.SFD_LOCK_TEST_DIR;
    const pipeFile = join(dir, 'sfd.pipe.json');
    const sock = process.platform === 'win32' ? socketPath(dir) : join(dir, \`s-\${process.pid}.sock\`);
    try {
      const srv = await startServer({ socket: sock, pipeFile, version: '1', handlers: { ping: async () => process.pid } });
      process.stdout.write(JSON.stringify({ status: 'won', pid: process.pid, socket: srv.socket }) + '\\n');
      process.stdin.resume();
      process.stdin.once('end', () => { srv.drain('test'); process.exit(0); });
    } catch (e) {
      if (e instanceof AlreadyRunning) {
        process.stdout.write(JSON.stringify({ status: 'already-running', pid: process.pid }) + '\\n');
        process.exit(0);
      }
      process.stderr.write(String(e?.stack ?? e) + '\\n');
      process.exit(1);
    }
  `;

  for (let round = 0; round < 3; round++) {
    const dir = mkdtempSync(join(tmpdir(), `sfd-stale-race-${round}-`));
    // Seed a dead-PID lock file before launching four independent processes together.
    writeFileSync(join(dir, 'sfd.lock'), JSON.stringify({ pid: 999999999, token: `dead-${round}`, startedAt: Date.now() - 60_000 }));
    const procs = Array.from({ length: 4 }, () => spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
      env: { ...process.env, SFD_LOCK_TEST_DIR: dir },
      stdio: ['pipe', 'pipe', 'pipe']
    }));
    const results = [];
    const waits = procs.map(child => new Promise(resolve => {
      let stdout = '', stderr = '', recorded = false;
      child.stdout.on('data', chunk => {
        stdout += chunk;
        const nl = stdout.indexOf('\n');
        if (!recorded && nl >= 0) {
          recorded = true;
          results.push({ child, msg: JSON.parse(stdout.slice(0, nl)), stderr });
          resolve();
        }
      });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.once('exit', code => {
        if (!recorded) {
          recorded = true;
          results.push({ child, code, stdout, stderr });
          resolve();
        }
      });
    }));
    try {
      await Promise.all(waits);
      const winners = results.filter(r => r.msg?.status === 'won');
      const losers = results.filter(r => r.msg?.status === 'already-running');
      assert.equal(winners.length, 1, JSON.stringify(results.map(r => ({ msg: r.msg, code: r.code, stderr: r.stderr }))));
      assert.equal(losers.length, 3, JSON.stringify(results.map(r => ({ msg: r.msg, code: r.code, stderr: r.stderr }))));
      assert.deepEqual(readdirSync(dir).filter(f => f.startsWith('sfd.lock')), []);
      const ep = readPipeEndpoint(join(dir, 'sfd.pipe.json'), { allowUnix: process.platform !== 'win32', checkAcl: false });
      assert.equal(ep.pipe, winners[0].msg.socket);
      const res = await send(ep.pipe, { op: 'ping', v: '1' }, 2_000, undefined, { secret: ep.secret });
      assert.deepEqual(res, { status: 0, result: winners[0].msg.pid });
    } finally {
      for (const p of procs) {
        try { p.stdin.end(); } catch {}
      }
      await Promise.all(procs.map(p => p.exitCode !== null ? Promise.resolve() : new Promise(r => {
        const timer = setTimeout(() => { p.kill('SIGKILL'); r(); }, 2_000);
        p.once('exit', () => { clearTimeout(timer); r(); });
      })));
      rmSync(dir, { recursive: true, force: true });
    }
  }
});


test("synchronous flags and selectors reach the daemon and preserve test exit codes", () => {
  assert.match(sfd(["test", "--help"]).stdout, /-y\/--synchronous/);
  for (const selectors of [["-n", "A"], ["-n", "A", "-n", "A"], ["-n", "A", "-t", "A.one"], ["-t", "ns.A.one,ns.A.two"]]) {
    const result = sfd(["test", "--synchronous", ...selectors, "-l", "RunSpecifiedTests", "-w", "2", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const { result: payload } = JSON.parse(result.stdout);
    assert.equal(payload.synchronous, true);
    assert.equal(payload.waitMinutes, 2);
    assert.equal(payload.testLevel, "RunSpecifiedTests");
  }
  const passed = sfd(["test", "-y", "-n", "A"]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.stdout, "Tests Passed on stub-org: 1 ran, 1 passed, 0 failed in 12 ms\n");
  for (const json of [[], ["--json"]]) {
    const failed = sfd(["test", "-y", "-t", "A.one", "--logs", ...json]);
    assert.equal(failed.status, 1, failed.stderr);
  }
});


test("plugin CLI runs operations, previews and applies plans, reads files and stdin", async () => {
  const run = (args, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", status => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
  // Warm up the daemon once, then overlap the independent CLI invocations so their
  // process startups run concurrently while every command still exercises its real path.
  const first = await run(["op", "echo.say", "--options-json", '{"text":"hi"}', "--json"]);
  assert.equal(first.status, 0, first.stderr);
  const envelope = JSON.parse(first.stdout); assert.equal(envelope.ok, true); assert.equal(envelope.data.text, "hi");
  const file = join(runtime, "options.json"); writeFileSync(file, '{"text":"file"}');
  const samePid = run(["op", "echo.say", "--json"]);
  const fromFile = run(["op", "echo.say", "--options-json", `@${file}`]);
  const fromStdin = run(["op", "echo.say", "--options-json", "-"], '{"text":"stdin"}');
  const writePlan = run(["op", "echo.write", "--plan"]);
  const readBeforeApply = run(["op", "echo.say"]);
  // The apply must observe the read's applied=0 before incrementing the plugin counter.
  const writeApply = readBeforeApply.then(() => run(["op", "echo.write"]));
  const overreach = run(["op", "echo.overreach"]);
  const invalidPlan = run(["op", "echo.say", "--plan"]);
  const invalidOptions = run(["op", "echo.say", "--options-json", "bad"]);
  const invalidFlag = run(["op", "echo.say", "--csv"]);
  const unknownResult = run(["op", "echo.sa"]);
  const listResult = run(["plugin", "list", "--json"]);
  const progress = run(["op", "echo.slow"]);
  const quiet = run(["op", "echo.slow", "--quiet"]);
  const whoami = run(["op", "echo.whoami", "-o", "alias"]);
  const [pidResult, fileResult, stdinResult, planResult, beforeApplyResult, appliedResult, overreachResult,
    invalidPlanResult, invalidOptionsResult, invalidFlagResult, unknown, list, slow, quietSlow, whoamiResult] = await Promise.all([
    samePid, fromFile, fromStdin, writePlan, readBeforeApply, writeApply, overreach, invalidPlan, invalidOptions,
    invalidFlag, unknownResult, listResult, progress, quiet, whoami
  ]);
  assert.equal(JSON.parse(pidResult.stdout).data.pid, envelope.data.pid);
  assert.equal(JSON.parse(fileResult.stdout).text, "file");
  assert.equal(JSON.parse(stdinResult.stdout).text, "stdin");
  assert.equal(JSON.parse(planResult.stdout).summary, "echo write");
  assert.equal(JSON.parse(beforeApplyResult.stdout).applied, 0);
  assert.equal(JSON.parse(appliedResult.stdout).applied, 1);
  assert.equal(overreachResult.status, 1);
  assert.equal(invalidPlanResult.status, 2);
  assert.equal(invalidOptionsResult.status, 2);
  assert.equal(invalidFlagResult.status, 2); assert.match(invalidFlagResult.stderr, /does not accept --csv/);
  assert.equal(unknown.status, 1); assert.match(unknown.stderr, /echo.say/);
  assert.equal(list.status, 0, list.stderr);
  assert.ok(JSON.parse(list.stdout).some(p => p.name === "sfd-plugin-echo" && p.rss > 0));
  assert.match(slow.stderr, /progress: wait/);
  assert.equal(quietSlow.stderr, "");
  assert.equal(JSON.parse(whoamiResult.stdout).username, "alias@example.com");
});


test("plugin command dispatch, help, hook, snippet and generator", () => {
  const result = sfd(["echo", "say", "--text", "hi"]);
  assert.equal(result.status, 0, JSON.stringify(result));
  assert.equal(JSON.parse(result.stdout).text, "hi");
  const json = sfd(["echo", "say", "--text", "hi", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).data.text, "hi");
  for (const args of [["echo", "say", "--help"], ["help", "echo", "say"]]) {
    const help = sfd(args); assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--text.*required/);
  }
  assert.equal(sfd(["echo", "say"]).status, 2);
  assert.equal(sfd(["echo", "say", "--text", "hi", "--unknown"]).status, 2);
  assert.match(sfd(["agents-snippet"]).stdout, /sfd echo say/);
  const hook = sfd(["hook", "check", "sf echo say --text hi"]);
  assert.equal(hook.status, 0, hook.stderr);
  assert.match(hook.stdout, /sfd echo say/);
  const generated = sfd(["plugin", "init", env.SFD_PLUGIN_PATHS, "--ops", "echo.say"]);
  assert.equal(generated.status, 0, generated.stderr);
  assert.equal(JSON.parse(generated.stdout).apiVersion, 0);
  assert.match(generated.stderr, /review:/);
});

test("approval errors preserve exit 4, stderr, JSON and sf envelopes through daemon IPC", () => {
  const args = ["apex", "-o", "policy-prod"];
  const body = "System.debug('policy');";
  const first = sfd([...args, "--json"], body);
  assert.equal(first.status, 4, first.stderr);
  const response = JSON.parse(first.stdout);
  assert.equal(response.status, 4);
  assert.equal(response.approvalRequired.effect, "org-write");
  assert.equal(response.approvalRequired.orgType, "production");
  const hash = response.approvalRequired.hash;
  assert.match(hash, /^[a-f0-9]{12}$/);
  const text = sfd(args, body);
  assert.equal(text.status, 4);
  assert.match(text.stderr, /approval required: org-write on production/);
  assert.match(text.stderr, /plan:/);
  assert.ok(text.stderr.includes(`--confirm ${hash}`));
  const sf = sfd([...args, "--sf-json"], body);
  assert.equal(sf.status, 4);
  assert.equal(JSON.parse(sf.stdout).name, "ApprovalRequired");
  assert.equal(JSON.parse(sf.stdout).exitCode, 4);
  assert.equal(sf.stderr, "");
  assert.equal(sfd([...args, "--confirm", hash], body).status, 0);
  assert.equal(sfd([...args, "--confirm", hash], body).status, 4);
  const denied = sfd(["apex", "-o", "policy-deny", "--confirm", hash, "--json"], body);
  assert.equal(denied.status, 4);
  assert.equal(JSON.parse(denied.stdout).name, "PolicyDenied");
  assert.equal(JSON.parse(denied.stdout).approvalRequired, undefined);
});

test("direct plugin commands keep exit 4, the confirm hint and single-use --confirm", t => {
  // A private copy of the echo plugin with a direct write command and its own daemon.
  const root = mkdtempSync(join(tmpdir(), "sfd-echo-write-"));
  cpSync(env.SFD_PLUGIN_PATHS, root, { recursive: true });
  const table = JSON.parse(readFileSync(join(root, "cli.json"), "utf8"));
  table.commands.push({ operation: "echo.write", name: ["echo", "write"], summary: "Echo write", flags: [], formatter: "json" });
  writeFileSync(join(root, "cli.json"), JSON.stringify(table));
  const local = { ...env, SFD_RUNTIME_DIR: mkdtempSync(join(tmpdir(), "sfd-cli-direct-")), SFD_PLUGIN_PATHS: root };
  const sfd = (args, input) => spawnSync(process.execPath, [bin, ...args], { env: local, input, encoding: "utf8" });
  t.after(() => sfd(["stop"]));
  const args = ["echo", "write", "-o", "policy-prod"];
  const blocked = sfd(args);
  assert.equal(blocked.status, 4, blocked.stderr);
  const hash = /--confirm ([a-f0-9]{12})/.exec(blocked.stderr)?.[1];
  assert.ok(hash, blocked.stderr);
  const json = sfd([...args, "--json"]);
  assert.equal(json.status, 4);
  const shape = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(shape).sort(), ["approvalRequired", "status"]);
  assert.equal(shape.status, 4);
  assert.equal(shape.approvalRequired.hash, hash);
  const preview = sfd([...args, "--plan"]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stderr, /policy: ask/);
  assert.equal(sfd([...args, "--confirm", hash]).status, 0);
  assert.equal(sfd([...args, "--confirm", hash]).status, 4);
});

test("direct plugin commands share request args and progress format with sfd op", async t => {
  assert.deepEqual(
    pluginRequestArgs({ operation: "echo.write", options: { n: 1 }, targetOrg: "dev", cwd: "/proj", confirm: "abc", plan: true }),
    { operation: "echo.write", options: { n: 1 }, targetOrg: "dev", cwd: "/proj", confirm: "abc", mode: "plan" }
  );
  assert.deepEqual(
    pluginRequestArgs({ operation: "echo.write", options: {}, targetOrg: undefined, apiVersion: "67.0", cwd: "/proj", confirm: undefined, plan: false }),
    { operation: "echo.write", options: {}, targetOrg: undefined, apiVersion: "67.0", cwd: "/proj", confirm: undefined, mode: "apply" }
  );
  const root = mkdtempSync(join(tmpdir(), "sfd-echo-progress-"));
  const projectDir = mkdtempSync(join(tmpdir(), "sfd-cli-project-"));
  cpSync(env.SFD_PLUGIN_PATHS, root, { recursive: true });
  const table = JSON.parse(readFileSync(join(root, "cli.json"), "utf8"));
  table.commands.push(
    { operation: "echo.slow", name: ["echo", "slow"], summary: "Echo slow", flags: [], formatter: "json" },
    { operation: "echo.write", name: ["echo", "write"], summary: "Echo write", flags: [{ name: "n", type: "integer", option: "n" }], formatter: "json" }
  );
  writeFileSync(join(root, "cli.json"), JSON.stringify(table));
  const local = { ...env, SFD_RUNTIME_DIR: mkdtempSync(join(tmpdir(), "sfd-cli-progress-")), SFD_PLUGIN_PATHS: root };
  const runLocal = args => sfdAsync(args, { env: local, cwd: projectDir });
  t.after(async () => {
    await sfdAsync(["stop"], { env: local, cwd: projectDir });
    rmSync(root, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(local.SFD_RUNTIME_DIR, { recursive: true, force: true });
  });
  const opRun = await runLocal(["op", "echo.slow"]);
  assert.equal(opRun.status, 0, opRun.stderr);
  const pairFor = n => [
    ["op", "echo.write", "-o", "policy-prod", "--options-json", JSON.stringify({ n })],
    ["echo", "write", "-o", "policy-prod", "--n", String(n)]
  ];
  const [op7, direct7] = pairFor(7);
  const [op8, direct8] = pairFor(8);
  const directRunRun = runLocal(["echo", "slow"]);
  const quietRunRun = runLocal(["echo", "slow", "--quiet"]);
  const plan7Run = Promise.all([runLocal([...op7, "--plan", "--json"]), runLocal([...direct7, "--plan", "--json"])]);
  const plan8Run = Promise.all([runLocal([...direct8, "--plan", "--json"]), runLocal([...op8, "--plan", "--json"])]);
  const directRun = await directRunRun;
  assert.equal(directRun.status, 0, directRun.stderr);
  assert.match(opRun.stderr, /^progress: wait 0\/1 /m);
  assert.equal(directRun.stderr, opRun.stderr);
  const quietRun = await quietRunRun;
  assert.equal(quietRun.status, 0, quietRun.stderr);
  assert.equal(quietRun.stderr, "");

  // Equivalent write inputs through both CLI entry points produce the same plan
  // hash, accept cross-form --confirm, and enforce single-use across forms.
  const pair7 = (async () => {
    const [opPlan7, directPlan7] = await plan7Run;
    assert.equal(opPlan7.status, 0, opPlan7.stderr);
    assert.equal(directPlan7.status, 0, directPlan7.stderr);
    const hash7 = JSON.parse(opPlan7.stdout).policy.hash;
    assert.match(hash7, /^[a-f0-9]{12}$/);
    assert.equal(JSON.parse(directPlan7.stdout).policy.hash, hash7);
    const confirmDirect7 = await runLocal([...direct7, "--confirm", hash7]);
    assert.equal(confirmDirect7.status, 0, confirmDirect7.stderr);
    assert.equal((await runLocal([...op7, "--confirm", hash7])).status, 4);
    return hash7;
  })();
  const pair8 = (async () => {
    const [directPlan8, opPlan8] = await plan8Run;
    assert.equal(directPlan8.status, 0, directPlan8.stderr);
    assert.equal(opPlan8.status, 0, opPlan8.stderr);
    const hash8 = JSON.parse(directPlan8.stdout).policy.hash;
    assert.notEqual(hash8, await pair7);
    assert.equal(JSON.parse(opPlan8.stdout).policy.hash, hash8);
    const confirmOp8 = await runLocal([...op8, "--confirm", hash8]);
    assert.equal(confirmOp8.status, 0, confirmOp8.stderr);
    assert.equal((await runLocal([...direct8, "--confirm", hash8])).status, 4);
  })();
  await Promise.all([pair7, pair8]);
});

test("plugin CLI --plan issues a hash and --confirm applies through the host gate", () => {
  const args = ["op", "echo.write", "-o", "policy-prod", "--options-json", '{"n":7}'];
  assert.equal(sfd(args).status, 4);
  const preview = sfd([...args, "--plan", "--json"]);
  assert.equal(preview.status, 0, preview.stderr);
  const { policy } = JSON.parse(preview.stdout);
  assert.equal(policy.decision, "ask");
  assert.equal(sfd([...args, "--confirm", policy.hash]).status, 0);
  assert.equal(sfd([...args, "--confirm", policy.hash]).status, 4);
});


test("plugin partial failures retain output and approval precedence on both command paths", async t => {
  const root = mkdtempSync(join(tmpdir(), "sfd-echo-partial-"));
  cpSync(env.SFD_PLUGIN_PATHS, root, { recursive: true });
  const table = JSON.parse(readFileSync(join(root, "cli.json"), "utf8"));
  table.commands.push({ operation: "echo.partial", name: ["echo", "partial"], summary: "Partial write", flags: [
    { name: "plan-count", type: "integer", option: "planCount" },
    { name: "apply-count", type: "integer", option: "applyCount" },
  ] });
  writeFileSync(join(root, "cli.json"), JSON.stringify(table));
  const local = { ...env, SFD_RUNTIME_DIR: mkdtempSync(join(tmpdir(), "sfd-cli-partial-")), SFD_PLUGIN_PATHS: root };
  const runLocal = args => sfdAsync(args, { env: local });
  t.after(async () => {
    await sfdAsync(["stop"], { env: local });
    rmSync(root, { recursive: true, force: true });
    rmSync(local.SFD_RUNTIME_DIR, { recursive: true, force: true });
  });
  const forms = [
    ["op", "echo.partial", "--options-json", '{"planCount":2,"applyCount":2}'],
    ["echo", "partial", "--plan-count", "2", "--apply-count", "2"],
  ];
  const firstPreview = await runLocal([...forms[0], "--plan"]);
  const previewRuns = [Promise.resolve(firstPreview), runLocal([...forms[1], "--plan"])];
  const appliedRuns = forms.map(args => runLocal(args));
  const flagCases = [["--json"], ["--plan", "--json"]];
  const flaggedRuns = forms.map(args => flagCases.map(flags => runLocal([...args, ...flags])));
  const policyRuns = forms.map(args => runLocal([...args, "-o", "policy-prod"]));
  for (const [index, args] of forms.entries()) {
    const preview = await previewRuns[index];
    assert.equal(preview.status, 1, preview.stderr);
    assert.ok(preview.stdout, JSON.stringify(preview));
    assert.equal(JSON.parse(preview.stdout).summary, "partial write");
    assert.match(preview.stderr, /warning: plan notice[\s\S]*failed: 2 item\(s\)[\s\S]*policy: allow/);
    const applied = await appliedRuns[index];
    assert.equal(applied.status, 1, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).applied, true);
    assert.match(applied.stderr, /warning: plan notice[\s\S]*failed: 2 item\(s\)/);
    for (const [flagIndex, flags] of flagCases.entries()) {
      const result = await flaggedRuns[index][flagIndex];
      assert.equal(result.status, 1, result.stderr);
      assert.equal(JSON.parse(result.stdout).failures, 2);
      assert.equal(result.stderr, "");
    }
    assert.equal((await policyRuns[index]).status, 4);
  }
});


test("SIGTERM drains an active operation and removes runtime files", { skip: process.platform === "win32" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-signal-"));
  const daemon = spawn(process.execPath, [fileURLToPath(new URL("../src/daemon.mjs", import.meta.url))], { env: { ...env, SFD_RUNTIME_DIR: dir }, stdio: "ignore" });
  t.after(() => { daemon.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  const pid = join(dir, "sfd.pid");
  const socket = socketPath(dir);
  assert.ok(await waitFor(() => existsSync(pid)), "daemon pid file did not appear");
  assert.equal(Number(readFileSync(pid, "utf8")), daemon.pid);
  const result = await new Promise((resolve, reject) => {
    const conn = net.connect(socket, () => conn.write(JSON.stringify({ op: "slow", v: PROTOCOL }) + "\n"));
    let data = "";
    conn.on("data", chunk => {
      data += chunk;
      if (data.includes('"event":"started"')) { process.kill(daemon.pid, "SIGTERM"); data = data.replace(/^.*\n/, ""); }
    });
    conn.on("end", () => resolve(JSON.parse(data)));
    conn.on("error", reject);
  });
  assert.equal(result.result, "done");
  await new Promise(resolve => daemon.once("exit", resolve));
  assert.equal(existsSync(pid), false);
  assert.equal(existsSync(socket), false);
});

test("a second signal forces exit during drain", { skip: process.platform === "win32" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-signal-twice-"));
  const daemon = spawn(process.execPath, [fileURLToPath(new URL("../src/daemon.mjs", import.meta.url))], { env: { ...env, SFD_RUNTIME_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => { daemon.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  const exited = new Promise(resolve => daemon.once("exit", (code, signal) => resolve({ code, signal })));
  const pid = join(dir, "sfd.pid");
  assert.ok(await waitFor(() => existsSync(pid)), "daemon pid file did not appear");
  const conn = net.connect(socketPath(dir), () => conn.write(JSON.stringify({ op: "slow", v: PROTOCOL }) + "\n"));
  conn.on("error", () => {});
  await new Promise(resolve => conn.once("data", resolve));
  process.kill(daemon.pid, "SIGTERM");
  const logFile = join(dir, "sfd.log");
  assert.ok(await waitFor(() => existsSync(logFile) && readFileSync(logFile, "utf8").includes("SIGTERM: draining")), "SIGTERM: draining was not logged");
  assert.match(readFileSync(logFile, "utf8"), /SIGTERM: draining/);
  process.kill(daemon.pid, "SIGINT");
  assert.deepEqual(await exited, { code: 1, signal: null });
  assert.equal(existsSync(pid), false);
});

test("runtime process errors are logged and the daemon continues serving", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-errors-"));
  const daemon = spawn(process.execPath, [fileURLToPath(new URL("../src/daemon.mjs", import.meta.url))], { env: { ...env, SFD_RUNTIME_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => { daemon.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  const logFile = join(dir, "sfd.log");
  const logs = () => existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  const pid = join(dir, "sfd.pid");
  assert.ok(await waitFor(() => existsSync(pid)), logs());
  const { call } = await import("../src/client.mjs");
  const testEnv = { ...env, SFD_RUNTIME_DIR: dir };
  for (const [kind, message] of [["rejection", "test rejection"], ["exception", "test exception"]]) {
    assert.equal((await call("triggerError", { kind }, { env: testEnv, autoStart: false })).result, "scheduled");
    assert.ok(await waitFor(() => logs().includes(message)), logs());
    assert.deepEqual((await call("ping", {}, { env: testEnv, autoStart: false })).result, { pong: true });
  }
});

test("startup exceptions exit nonzero", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../src/daemon.mjs", import.meta.url))], { env: { ...env, SFD_HANDLERS_MODULE: join(tmpdir(), "sfd-missing-handlers.mjs") }, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ERR_MODULE_NOT_FOUND/);
});

test("rest prints nothing for an empty body and keeps non-empty bodies", async () => {
  const methods = ["PATCH", "DELETE"];
  const pending = new Map();
  const start = (method, url, json = false) => {
    const key = `${method} ${url} ${json}`;
    if (!pending.has(key)) pending.set(key, sfdAsync(["rest", url, "-X", method, ...(json ? ["--json"] : [])]));
    return pending.get(key);
  };
  for (const method of methods) {
    for (const url of ["/empty", "/blank"]) {
      start(method, url);
      start(method, url, true);
    }
    start(method, "/full");
    start(method, "/full", true);
  }
  for (const method of methods) {
    for (const url of ["/empty", "/blank"]) {
      const text = await start(method, url);
      assert.equal(text.status, 0, text.stderr);
      assert.equal(text.stdout, "", `${method} ${url}`);
      assert.equal(text.stderr, "");
      const json = await start(method, url, true);
      assert.equal(json.status, 0, json.stderr);
      assert.deepEqual(JSON.parse(json.stdout), { status: 0, result: null });
    }
    const body = await start(method, "/full");
    assert.equal(body.status, 0, body.stderr);
    assert.deepEqual(JSON.parse(body.stdout), { method, url: "/full" });
    assert.deepEqual(JSON.parse((await start(method, "/full", true)).stdout), { status: 0, result: { method, url: "/full" } });
  }
});

test("record parses its flags, preserves nulls in JSON and validates usage", () => {
  const id = "001000000000001AAA";
  const defaults = sfd(["record", id, "--json"]);
  assert.equal(defaults.status, 0, defaults.stderr || defaults.stdout);
  const payload = JSON.parse(defaults.stdout).result;
  assert.equal(payload.id, id);
  assert.equal(payload.history.limit, 10);
  assert.equal(payload.fields[0].value, null);

  const capped = sfd(["record", id, "--history", "201", "--all-fields", "-o", "target", "--json"]);
  assert.equal(capped.status, 0, capped.stderr || capped.stdout);
  const result = JSON.parse(capped.stdout).result;
  assert.equal(result.history.limit, 200);
  assert.equal(result.allFields, true);
  assert.equal(result.org, "target");

  const skipped = sfd(["record", id, "--history", "3", "--no-history", "--json"]);
  assert.equal(skipped.status, 0, skipped.stderr || skipped.stdout);
  assert.equal(JSON.parse(skipped.stdout).result.history.limit, 0);
  assert.doesNotMatch(sfd(["record", id, "--no-history"]).stdout, /History/);
  assert.match(sfd(["record", id, "--all-fields"]).stdout, /Unset \(Unset__c\): null/);
  assert.match(sfd(["help", "record"]).stdout, /Record inspection/);

  const missing = sfd(["record"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /record needs a record Id/);
  const invalid = sfd(["record", id, "--history", "10.5"]);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /--history must be a nonnegative integer/);
});

test("impact validates targets and DML and sends flags to the daemon", () => {
  for (const args of [[], ["A.B.C"], ["Account", "Industry"], ["Account", "--op", "upsert"], ["Unknown"]]) {
    const result = sfd(["impact", ...args]);
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /target|--op|Unknown object/, JSON.stringify({ args, status: result.status, stdout: result.stdout }));
  }
  const json = sfd(["impact", "Account.Industry", "--op", "update", "--inactive", "--fresh", "-o", "target", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(json.stderr, "");
  const { result } = JSON.parse(json.stdout);
  assert.deepEqual(result.target, { object: "Account", field: "Industry" });
  assert.equal(result.op, "update");
  assert.equal(result.org, "target");
  assert.equal(result.inactive, true);
  assert.equal(result.fresh, true);
  assert.deepEqual(result.warnings, ["Flow Test: metadata unavailable"]);
  const text = sfd(["impact", "Account"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Account \(all\)/);
  assert.equal(text.stderr, "warning: Flow Test: metadata unavailable\n");
  assert.match(sfd(["help", "impact"]).stdout, /Inspect save automation/);
});

test("impact CLI routes graph output and validates the format flag", () => {
  for (const [flags, message] of [
    [["--graph"], /--graph/],
    [["--graph", "svg"], /--graph must be mermaid or dot/],
    [["--graph", "dot", "--json"], /--graph and --json cannot be combined/]
  ]) {
    const result = sfd(["impact", "Account", ...flags]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  }
  for (const [format, header] of [["dot", /^digraph impact \{/], ["mermaid", /^flowchart LR/]]) {
    const result = sfd(["impact", "Account", "--graph", format]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, header);
    assert.ok(result.stdout.includes(`Fixture format ${format}`));
    assert.equal(result.stderr, "warning: Flow Test: metadata unavailable\n");
  }
  assert.match(sfd(["impact", "--help"]).stdout, /--graph mermaid\|dot/);
});

test("plugin group, subgroup, command help, --help prefixes and friendly errors work end-to-end", t => {
  const root = mkdtempSync(join(tmpdir(), "sfd-warden-fixture-"));
  const localRuntime = mkdtempSync(join(tmpdir(), "sfd-warden-runtime-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(localRuntime, { recursive: true, force: true });
  });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "sfd-plugin-warden-fixture",
    version: "1.0.0",
    type: "module",
    sfd: { apiVersion: 0, operations: "./ops.mjs", cli: "./cli.json" }
  }));
  writeFileSync(join(root, "ops.mjs"), `
const schema = { shape: { type: {} }, safeParse: v => ({ success: true, data: v }) };
export default {
  apiVersion: 0,
  operations: [
    { kind: "read", descriptor: { id: "warden.access", cliId: "warden:access", title: "Access", summary: "Audit access", effects: ["read"], requiresOrg: "none", requiresProject: false, retry: "safe", optionsSchema: schema }, async run() { return { ok: true }; } },
    { kind: "read", descriptor: { id: "warden.persona-diff", cliId: "warden:persona:diff", title: "Diff", summary: "Diff personas", effects: ["read"], requiresOrg: "none", requiresProject: false, retry: "safe", optionsSchema: schema }, async run() { return { ok: true }; } },
    { kind: "read", descriptor: { id: "warden.persona-list", cliId: "warden:persona:list", title: "List", summary: "List personas", effects: ["read"], requiresOrg: "none", requiresProject: false, retry: "safe", optionsSchema: schema }, async run() { return { ok: true }; } },
    { kind: "write", descriptor: { id: "warden.provision", cliId: "warden:provision", title: "Provision", summary: "Provision access", effects: ["org-write"], requiresOrg: "none", requiresProject: false, retry: "unsafe", optionsSchema: schema }, async plan() { return { summary: "noop" }; }, async apply() { return { ok: true }; } }
  ]
};
`);
  writeFileSync(join(root, "cli.json"), JSON.stringify({
    apiVersion: 0,
    commands: [
      {
        operation: "warden.access",
        name: ["warden", "access"],
        summary: "Audit access",
        description: "Inspect effective user permissions.",
        notes: ["Provide --type to narrow results."],
        examples: [{ command: "sfd warden access --type role", description: "Audit roles" }],
        agentTip: ": run before provisioning",
        docs: "https://example.com/warden/access",
        flags: [
          { name: "target-org", char: "o", type: "string" },
          { name: "type", type: "string", required: true, choices: ["user", "role"], default: "user", description: "Entry kind", option: "type" }
        ]
      },
      { operation: "warden.persona-diff", name: ["warden", "persona", "diff"], summary: "Diff personas", flags: [{ name: "target-org", char: "o", type: "string" }] },
      { operation: "warden.persona-list", name: ["warden", "persona", "list"], summary: "List personas", flags: [] },
      { operation: "warden.provision", name: ["warden", "provision"], summary: "Provision access", flags: [] }
    ]
  }));
  const localEnv = { ...env, SFD_RUNTIME_DIR: localRuntime, SFD_PLUGIN_PATHS: root };
  const runLocal = args => spawnSync(process.execPath, [bin, ...args], { env: localEnv, encoding: "utf8" });

  // Top-level --help lists plugin prefix without starting daemon.
  const topHelp = runLocal(["--help"]);
  assert.equal(topHelp.status, 0, topHelp.stderr);
  assert.match(topHelp.stdout, /Plugins:\n  warden\s+Run 'sfd warden --help' for commands/);
  assert.equal(existsSync(socketPath(localRuntime)), false);

  // Group help matches across all four invocations.
  const groupOutputs = [["warden"], ["warden", "--help"], ["warden", "-h"], ["help", "warden"]].map(args => {
    const res = runLocal(args);
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    return res.stdout;
  });
  for (const out of groupOutputs) assert.equal(out, groupOutputs[0]);
  assert.match(groupOutputs[0], /Usage: sfd warden <command> \[flags\]/);
  assert.match(groupOutputs[0], /persona:/);

  // Subgroup help matches across all three invocations.
  const subOutputs = [["warden", "persona"], ["warden", "persona", "--help"], ["help", "warden", "persona"]].map(args => {
    const res = runLocal(args);
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    return res.stdout;
  });
  for (const out of subOutputs) assert.equal(out, subOutputs[0]);
  assert.match(subOutputs[0], /warden persona diff/);
  assert.match(subOutputs[0], /warden persona list/);

  // Command manual renders metadata with single -o.
  const manual = runLocal(["warden", "access", "--help"]);
  assert.equal(manual.status, 0, manual.stderr);
  assert.equal((manual.stdout.match(/-o, --target-org/g) ?? []).length, 1);
  assert.match(manual.stdout, /--type <user\|role>/);
  assert.match(manual.stdout, /Inspect effective user permissions\./);
  assert.match(manual.stdout, /Notes:\n  - Provide --type to narrow results\./);
  assert.match(manual.stdout, /Examples:\n  sfd warden access --type role\n    Audit roles/);
  assert.match(manual.stdout, /Tips for agents:\n  run before provisioning/);
  assert.match(manual.stdout, /Docs: https:\/\/example\.com\/warden\/access/);

  // Unknown subcommand under prefix points to group help and exits 2.
  for (const args of [["warden", "doctor"], ["warden", "doctor", "--help"]]) {
    const res = runLocal(args);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Unknown command 'sfd warden doctor'\. Run 'sfd warden --help'\./);
  }

  // --dry-run points to --plan even on a cold cache.
  const dryRun = runLocal(["warden", "provision", "--dry-run"]);
  assert.equal(dryRun.status, 2);
  assert.match(dryRun.stderr, /Use --plan to preview changes\./);

  // Invalid choice exits 2 with valid values.
  const badChoice = runLocal(["warden", "access", "--type", "bogus"]);
  assert.equal(badChoice.status, 2);
  assert.match(badChoice.stderr, /Invalid value 'bogus' for --type\. Valid values: user, role\./);
  assert.equal(existsSync(socketPath(localRuntime)), false);
});

test("direct plugin subgroup help resolves exact commands and subgroups before shorter commands", t => {
  const root = mkdtempSync(join(tmpdir(), "sfd-subgroup-fixture-"));
  const localRuntime = mkdtempSync(join(tmpdir(), "sfd-subgroup-runtime-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(localRuntime, { recursive: true, force: true });
  });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "sfd-plugin-subgroup-fixture",
    version: "1.0.0",
    type: "module",
    sfd: { apiVersion: 0, operations: "./ops.mjs", cli: "./cli.json" }
  }));
  writeFileSync(join(root, "ops.mjs"), `
const schema = { shape: {}, safeParse: v => ({ success: true, data: v }) };
export default {
  apiVersion: 0,
  operations: [
    { kind: "read", descriptor: { id: "foo.run", cliId: "foo", title: "Foo", summary: "Run foo", effects: ["read"], requiresOrg: "none", requiresProject: false, retry: "safe", optionsSchema: schema }, async run() { return { ok: true }; } },
    { kind: "read", descriptor: { id: "foo.bar.baz", cliId: "foo:bar:baz", title: "Baz", summary: "Run baz", effects: ["read"], requiresOrg: "none", requiresProject: false, retry: "safe", optionsSchema: schema }, async run() { return { ok: true }; } }
  ]
};
`);
  writeFileSync(join(root, "cli.json"), JSON.stringify({
    apiVersion: 0,
    commands: [
      { operation: "foo.run", name: ["foo"], summary: "Run foo", flags: [] },
      { operation: "foo.bar.baz", name: ["foo", "bar", "baz"], summary: "Run baz", flags: [] }
    ]
  }));
  const localEnv = { ...env, SFD_RUNTIME_DIR: localRuntime, SFD_PLUGIN_PATHS: root };
  const runLocal = args => spawnSync(process.execPath, [bin, ...args], { env: localEnv, encoding: "utf8" });

  // Exact commands win.
  const fooHelp = runLocal(["foo", "--help"]);
  assert.equal(fooHelp.status, 0, fooHelp.stderr);
  assert.match(fooHelp.stdout, /Usage: sfd foo \[flags\]/);
  const bazHelp = runLocal(["foo", "bar", "baz", "--help"]);
  assert.equal(bazHelp.status, 0, bazHelp.stderr);
  assert.match(bazHelp.stdout, /Usage: sfd foo bar baz \[flags\]/);

  // Subgroup help matches sfd help foo bar instead of selecting shorter command foo.
  const barOutputs = [["foo", "bar"], ["foo", "bar", "--help"], ["foo", "bar", "-h"], ["help", "foo", "bar"]].map(args => {
    const res = runLocal(args);
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    return res.stdout;
  });
  for (const out of barOutputs) assert.equal(out, barOutputs[0]);
  assert.match(barOutputs[0], /Usage: sfd foo bar <command> \[flags\]/);
  assert.match(barOutputs[0], /foo bar baz/);

  // Unknown nested descendants point to the nearest group help rather than shorter command foo.
  for (const args of [["foo", "bar", "typo"], ["foo", "bar", "typo", "--help"]]) {
    const res = runLocal(args);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Unknown command 'sfd foo bar typo'\. Run 'sfd foo bar --help'\./);
  }
  const fooTypo = runLocal(["foo", "typo", "--help"]);
  assert.equal(fooTypo.status, 2);
  assert.match(fooTypo.stderr, /Unknown command 'sfd foo typo'\. Run 'sfd foo --help'\./);
  const barOption = runLocal(["foo", "bar", "--bogus"]);
  assert.equal(barOption.status, 2);
  assert.match(barOption.stderr, /Unknown option '--bogus' for 'sfd foo bar'\. Run 'sfd foo bar --help'\./);

  // Positional arguments with --help still fail with exit 2.
  const helpPositional = runLocal(["foo", "--help", "extra"]);
  assert.equal(helpPositional.status, 2);
  assert.match(helpPositional.stderr, /does not accept positional arguments/);

  // Single argv tokens containing multiple command words must not select the operation or drop trailing flags.
  for (const args of [["foo bar baz", "--plan"], ["foo bar baz", "--help"]]) {
    const res = runLocal(args);
    assert.equal(res.status, 2, `${JSON.stringify(args)}: ${res.stderr}`);
    assert.match(res.stderr, /Unknown command: foo bar baz\. Run sfd --help\./);
  }
  for (const args of [["foo", "bar baz", "--plan"], ["foo", "bar baz", "--help"]]) {
    const res = runLocal(args);
    assert.equal(res.status, 2, `${JSON.stringify(args)}: ${res.stderr}`);
    assert.match(res.stderr, /Unknown command 'sfd foo bar baz'\. Run 'sfd foo --help'\./);
  }
  assert.equal(existsSync(socketPath(localRuntime)), false);
});

test("read: ask policy still allows --confirm <hash> re-run of a read-only plugin command", t => {
  const localRuntime = mkdtempSync(join(tmpdir(), "sfd-cli-read-ask-"));
  const policyFile = join(localRuntime, "policy.json");
  writeFileSync(policyFile, JSON.stringify({
    version: 1,
    rules: {
      scratch: { read: "ask" },
      sandbox: { read: "ask" },
      production: { read: "ask" }
    }
  }));
  const localEnv = { ...env, SFD_RUNTIME_DIR: localRuntime, SFD_POLICY: policyFile };
  const runLocal = args => spawnSync(process.execPath, [bin, ...args], { env: localEnv, encoding: "utf8" });
  t.after(() => {
    runLocal(["stop"]);
    rmSync(localRuntime, { recursive: true, force: true });
  });
  const first = runLocal(["echo", "say", "--text", "hi", "-o", "policy-prod"]);
  assert.equal(first.status, 4, first.stderr);
  const hash = /--confirm ([a-f0-9]{12})/.exec(first.stderr)?.[1];
  assert.ok(hash, first.stderr);
  const confirmed = runLocal(["echo", "say", "--text", "hi", "-o", "policy-prod", "--confirm", hash]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).text, "hi");
});

test("partial failures render what worked and exit 68 in plain and sf-compatible output", () => {
  const plain = sfd(["org", "assign", "permset", "-n", "A", "-n", "B"]);
  assert.equal(plain.status, 68, plain.stderr);
  assert.equal(plain.stdout, "assigned A to user\nfailed for user: no B\n");
  const compatible = sfd(["org", "assign", "permset", "-n", "A", "--sf-json"]);
  assert.equal(compatible.status, 0, compatible.stderr);
  assert.deepEqual(JSON.parse(compatible.stdout), { status: 0, result: { successes: [{ name: "user", value: "A" }], failures: [] }, warnings: [] });
  const partial = sfd(["org", "assign", "permset", "-n", "A", "-n", "B", "--sf-json"]);
  assert.equal(partial.status, 68, partial.stderr);
  assert.deepEqual(JSON.parse(partial.stdout), { status: 68, result: { successes: [{ name: "user", value: "A" }], failures: [{ name: "user", message: "no B" }] }, warnings: [] });

  const project = mkdtempSync(join(tmpdir(), "sfd-cli-agent-"));
  writeFileSync(join(project, "sfdx-project.json"), "{}");
  const ended = spawnSync(process.execPath, [bin, "agent", "preview", "end", "--all", "-p"], { env, cwd: project, encoding: "utf8" });
  assert.equal(ended.status, 68, ended.stderr);
  assert.equal(ended.stdout, "ended session a; traces: /traces/a\n");
  assert.equal(ended.stderr, "PreviewEndPartialFailure: Failed to end 1 session(s)\n");
});

test("agent test results exits 1 for an errored case, and 0 in sf's JSON envelope as sf does", () => {
  const plain = sfd(["agent", "test", "results", "-i", "4KB1"]);
  assert.equal(plain.status, 1, plain.stderr);
  assert.equal(plain.stdout, "status: COMPLETED\n#1 ERROR\npassed 0/1\n");
  const compatible = sfd(["agent", "test", "results", "-i", "4KB1", "--sf-json"]);
  assert.equal(compatible.status, 0, compatible.stderr);
  const envelope = JSON.parse(compatible.stdout);
  assert.equal(envelope.status, 0);
  assert.equal(envelope.result.testCases[0].status, "ERROR");
});

test("a completed agent test run or resume prints only the report on stdout", async () => {
  const reports = { json: '{"status":"COMPLETED"}', junit: '<?xml version="1.0"?>\n<testsuites></testsuites>', tap: "TAP version 14\n1..0", human: "0 test cases" };
  const calls = [["run", "-n", "T", "-w", "1"], ["resume", "-i", "4KB1"]]
    .flatMap(args => Object.keys(reports).map(format => ({ args: ["agent", "test", ...args, "--result-format", format], format })));
  await Promise.all(calls.map(async ({ args, format }) => {
    const result = await sfdAsync(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${reports[format]}\n`, args.join(" "));
    assert.match(result.stderr, /^run id: 4KB1$/m, args.join(" "));
  }));
});

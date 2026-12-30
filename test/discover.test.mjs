import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, copyFile, writeFile, utimes, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { read as claude } from "../src/discover/claude.mjs";
import { read as codex } from "../src/discover/codex.mjs";
import { read as gemini } from "../src/discover/gemini.mjs";
import { classify, discover, discoverOptions, formatReport, observe } from "../src/discover/index.mjs";
import { rewrite } from "../src/rewrite.mjs";
import { loadTable } from "../src/plugin/table-cache.mjs";

const since = new Date("2026-10-01");
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "sfd-discover-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = {
    claude: join(home, ".claude/projects/encoded/session.jsonl"),
    codex: join(home, ".codex/sessions/2026/10/21/rollout-test.jsonl"),
    gemini: join(home, ".gemini/tmp/hash/chats/session.json")
  };
  for (const [agent, file] of Object.entries(paths)) {
    await mkdir(resolve(file, ".."), { recursive: true });
    await copyFile(`test/fixtures/discover/${agent}.${agent === "gemini" ? "json" : "jsonl"}`, file);
    await utimes(file, new Date("2026-10-22"), new Date("2026-10-22"));
  }
  return { home, paths };
}
const collect = async reader => { const result = []; for await (const record of reader) result.push(record); return result; };

test("readers pair results, preserve missing samples, and count malformed/unknown entries", async t => {
  const { home } = await fixture(t);
  for (const [reader, count, duration, chars] of [[claude, 5, 2000, 8], [codex, 5, 4000, 12], [gemini, 3, undefined, 4]]) {
    const stats = {};
    const records = await collect(reader({ home, since, stats }));
    assert.equal(records.length, count);
    assert.equal(records[0].durationMs, duration);
    assert.equal(records[0].outputChars, chars);
    assert.ok(records[0].ts instanceof Date);
    assert.ok(stats.ignoredEntries > 0);
    if (reader !== gemini) assert.equal(stats.malformedEntries, 1);
    assert.ok(records.some(record => record.outputChars === undefined));
  }
});

test("classifications use the rewrite engine, ignore mentions and handle shell wrappers", () => {
  for (const command of ['sf org display', 'sf data query -q "SELECT Id FROM Account"', 'cd /work && sf org display', 'sf apex run test', 'sf org display | jq .', 'sf org display --verbose', 'sf org create scratch', 'sf org display -o "$ORG"']) {
    assert.equal(classify(command).classification === "rewritable", Boolean(rewrite(command).command), command);
  }
  assert.equal(classify('echo "sf org display"'), undefined);
  assert.equal(classify("cat sfd.log"), undefined);
  assert.equal(classify("echo 'sfd org'"), undefined);
  assert.equal(classify("rtk sf org display").classification, "skipped");
  assert.equal(classify("sfdx force:org:list").classification, "legacy");
  for (const command of ["sfdx plugins", "sfdx org list", "sfdx"]) {
    assert.deepEqual(classify(command), {
      classification: "skipped",
      subcommand: command.slice(5) || "(no subcommand)",
      reason: rewrite(command).skip
    });
  }
  assert.equal(classify("sfd org").classification, "adopted");
  assert.equal(classify("sf org display && sfd org").classification, "rewritable");
});

test("reports redact values from skip reasons before grouping", async t => {
  const { home, paths } = await fixture(t);
  const commands = [
    'sf data query -q SELECT --result-format=PRIVATE_ONE',
    'sf data query -q SELECT --result-format=PRIVATE_TWO',
    'sf org display --json=PRIVATE_BOOLEAN',
    'sf org display --target-org=PRIVATE_ORG --target-org=PRIVATE_DUPLICATE',
    'sf org display --target-org=PRIVATE_ORG --unknown=PRIVATE_UNKNOWN',
    'sf org display --target-org=-PRIVATE_VALUE',
    'sf org display "--PRIVATE FLAG"'
  ];
  await writeFile(paths.claude, commands.map((command, id) => JSON.stringify({
    timestamp: "2026-10-21", message: { content: [{ type: "tool_use", name: "Bash", id, input: { command } }] }
  })).join("\n"));
  const report = await discover({ home, since, agents: ["claude"] });
  assert.equal(report.counts.skipped, commands.length);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  assert.doesNotMatch(formatReport(report), /PRIVATE/);
  assert.deepEqual(report.skipReasons.find(item => item.name === "unsupported result format"), { name: "unsupported result format", count: 2 });
  assert.ok(report.skipReasons.some(item => item.name === "unsupported boolean value --json"));
  assert.ok(report.skipReasons.some(item => item.name === "duplicate flag --target-org"));
  assert.ok(report.skipReasons.some(item => item.name === "unsupported flag --unknown"));
  assert.ok(report.skipReasons.some(item => item.name === "unsupported value for --target-org"));
});

test("report command groups omit positional values in every classification", async t => {
  const { home, paths } = await fixture(t);
  const cases = [
    ['sf data query "SELECT Id FROM PRIVATE_ACCOUNT" --verbose', "skipped", "data query"],
    ['sf data query "SELECT Name FROM PRIVATE_CONTACT" --verbose', "skipped", "data query"],
    ['sf api request rest /PRIVATE_ENDPOINT', "rewritable", "api request rest"],
    ['sf org create scratch PRIVATE_ALIAS', "unsupported", "org create scratch"],
    ['sfd query "SELECT Id FROM PRIVATE_ACCOUNT"', "adopted", "query"],
    ['sfd logs get PRIVATE_LOG', "adopted", "logs get"],
    ['sfdx force:org:list PRIVATE_ORG', "legacy", "force:org:list"],
    ['sf PRIVATE_COMMAND PRIVATE_ARGUMENT', "unsupported", "(unrecognized subcommand)"],
    ['sfdx force:PRIVATE_COMMAND PRIVATE_ARGUMENT', "legacy", "(unrecognized subcommand)"],
    ['sf data query "$PRIVATE_QUERY" --verbose', "skipped", "data query"]
  ];
  for (const [command, classification, subcommand] of cases) {
    assert.equal(classify(command).classification, classification, command);
    assert.equal(classify(command).subcommand, subcommand, command);
  }
  await writeFile(paths.claude, cases.map(([command], id) => JSON.stringify({
    timestamp: "2026-10-21", message: { content: [{ type: "tool_use", name: "Bash", id, input: { command } }] }
  })).join("\n"));
  const report = await discover({ home, since, agents: ["claude"] });
  assert.equal(report.sfCalls + report.counts.adopted, cases.length);
  assert.equal(report.commands.find(item => item.subcommand === "data query" && item.reason === "unsupported flag --verbose").count, 2);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|SELECT/);
  assert.doesNotMatch(formatReport(report), /PRIVATE|SELECT/);
});

test("all readers count missing and invalid candidate timestamps, but not old calls", async t => {
  const { home, paths } = await fixture(t);
  const timestamps = [undefined, null, "invalid", "2026-09-01", "2026-10-21"];
  for (const [agent, reader] of Object.entries({ claude, codex, gemini })) {
    const entries = timestamps.map((timestamp, id) => {
      if (agent === "claude") return { timestamp, message: { content: [{ type: "tool_use", name: "Bash", id, input: { command: "sf org display" } }] } };
      if (agent === "codex") return { timestamp, type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: id, arguments: JSON.stringify({ cmd: "sf org display" }) } };
      return { timestamp, toolCalls: [{ name: "run_shell_command", args: { command: "sf org display" } }] };
    });
    await writeFile(paths[agent], agent === "gemini" ? JSON.stringify({ messages: entries }) : entries.map(entry => JSON.stringify(entry)).join("\n"));
    const stats = {};
    const records = await collect(reader({ home, since, stats }));
    assert.equal(records.length, 1, agent);
    assert.equal(stats.malformedEntries, 3, agent);
  }
  const report = await discover({ home, since });
  assert.equal(report.sfCalls, 3);
  assert.equal(report.diagnostics.malformedEntries, 9);
});

test("aggregate includes medians, coverage and conservative savings", async t => {
  const { home } = await fixture(t);
  const env = { SFD_SF_ROOT: join(home, "missing"), SFD_PLUGIN_PATHS_ONLY: "1", SFD_RUNTIME_DIR: join(home, "runtime") };
  const report = await discover({ home, since, window: "30d", env });
  assert.deepEqual(report.counts, { rewritable: 4, skipped: 4, unsupported: 1, legacy: 1, adopted: 3 });
  assert.equal(report.sfCalls, 10);
  assert.equal(report.sessions, 3);
  assert.deepEqual(report.estimates, { timeSavedMs: 5400, durationSamples: 2, outputChars: 24, outputSamples: 3, outputTokens: 6 });
  const query = report.commands.find(c => c.subcommand === "data query");
  assert.equal(query.count, 2);
  assert.equal(query.medianDurationMs, 3000);
  assert.equal(query.medianOutputChars, 10);
  assert.equal(query.medianOutputTokens, 2.5);
  assert.equal(report.diagnostics.malformedEntries, 2);
  assert.equal(report.commands.find(c => c.classification === "legacy").medianDurationMs, null);
  assert.equal(formatReport(report), [
    "sfd discover: 30d, 3 agents, 10 sf/sfdx calls in 3 sessions",
    "  rewritable now  4  (~0.1 min saved (2 samples); ~6 output tokens (3 samples))",
    "  skipped         4  sf output is piped or redirected without compatible JSON (unsupported redirection) 2 · asynchronous tests need --wait or --synchronous 1 · unsupported flag --verbose 1",
    "  not in sfd      2  force:org:list 1 · org create scratch 1 (legacy 1)",
    "  already sfd     3",
    "Top rewritable: data query 2 · org display 2",
    `Scan: 2 malformed, ${report.diagnostics.ignoredEntries} ignored entries, 0 unreadable files.`,
    "Durations include permission wait; savings assume 0.3 s/call. Tokens are chars/4.",
    "Output tokens are potential savings before sfd output, which is not measured. Missing samples are not extrapolated.",
    "Adoption counts each shell tool call once, using the first sf/sfdx invocation in compound calls.",
    "",
    "Loop fit (unported sf commands)",
    "  (none)"
  ].join("\n"));
});

async function writeJson(file, data) {
  await mkdir(resolve(file, ".."), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

test("loop fit excludes sf calls with flags before the command ID", () => {
  const catalog = {
    commands: new Map([["org:list", { id: "org:list", pluginProvides: false }]]),
    coveredIds: new Set(),
    maxDepth: 2
  };
  assert.deepEqual(observe("sf org list --json", catalog).commandIds, ["org:list"]);
  assert.deepEqual(observe("sf --json org list", catalog).commandIds, []);
});

test("loop fit ranks canonical unported sf commands across sessions using installed metadata", async t => {
  const { home } = await fixture(t);
  const runtime = join(home, "runtime");
  const data = join(home, "sf-data");
  const root = join(home, "sf-install", "node_modules", "@salesforce", "cli");
  const corePlugin = join(root, "..", "plugin-deploy");
  const registryPlugin = join(data, "node_modules", "audit-plugin");
  const linkedPlugin = join(home, "team-plugin");
  const echo = join(home, "echo-plugin");
  const env = { SFD_SF_ROOT: root, SF_DATA_DIR: data, SFD_PLUGIN_PATHS: echo, SFD_RUNTIME_DIR: runtime };
  await writeJson(join(root, "package.json"), { oclif: { plugins: ["@salesforce/plugin-deploy"] } });
  await writeJson(join(corePlugin, "package.json"), { name: "@salesforce/plugin-deploy" });
  await writeJson(join(corePlugin, "oclif.manifest.json"), { commands: {
    project: {}, "project:deploy:report": { aliases: ["old:deploy:report"] }, "org:display": {}
  } });
  await writeJson(join(data, "package.json"), { dependencies: { "audit-plugin": "1.0.0" }, oclif: { plugins: [{ root: linkedPlugin }] } });
  await writeJson(join(registryPlugin, "oclif.manifest.json"), { commands: { "audit:view": {} } });
  await writeJson(join(linkedPlugin, "oclif.manifest.json"), { commands: { "team:inspect": {} } });
  await mkdir(echo);
  const echoFixture = file => join("test", "fixtures", "plugins", "echo", file);
  for (const file of ["package.json", "ops.mjs", "oclif.manifest.json"]) await copyFile(echoFixture(file), join(echo, file));
  const transcripts = join(home, ".claude", "projects", "loop-fit");
  await mkdir(transcripts);
  for (const index of [1, 2, 3]) {
    const name = `loop-fit-${index}.jsonl`;
    const file = join(transcripts, name);
    await copyFile(join("test", "fixtures", "discover", name), file);
    await utimes(file, since, since);
  }
  await writeJson(join(runtime, "measurements.json"), { "project:deploy:report": 4, "echo:say": -1, "team:inspect": "8" });
  const options = { home, env, since, agents: ["claude"], top: 1 };
  const before = await discover(options);
  assert.deepEqual(before.loopFit, [
    {
      commandId: "project:deploy:report", sessions: 3, calls: 8, medianRepeatsPerSession: 2, p90RepeatsPerSession: 5,
      startupSeconds: 4, estimatedStartupSeconds: 32, pluginProvides: false, score: 24
    },
    {
      commandId: "echo:say", sessions: 1, calls: 2, medianRepeatsPerSession: 2, p90RepeatsPerSession: 2,
      startupSeconds: 3, estimatedStartupSeconds: 6, pluginProvides: true, score: 6
    },
    ...["audit:view", "project", "team:inspect"].map(commandId => ({
      commandId, sessions: 1, calls: 1, medianRepeatsPerSession: 1, p90RepeatsPerSession: 1,
      startupSeconds: 3, estimatedStartupSeconds: 3, pluginProvides: false, score: 3
    }))
  ]);
  assert.doesNotMatch(JSON.stringify(before), /secret-value|old:deploy:report/);
  const cache = join(runtime, "plugin-table.json");
  await assert.rejects(access(cache), { code: "ENOENT" });
  await copyFile(echoFixture("cli.json"), join(echo, "cli.json"));
  assert.equal(loadTable({ env }).plugins[0].commands.length, 1);
  await access(cache);
  const after = await discover(options);
  assert.deepEqual(after.loopFit, before.loopFit.filter(row => row.commandId !== "echo:say"));
  assert.deepEqual(after.counts, before.counts);
});

test("filters by timestamp, file mtime, agent and project path boundary", async t => {
  const { home, paths } = await fixture(t);
  assert.equal((await discover({ home, since: new Date("2026-10-21T12:00:08Z") })).sfCalls, 3);
  const filtered = await discover({ home, since, project: "/work/app/", agents: ["claude"] });
  assert.equal(filtered.counts.rewritable, 1, "sibling /work/application is excluded");
  await utimes(paths.claude, new Date(0), new Date(0));
  assert.equal((await discover({ home, since, agents: ["claude"] })).sfCalls, 0);
  assert.equal((await discover({ home, since: new Date("2027-01-01") })).sfCalls, 0);
});

test("missing stores, unknown shapes and malformed Gemini documents are harmless", async t => {
  const { home, paths } = await fixture(t);
  await writeFile(paths.gemini, "{broken");
  const report = await discover({ home, agents: ["gemini"] });
  assert.equal(report.diagnostics.malformedEntries, 1);
  await writeFile(paths.gemini, "null");
  assert.equal((await discover({ home, agents: ["gemini"] })).diagnostics.ignoredEntries, 1);
  assert.equal((await discover({ home: join(home, "missing") })).sfCalls, 0);
});

test("Gemini JSONL sessions use the last copy of each message and keep rewound calls", async t => {
  const { home, paths } = await fixture(t);
  const file = join(home, ".gemini/tmp/project/chats/session-2026-10-21T12-00-abcd.jsonl");
  await mkdir(resolve(file, ".."), { recursive: true });
  const shell = (command, result) => ({ name: "run_shell_command", args: { command }, ...(result === undefined ? {} : { result }) });
  const message = (id, toolCalls) => ({ id, timestamp: "2026-10-21T12:00:00Z", type: "gemini", content: "", toolCalls });
  await writeFile(file, [
    { sessionId: "s", projectHash: "h", startTime: "2026-10-21T12:00:00Z", cwd: "/work/app" },
    { id: "u", timestamp: "2026-10-21T12:00:00Z", type: "user", content: [{ text: "hi" }] },
    message("a", [shell("sf org display")]),
    { $set: { lastUpdated: "2026-10-21T12:00:01Z" } },
    message("a", [shell("sf org display", "abcdef")]),
    message("b", [shell("sfd org")]),
    { $rewindTo: "b" },
    { $set: { messages: [message("a", [shell("sf org display", "abcdef")])] } },
    message("c", [shell("sf data query -q 'SELECT Id FROM Account'")]),
    { future: true }
  ].map(entry => JSON.stringify(entry)).concat("{broken").join("\n"));
  await utimes(file, new Date("2026-10-22"), new Date("2026-10-22"));
  await rm(paths.gemini);
  const stats = {};
  const records = await collect(gemini({ home, since, stats }));
  assert.deepEqual(records.map(record => record.command), ["sf org display", "sfd org", "sf data query -q 'SELECT Id FROM Account'"]);
  assert.equal(records[0].outputChars, 6);
  assert.ok(records.every(record => record.durationMs === undefined), "no call timestamps");
  assert.ok(records.every(record => record.cwd === "/work/app" && record.session === file));
  assert.equal(stats.malformedEntries, 1);
  assert.ok(stats.ignoredEntries >= 2, "unknown record and user message");
});

test("Gemini durations come from lone calls stamped after their message", async t => {
  const { home, paths } = await fixture(t);
  const file = join(home, ".gemini/tmp/project/chats/session-2026-10-21T12-00-abcd.jsonl");
  await mkdir(resolve(file, ".."), { recursive: true });
  const shell = (command, timestamp) => ({ name: "run_shell_command", args: { command }, timestamp });
  const message = (id, timestamp, toolCalls) => ({ id, timestamp, type: "gemini", content: "", toolCalls });
  await writeFile(file, [
    { sessionId: "s", cwd: "/work/app" },
    message("a", "2026-10-21T12:00:00Z", [shell("sf org display", "2026-10-21T12:00:05Z")]),
    message("b", "2026-10-21T12:01:00Z", [shell("sf org display", "2026-10-21T12:01:09Z"), shell("sf org list", "2026-10-21T12:01:09Z")]),
    message("c", "2026-10-21T12:02:00Z", [shell("sf org display", "2026-10-21T12:01:59Z")]),
    message("d", undefined, [shell("sf org display", "2026-10-21T12:03:00Z")]),
    message("e", "2026-10-21T12:04:00Z", [shell("sf org display", "2026-10-21T12:04:00Z")]),
    message("f", "2026-10-21T12:05:00Z", [shell("sf org display", "2026-10-21T12:05:03Z"), { name: "read_file", args: { path: "x" }, timestamp: "2026-10-21T12:05:03Z" }]),
    message("g", 0, [shell("sf org display", "2026-10-21T12:06:00Z")])
  ].map(entry => JSON.stringify(entry)).join("\n"));
  await utimes(file, new Date("2026-10-22"), new Date("2026-10-22"));
  await rm(paths.gemini);
  const records = await collect(gemini({ home, since }));
  assert.deepEqual(records.map(record => record.durationMs), [5000, ...Array(7).fill(undefined)]);
  const report = await discover({ home, since, agents: ["gemini"] });
  assert.equal(report.estimates.durationSamples, 1);
  assert.equal(report.estimates.timeSavedMs, 4700);
});

test("Codex cmd arguments, argv, missing results and malformed arguments", async t => {
  const { home, paths } = await fixture(t);
  const entry = payload => JSON.stringify({ type: "response_item", timestamp: "2026-10-21", payload });
  await writeFile(paths.codex, [
    entry({ type: "function_call", name: "exec_command", call_id: "a", arguments: JSON.stringify({ cmd: "sf org display", workdir: "/work/app" }) }),
    entry({ type: "function_call", name: "shell", call_id: "b", arguments: JSON.stringify({ command: ["sf", "org", "display"] }) }),
    entry({ type: "function_call", name: "shell_command", arguments: "{broken" })
  ].join("\n"));
  const stats = {};
  const records = await collect(codex({ home, since, stats }));
  assert.equal(records.length, 2);
  assert.equal(records[0].cwd, "/work/app");
  assert.equal(classify(records[1].command).classification, "rewritable");
  assert.equal(stats.malformedEntries, 1);
  assert.equal((await collect(codex({ home, since, project: "/work/app" }))).length, 1);
});

test("CLI validates flags and reads fixtures locally without a daemon", async t => {
  const { home, paths } = await fixture(t);
  const runtime = join(home, "runtime");
  const root = join(home, "sf-install");
  const commandIds = Array.from({ length: 16 }, (_, i) => `audit:run-${String(i).padStart(2, "0")}`);
  await writeJson(join(root, "oclif.manifest.json"), { commands: Object.fromEntries(commandIds.map(id => [id, {}])) });
  const command = commandIds.map(id => `sf ${id}`).join("; ");
  const transcript = join(resolve(paths.claude, ".."), "loop-fit.jsonl");
  await writeJson(transcript, { timestamp: new Date(), message: { content: [{ type: "tool_use", name: "Bash", id: "a", input: { command } }] } });
  const run = (...args) => new Promise((resolveRun) => {
    const child = spawn(process.execPath, [resolve("bin/sfd.mjs"), "discover", ...args], {
      env: {
        ...process.env, HOME: home, USERPROFILE: home, SFD_RUNTIME_DIR: runtime,
        SFD_SF_ROOT: root, SFD_PLUGIN_PATHS_ONLY: "1", SFD_PLUGIN_PATHS: ""
      }
    });
    let stdout = "", stderr = "", error = null, settled = false;
    const finish = status => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr, error });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", err => { error = err; finish(null); });
    const timer = setTimeout(() => {
      error = Object.assign(new Error("discover CLI timed out"), { code: "ETIMEDOUT" });
      child.kill();
    }, 10000);
    child.on("close", status => finish(status));
  });
  const invalidArgs = [["--since", "x"], ["--agent", "other"], ["--top", "0"], ["--top", "1.5"], ["extra"], ["--since", "9".repeat(100) + "d"]];
  const invalidRuns = invalidArgs.map(args => run(...args));
  const resultRun = run("--since", "9999d", "--agent", "claude", "--agent", "codex", "--json", "--top", "1");
  const textCases = [[], ["--all"]];
  const textRuns = textCases.map(args => run("--since", "30d", "--agent", "claude", "--top", "1", ...args));
  const helpRun = run("--help");
  for (const result of await Promise.all(invalidRuns)) {
    assert.equal(result.status, 2, result.stderr);
  }
  const result = await resultRun;
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).agents, ["claude", "codex"]);
  assert.equal(JSON.parse(result.stdout).counts.adopted, 2);
  assert.deepEqual(JSON.parse(result.stdout).loopFit.map(row => row.commandId), commandIds);
  for (const [index, args] of textCases.entries()) {
    const text = await textRuns[index];
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /Loop fit \(unported sf commands\)/);
    assert.deepEqual(text.stdout.match(/audit:run-\d+/g), args.length ? commandIds : commandIds.slice(0, 15));
  }
  const help = await helpRun;
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--all/);
  await assert.rejects(access(runtime));
  assert.equal(discoverOptions({ since: "12h" }, Date.parse("2026-10-22")).since.toISOString(), "2026-10-21T12:00:00.000Z");
});


test("list classification shares partial rewrites and fixed skip reasons", () => {
  assert.equal(classify('S=$VAR; sf data query -q "$Q"; sf org display --json | jq .').classification, 'rewritable');
  assert.equal(classify('sf org display --json 2>&1 | jq PRIVATE').reason, 'stderr merged into consumed output');
});

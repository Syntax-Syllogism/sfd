import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SaxesParser } from "saxes";
import { Parser as TapParser } from "tap-parser";
import { createHandlers } from "../src/handlers.mjs";
import { sfEnvelope } from "../src/sf-json.mjs";

// Stand-ins for core and @salesforce/agents; `state` steers them, `calls` records them.
function fixture({ agentsMissing = false } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "sfd-agent-")));
  const calls = { queries: [], assigned: [], created: [], ended: [], started: [], sent: [], cleared: 0, cache: new Map(), writes: 0, cwds: [], configCwds: [], mock: [] };
  const state = { rows: {}, assign: () => {}, psl: () => ({ success: true }), sessions: ["s1"], listeners: {} };
  const conn = {
    getApiVersion: () => "67.0",
    singleRecordQuery: async q => {
      calls.queries.push(q);
      const row = state.row?.(q) ?? { Id: q.includes("FROM PermissionSetLicense") ? "0PL" : "005" };
      if (row instanceof Error) throw row;
      return row;
    },
    sobject: name => ({ create: async values => { calls.created.push({ name, values }); return state.psl(values); } })
  };

  class ScriptAgent {
    constructor() { this.preview = preview(this, { setMockMode: mode => calls.mock.push(mode) }); }
    compile() { return state.compile ?? { status: "success" }; }
    async publish(skip) {
      calls.skipRetrieve = skip;
      if (state.publishWarning) await state.onWarning(state.publishWarning);
      const { retrieved = 1, deployed = 1 } = state;
      state.listeners.scopedPostRetrieve?.({ retrieveResult: { response: { fileProperties: Array(retrieved).fill({ type: "Bot", fullName: "B" }) } } });
      state.listeners.scopedPostDeploy?.({ deployResult: { response: { details: { componentSuccesses: Array(deployed).fill({ componentType: "AiAuthoringBundle", fullName: "B_1" }) } } } });
      return { developerName: state.developerName ?? "B" };
    }
  }
  class ProductionAgent {
    constructor() { this.preview = preview(this); }
    getBotMetadata() { return { BotVersions: { records: state.versions ?? [] } }; }
    activate(version) { if (state.activateError) throw state.activateError; calls.activated = version; return { VersionNumber: version }; }
    deactivate() { return { VersionNumber: state.deactivated ?? 2 }; }
  }
  function preview(agent, extra = {}) {
    return {
      start: async options => { calls.cwds.push(process.cwd()); calls.started.push(options); await state.hold?.(); return { sessionId: state.startedSession ?? "new-session" }; },
      send: async message => { calls.sent.push([agent.sessionId, message]); return { messages: state.messages ?? [{ message: "hello" }] }; },
      end: async reason => {
        if (state.endFails === agent.sessionId) throw new Error(state.endMessage ?? "gone");
        calls.ended.push([agent.sessionId, reason]);
        agent.sessionId = undefined;
      },
      ...extra
    };
  }
  for (const Agent of [ScriptAgent, ProductionAgent]) Object.assign(Agent.prototype, {
    setSessionId(id) { this.sessionId = id; },
    getHistoryDir() { return state.historyDir ?? join(home, "history", this.sessionId); }
  });
  const agentsModule = {
    ScriptAgent, ProductionAgent,
    Agent: {
      init: async options => { if (state.initError) throw state.initError; return "aabName" in options ? new ScriptAgent() : new ProductionAgent(); },
      listRemote: async () => state.bots ?? [{ Id: "0Xx", DeveloperName: "Bot" }],
      create: async (connection, project, config) => { calls.config = config; calls.cwds.push(process.cwd()); return state.createResponse ?? { isSuccess: true }; }
    },
    AgentTest: {
      list: async () => state.tests ?? [],
      create: async (connection, apiName, spec, options) => { if (state.createTestError) throw state.createTestError; calls.testCreate = { apiName, spec, options, cwd: process.cwd() }; return state.createdTest?.(options) ?? { path: join(options.outputDir, `${apiName}.xml`), contents: "<xml/>" }; }
    },
    createAgentTester: async (connection, options) => {
      calls.tester = options;
      return { type: "testing-center", runner: {
        start: async () => { if (state.startError) throw state.startError; return { runId: state.runId ?? "4KB1" }; },
        poll: async () => { if (state.pollError) throw state.pollError; return state.results; },
        results: async () => { if (state.resultsError) throw state.resultsError; return state.results; }
      } };
    },
    convertTestResultsToFormat: async (results, format) => `${format} of ${results.subjectName}`,
    createPreviewSessionCache: async (agent, options) => { calls.sessionCache = options; },
    getCachedPreviewSessionIds: async () => state.sessions,
    validatePreviewSession: async () => { if (state.sessionError) throw state.sessionError; },
    removePreviewSessionCache: async agent => { calls.removed = [...(calls.removed ?? []), agent.sessionId]; },
    listCachedPreviewSessions: async () => state.cached ?? []
  };

  class TTLConfig {
    static async create() { return new this(); }
    set(key, value) { calls.cache.set(key, value); }
    unset(key) { calls.cache.delete(key); }
    has(key) { return calls.cache.has(key); }
    get(key) { return calls.cache.get(key); }
    getLatestKey() { return [...calls.cache.keys()].at(-1); }
    async write() { calls.writes++; }
  }
  // One object, as core's Lifecycle is one per process.
  const lifecycle = {
    on: (name, fn) => { state.listeners[name] = fn; },
    removeAllListeners: name => { delete state.listeners[name]; },
    onWarning: fn => { state.onWarning = fn; }
  };
  const org = { getUsername: () => "admin@example.test", getOrgId: () => "00D", getConnection: () => conn };
  const modules = {
    "@salesforce/core": {
      Org: { create: async () => org },
      AuthInfo: { create: async () => ({ getFields: () => ({ devHubUsername: "hub" }) }), listAllAuthorizations: async () => [] },
      // As core does, reads the project config of whatever process.cwd() is.
      ConfigAggregator: { create: async () => { calls.configCwds.push(process.cwd()); return { reload: async () => {}, getPropertyValue: () => undefined }; } },
      Connection: { create: async () => conn },
      User: { create: async () => ({ assignPermissionSets: async (id, names) => { calls.assigned.push([id, ...names]); await state.assign(id, names[0]); } }) },
      StateAggregator: { getInstance: async () => ({ aliases: { resolveUsername: name => name === "qa" ? "qa@example.test" : name } }), clearInstanceAsync: async () => {} },
      SfProject: { clearInstances: () => {}, resolve: async dir => ({ dir }) },
      Lifecycle: { getInstance: () => lifecycle },
      Global: { SF_STATE_FOLDER: ".sf" },
      TTLConfig,
      generateApiName: name => name.replaceAll(" ", "_")
    },
    "@salesforce/kit": { Duration: { seconds: n => n, minutes: n => n, days: n => n } },
    "@salesforce/agents": agentsModule,
    yaml: { parse: JSON.parse }
  };
  const handlers = createHandlers(undefined, {
    home, log: () => {}, env: { SFD_RUNTIME_DIR: join(home, "runtime"), SFD_POLICY: join(home, "policy.json") },
    load: name => {
      if (name === "@salesforce/agents" && agentsMissing) throw Object.assign(new Error(`Cannot find module '${name}'`), { code: "MODULE_NOT_FOUND" });
      assert.ok(modules[name], name);
      return modules[name];
    }
  });
  return { handlers, calls, state, home, conn, project: { org: "qa", cwd: home, projectDir: home } };
}

test("permission sets are assigned per user and name, and failures do not stop the rest", async () => {
  const { handlers, calls, state } = fixture();
  state.assign = (id, name) => { if (name === "Missing") throw Object.assign(new Error("boom"), { data: [{ message: "no such set", errorCode: "X" }] }); };
  const result = await handlers.orgAssignPermset({ names: ["Good", "Missing", "Bad' OR '1"], onBehalfOf: ["qa"] });
  assert.deepEqual(result.successes, [{ name: "qa", value: "Good" }]);
  assert.deepEqual(result.failures, [
    { name: "qa", message: "no such set", details: [{ message: "no such set", errorCode: "X", fields: [] }] },
    { name: "qa", message: "Invalid permission set name: Bad' OR '1" }
  ]);
  assert.match(calls.queries[0], /Username = 'qa@example.test'/);
  // The unsafe name never reaches core, which interpolates it into SOQL.
  assert.deepEqual(calls.assigned, [["005", "Good"], ["005", "Missing"]]);
  const envelope = sfEnvelope("orgAssignPermset", { status: 0, result });
  assert.equal(envelope.status, 68);
  assert.deepEqual(Object.keys(envelope.result), ["successes", "failures"]);
});

test("permission set assignment defaults to the org user and escapes usernames", async () => {
  const { handlers, calls } = fixture();
  assert.deepEqual((await handlers.orgAssignPermset({ names: ["A"] })).successes, [{ name: "admin@example.test", value: "A" }]);
  await handlers.orgAssignPermset({ names: ["A"], onBehalfOf: ["o'brien@example.test"] });
  assert.match(calls.queries.at(-1), /Username = 'o\\'brien@example.test'/);
});

test("an unknown user fails the command before anything is assigned", async () => {
  const { handlers, calls, state } = fixture();
  state.row = q => q.includes("'nobody'") ? new Error("No record found") : undefined;
  await assert.rejects(handlers.orgAssignPermset({ names: ["A"], onBehalfOf: ["qa", "nobody"] }), /No record found/);
  assert.deepEqual(calls.assigned, []);
});

test("a license already held is a success with a warning; a missing license fails each user", async () => {
  const { handlers, calls, state } = fixture();
  state.psl = () => { throw new Error("duplicate value found: PermissionSetLicenseAssign"); };
  state.row = q => q.includes("'Nope'") ? Object.assign(new Error("No record found"), { name: "SingleRecordQuery_NoRecords" }) : undefined;
  const result = await handlers.orgAssignPermsetLicense({ names: ["Held", "Nope"], onBehalfOf: ["qa"] });
  assert.deepEqual(result.successes, [{ name: "qa@example.test", value: "Held" }]);
  assert.deepEqual(result.failures, [{ name: "qa@example.test", message: "PermissionSetLicense not found: Nope" }]);
  assert.deepEqual(result.warnings, ['The user "qa@example.test" already has the Permission Set License "Held"']);
  assert.match(calls.queries[0], /DeveloperName = 'Held' OR MasterLabel = 'Held'/);
  assert.deepEqual(calls.created, [{ name: "PermissionSetLicenseAssign", values: { AssigneeId: "005", PermissionSetLicenseId: "0PL" } }]);
});

test("a license lookup that fails for another reason keeps its cause", async () => {
  for (const [name, message] of [["Error", "REQUEST_LIMIT_EXCEEDED: TotalRequests Limit exceeded."], ["SingleRecordQuery_MultipleRecords", "The query returned more than 1 record"]]) {
    const { handlers, state } = fixture();
    state.row = q => q.includes("'Broken'") ? Object.assign(new Error(message), { name }) : undefined;
    const result = await handlers.orgAssignPermsetLicense({ names: ["Broken", "Good"], onBehalfOf: ["qa"] });
    assert.deepEqual(result.failures, [{ name: "qa@example.test", message }]);
    assert.deepEqual(result.successes, [{ name: "qa@example.test", value: "Good" }]);
  }
});

test("a missing agents library fails only the agent operations", async () => {
  const { handlers } = fixture({ agentsMissing: true });
  await assert.rejects(handlers.agentTestList({}), /needs @salesforce\/agents/);
  assert.equal((await handlers.orgAssignPermset({ names: ["A"] })).successes.length, 1);
});

test("activate picks the latest inactive version and warns; a given version is used as is", async () => {
  const { handlers, calls, state } = fixture();
  state.versions = [{ VersionNumber: 1, Status: "Inactive" }, { VersionNumber: 2, Status: "Inactive" }, { VersionNumber: 3, Status: "Active" }];
  const picked = await handlers.agentActivate({ apiName: "Bot" });
  assert.deepEqual(picked.data, { success: true, version: 2 });
  assert.match(picked.warnings[0], /latest available version: 2/);
  assert.equal((await handlers.agentActivate({ apiName: "Bot", version: 1 })).data.version, 1);
  assert.equal(calls.activated, 1);
  await assert.rejects(handlers.agentDeactivate({ apiName: "Other" }), { name: "AgentNotFound" });
  assert.deepEqual((await handlers.agentDeactivate({ apiName: "Bot" })).data, { success: true, version: 2 });
});

test("create reads the spec, saves unless previewing, and restores the daemon's directory", async () => {
  const { handlers, calls, home, project } = fixture();
  const spec = join(home, "spec.yaml");
  const fields = { agentType: "customer", role: "r", companyName: "c", companyDescription: "d", topics: [{ name: "t" }] };
  writeFileSync(spec, JSON.stringify(fields));
  const before = process.cwd();
  await handlers.agentCreate({ ...project, name: "My Agent", spec });
  assert.equal(process.cwd(), before);
  assert.deepEqual(calls.cwds, [home]);
  assert.equal(calls.config.saveAgent, true);
  assert.equal(calls.config.agentSettings.agentApiName, "My_Agent");

  const preview = await handlers.agentCreate({ ...project, name: "My Agent", spec, preview: true });
  assert.equal(calls.config.saveAgent, undefined);
  assert.equal(JSON.parse(readFileSync(preview.data.previewFilePath, "utf8")).isSuccess, true);

  writeFileSync(spec, JSON.stringify({ ...fields, agentType: "robot" }));
  await assert.rejects(handlers.agentCreate({ ...project, name: "x", spec }), { name: "UsageError" });
});

test("compile errors come back as a result; publish lists components and drops its listeners", async () => {
  const { handlers, state, project } = fixture();
  state.compile = { status: "failure", errors: [{ errorType: "SyntaxError", description: "bad", lineStart: 2, colStart: 4 }] };
  const failed = await handlers.agentValidateBundle({ ...project, apiName: "B" });
  const envelope = sfEnvelope("agentValidateBundle", { status: 0, result: failed });
  assert.equal(envelope.status, 1);
  assert.equal(envelope.name, "CompileAgentScriptError");
  assert.equal(envelope.message, "SyntaxError: bad [Ln 2, Col 4]");
  assert.equal((await handlers.agentPublishBundle({ ...project, apiName: "B" })).error.name, "CompileAgentScriptError");

  state.compile = undefined;
  const published = await handlers.agentPublishBundle({ ...project, apiName: "B", verbose: true, skipRetrieve: true });
  assert.deepEqual(published.data, {
    success: true, botDeveloperName: "B", retrievedComponents: ["Bot:B"], deployedComponents: ["AiAuthoringBundle:B_1"],
    summary: { retrieved: 1, deployed: 1 }
  });
  assert.deepEqual(state.listeners, {});
});

const results = { status: "COMPLETED", subjectName: "Bot", testCases: [{ testNumber: 1, status: "COMPLETED", inputs: { utterance: "hi" }, testResults: [{ name: "topic_sequence_match", result: "FAILURE", expectedValue: "a", actualValue: "b" }] }] };

test("test run without a wait caches the job, and resume finishes it with the cached options", async () => {
  const { handlers, calls, state, home } = fixture();
  const outputDir = join(home, "out");
  assert.deepEqual((await handlers.agentTestRun({ apiName: "T", outputDir, resultFormat: "junit" })).data, { status: "NEW", runId: "4KB1" });
  assert.deepEqual(calls.cache.get("4KB1"), { runId: "4KB1", name: "T", outputDir, resultFormat: "junit", runnerType: "testing-center" });
  state.results = results;
  const resumed = await handlers.agentTestResume({ cwd: home, resultFormat: "human" });
  assert.equal(resumed.data.status, "COMPLETED");
  assert.equal(resumed.file, join(outputDir, "test-result-4KB1.xml"));
  assert.equal(readFileSync(resumed.file, "utf8"), "junit of Bot");
  assert.equal(calls.cache.size, 0);
});

test("a run whose report cannot be written stays resumable with its output options", async () => {
  const { handlers, calls, state, home } = fixture();
  const outputDir = join(home, "out");
  writeFileSync(outputDir, "a file where the directory should be");
  state.results = results;
  await assert.rejects(handlers.agentTestRun({ apiName: "T", outputDir, resultFormat: "junit", waitMinutes: 1 }), { code: "EEXIST" });
  assert.equal(calls.cache.size, 1);
  await assert.rejects(handlers.agentTestResume({ cwd: home }), { code: "EEXIST" });
  assert.equal(calls.cache.size, 1);
  rmSync(outputDir);
  const resumed = await handlers.agentTestResume({ cwd: home });
  assert.equal(resumed.file, join(outputDir, "test-result-4KB1.xml"));
  assert.equal(calls.cache.size, 0);
});

test("a poll timeout reports the run as in progress and keeps it cached", async () => {
  const { handlers, calls, state } = fixture();
  state.pollError = Object.assign(new Error("timed out"), { name: "PollingClientTimeout" });
  assert.deepEqual((await handlers.agentTestRun({ apiName: "T", waitMinutes: 1 })).data, { status: "IN_PROGRESS", runId: "4KB1" });
  assert.equal(calls.cache.size, 1);
  state.startError = new Error("Test suite not found");
  await assert.rejects(handlers.agentTestRun({ apiName: "T" }), { name: "TestNotFound" });
});

test("an errored test case fails run, resume and results, but not the results envelope", async () => {
  const { handlers, state } = fixture();
  // Its one check passes, so only the case status says it did not run properly.
  state.results = { ...results, testCases: [{ testNumber: 1, status: "ERROR", testResults: [{ name: "topic_sequence_match", result: "PASS" }] }] };
  const read = await handlers.agentTestResults({ jobId: "4KB1" });
  assert.equal(read.exitCode, 1);
  assert.equal(read.formatted, "status: COMPLETED\n#1 ERROR\npassed 0/1");
  // sf's `test results --json` succeeds here; its `run` and `resume` do not.
  assert.equal(sfEnvelope("agentTestResults", { status: 0, result: read }).status, 0);
  for (const [op, call] of [
    ["agentTestRun", () => handlers.agentTestRun({ apiName: "T", waitMinutes: 1 })],
    ["agentTestResume", () => handlers.agentTestResume({ jobId: "4KB1" })]
  ]) {
    const finished = await call();
    assert.equal(finished.exitCode, 1, op);
    assert.equal(sfEnvelope(op, { status: 0, result: finished }).status, 1, op);
  }

  state.results = results;
  assert.equal((await handlers.agentTestResults({ jobId: "4KB1" })).exitCode, 0);
});

test("test results are formatted compactly, and studio results get their own reports", async () => {
  const { handlers, state } = fixture();
  state.results = results;
  assert.equal((await handlers.agentTestResults({ jobId: "4KB1" })).formatted,
    "status: COMPLETED\n#1 FAIL hi\n  FAIL topic_sequence_match: expected a, got b\npassed 0/1");
  state.results = { status: "COMPLETED", testCases: [{ testNumber: 1, testScorerResults: [
    { scorerName: "good", scorerResponse: '{"status":"pass"}' },
    { scorerName: "bad", scorerResponse: '{"status":"FAIL","reasoning":"<no>"}' }
  ] }] };
  assert.match((await handlers.agentTestResults({ jobId: "3A21", resultFormat: "tap" })).formatted, /^TAP version 13\n1\.\.2\nok 1 1\.good\nnot ok 2 1\.bad/);
  assert.match((await handlers.agentTestResults({ jobId: "3A21", resultFormat: "junit" })).formatted, /<testsuite [^>]*failures="1"[\s\S]*<testcase [^>]*>\s*<failure message="bad: &lt;no&gt;" type="bad"\/>\s*<\/testcase>/);

  state.results = { status: "COMPLETED", testCases: [
    { testNumber: 1, testScorerResults: [{ scorerName: "good", scorerResponse: '{"status":"pass"}' }] },
    { testNumber: 2, testScorerResults: [] }
  ] };
  const report = (await handlers.agentTestResults({ jobId: "3A21", resultFormat: "junit" })).formatted;
  assert.match(report, /<testsuites [^>]*tests="2" failures="1">/);
  assert.match(report, /<testcase [^>]*name="1" [^>]*\/>\s*<testcase [^>]*name="2" [^>]*>\s*<failure message="No scorer results"\/>/);
  assert.equal((await handlers.agentTestResults({ jobId: "3A21", resultFormat: "tap" })).formatted,
    "TAP version 13\n1..2\nok 1 1.good\nnot ok 2 2\n  ---\n  message: No scorer results\n  ...");
});

/**
 * Reads the diagnostic blocks of a TAP report. Every line must stay inside its
 * block and hold a double-quoted scalar, which JSON reads the same way YAML does.
 * @param {string} report
 */
function tapDiagnostics(report) {
  const blocks = [];
  let block;
  for (const line of report.split("\n").slice(2)) {
    if (!block) {
      if (line === "  ---") block = {};
      else assert.match(line, /^(not )?ok \d+ /);
    } else if (line === "  ...") {
      blocks.push(block);
      block = undefined;
    } else {
      const field = /^ {2}(\w+): (".*")$/.exec(line);
      assert.ok(field, `not a quoted diagnostic field: ${JSON.stringify(line)}`);
      // YAML rejects these raw, or reads them as line breaks.
      assert.doesNotMatch(line, /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/);
      block[field[1]] = JSON.parse(field[2]);
    }
  }
  assert.equal(block, undefined, "unterminated diagnostic block");
  return blocks;
}

test("studio TAP diagnostics survive multiline text and YAML punctuation", async () => {
  const { handlers, state } = fixture();
  const failures = [
    { scorerName: "multiline", reasoning: "first line\nsecond: line\r\n  ...\nnot ok 9", actualValue: "Account: missing", expectedValue: "# not a comment" },
    { scorerName: "punctuation", reasoning: "- [a] {b} & *c !d |e >f %g @h `i`", actualValue: "\"quoted\" \\ 'single'", expectedValue: "trailing colon:" },
    { scorerName: "controls", reasoning: "tab\there\u0000\u007f\u0085\u009f\u2028\u2029\ufeff\uffff", actualValue: "", expectedValue: "null" }
  ];
  state.results = { status: "COMPLETED", testCases: [{ testNumber: 1, testScorerResults: failures.map(({ scorerName, ...response }) =>
    ({ scorerName, scorerResponse: JSON.stringify({ status: "FAIL", ...response }) })) }] };
  const report = (await handlers.agentTestResults({ jobId: "3A21", resultFormat: "tap" })).formatted;
  assert.deepEqual(tapDiagnostics(report), failures.map(f =>
    ({ message: f.reasoning, scorer: f.scorerName, actual: f.actualValue, expected: f.expectedValue })));
});

test("studio TAP test points keep their outcome whatever the scorer is named", async () => {
  const { handlers, state } = fixture();
  const names = ["custom # TODO", "custom # SKIP", "custom \\# TODO", "two\nnot ok 9 extra", "cr\r# TODO", "ls\u2028ok 9", "opens a subtest {"];
  const scorer = (/** @type {string} */ scorerName, /** @type {string} */ status) => ({ scorerName, scorerResponse: JSON.stringify({ status }) });
  state.results = { status: "COMPLETED", testCases: [
    { testNumber: 1, testScorerResults: names.map(name => scorer(name, "FAIL")) },
    { testNumber: 2, testScorerResults: names.map(name => scorer(name, "PASS")) }
  ] };
  const report = (await handlers.agentTestResults({ jobId: "3A21", resultFormat: "tap" })).formatted;
  const points = [];
  let summary;
  const parser = new TapParser(results => { summary = results; });
  parser.on("assert", point => points.push(point));
  parser.end(`${report}\n`);
  assert.deepEqual(points.map(p => [p.id, p.ok, Boolean(p.todo), Boolean(p.skip)]),
    [...names, ...names].map((_, i) => [i + 1, i >= names.length, false, false]));
  assert.deepEqual([summary.ok, summary.count, summary.pass, summary.fail, summary.todo, summary.skip],
    [false, names.length * 2, names.length, names.length, 0, 0]);
  assert.deepEqual(points.slice(0, names.length).map(p => p.diag.scorer), names);
});

test("studio JUnit stays well-formed when scorer values hold characters XML forbids", async () => {
  const { handlers, state } = fixture();
  const forbidden = "\u0000\u0001\u0008\u000b\u000c\u000e\u001f\udfff\ud800\ufffe\uffff";
  const allowed = "<&\"> \u007f\u0085\ud7ff\ue000\ufffd\u{1f600}\u{10ffff}";
  state.results = { status: `COMPLETED${forbidden}`, testCases: [{ testNumber: 1, testScorerResults: [
    { scorerName: `bad${forbidden}`, scorerResponse: JSON.stringify({ status: "FAIL", reasoning: `${forbidden}${allowed}` }) }
  ] }] };
  const report = (await handlers.agentTestResults({ jobId: "3A21", resultFormat: "junit" })).formatted;
  const elements = {};
  const parser = new SaxesParser();
  parser.on("error", error => { throw error; });
  parser.on("opentag", tag => { elements[tag.name] = tag.attributes; });
  parser.write(report).close();
  const replaced = "\ufffd".repeat(forbidden.length);
  assert.equal(elements.property.value, `COMPLETED${replaced}`);
  assert.equal(elements.failure.type, `bad${replaced}`);
  assert.equal(elements.failure.message, `bad${replaced}: ${replaced}${allowed}`);
});

test("test create refuses to replace an existing definition without --force-overwrite", async () => {
  const { handlers, calls, state, home } = fixture();
  state.tests = [{ fullName: "T" }];
  const args = { cwd: home, apiName: "T", spec: join(home, "spec.yaml") };
  await assert.rejects(handlers.agentTestCreate(args), { name: "AgentTestExists" });
  assert.equal(calls.testCreate, undefined);
  const created = await handlers.agentTestCreate({ ...args, forceOverwrite: true, testRunner: "agentforce-studio" });
  assert.equal(created.data.path, "force-app/main/default/aiTestingDefinitions/T.xml");
  assert.equal(calls.testCreate.cwd, home);
});

test("an open agent command does not move the directory other requests read config from", async () => {
  const { handlers, calls, state, home, project } = fixture();
  const caller = join(home, "caller");
  mkdirSync(caller);
  const daemon = process.cwd();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  state.hold = async () => {
    entered.resolve();
    await release.promise;
    calls.cwds.push(process.cwd(), resolve("relative"));
  };
  const pending = handlers.agentPreviewStart({ ...project, cwd: caller, apiName: "Bot" });
  await entered.promise;
  await handlers.orgList({});
  release.resolve();
  await pending;
  assert.deepEqual(calls.configCwds, [daemon]);
  assert.deepEqual(calls.cwds, [caller, caller, join(caller, "relative")]);
  assert.equal(process.cwd(), daemon);
});

test("preview start, send and end follow the agent's kind and cached sessions", async () => {
  const { handlers, calls, state, home, project } = fixture();
  await handlers.agentPreviewStart({ ...project, authoringBundle: "B", simulateActions: true });
  assert.deepEqual(calls.mock, ["Mock"]);
  assert.deepEqual(calls.sessionCache, { displayName: "B", sessionType: "simulated" });
  assert.deepEqual(calls.cwds, [home]);
  const published = await handlers.agentPreviewStart({ ...project, apiName: "Bot", useLiveActions: true });
  assert.equal(calls.sessionCache.sessionType, "published");
  assert.match(published.warnings[0], /always use real actions/);

  assert.deepEqual((await handlers.agentPreviewSend({ ...project, apiName: "Bot", utterance: "hi" })).data,
    { messages: [{ message: "hello" }], agentApiName: "Bot", sessionId: "s1" });
  state.sessions = ["s1", "s2"];
  await assert.rejects(handlers.agentPreviewSend({ ...project, apiName: "Bot", utterance: "hi" }), { name: "PreviewSessionAmbiguous" });
  assert.equal((await handlers.agentPreviewEnd({ ...project, apiName: "Bot", sessionId: "s2" })).data.tracesPath, join(home, "history", "s2"));
  assert.deepEqual(calls.ended, [["s2", "UserRequest"]]);
  assert.deepEqual(calls.removed, ["s2"]);
  state.sessions = [];
  await assert.rejects(handlers.agentPreviewSend({ ...project, apiName: "Bot", utterance: "hi" }), { name: "PreviewSessionNotFound" });
});

test("ending every session reports the ones that failed with exit 68", async () => {
  const { handlers, state, project } = fixture();
  state.cached = [{ agentId: "B", sessions: [{ sessionId: "a", sessionType: "live" }, { sessionId: "b", sessionType: "live" }] }];
  state.endFails = "b";
  const result = await handlers.agentPreviewEnd({ ...project, all: true });
  assert.equal(result.exitCode, 68);
  assert.deepEqual(result.data.ended.map(s => s.sessionId), ["a"]);
  const envelope = sfEnvelope("agentPreviewEnd", { status: 0, result });
  assert.equal(envelope.status, 68);
  assert.equal(envelope.name, "PreviewEndPartialFailure");
  assert.match(envelope.message, /Failed to end 1 session\(s\): \[b: gone\]/);
});

test("warnings the library emits are listed with the result of the operation that raised them", async () => {
  const { handlers, state, project } = fixture();
  state.publishWarning = "no model_config block";
  const published = await handlers.agentPublishBundle({ ...project, apiName: "B" });
  assert.deepEqual(published.warnings, ["no model_config block"]);
  assert.deepEqual(sfEnvelope("agentPublishBundle", { status: 0, result: published }).warnings, ["no model_config block"]);
  state.publishWarning = undefined;
  assert.equal((await handlers.agentPublishBundle({ ...project, apiName: "B" })).warnings, undefined);
});

test("failed calls carry sf's name, exit code and actions in the sf envelope only", async () => {
  const { handlers, state, project } = fixture();
  const envelope = async (command, call) => {
    const error = await call.then(() => assert.fail("expected a failure"), e => e);
    return sfEnvelope(command, { status: 1, name: error.name, message: error.message, actions: error.actions });
  };
  state.startError = new Error("boom");
  const started = await envelope("agentTestRun", handlers.agentTestRun({ apiName: "T" }));
  assert.deepEqual([started.name, started.status, started.message, started.actions], ["TestStartFailed", 4, "Failed to start test: boom", ["boom"]]);
  state.startError = new Error("Test suite not found");
  const missing = await envelope("agentTestRun", handlers.agentTestRun({ apiName: "T" }));
  assert.equal(missing.status, 2);
  assert.deepEqual(missing.actions, ['Try running "sfd agent test list -o admin@example.test" to see available options']);

  state.initError = new Error("No record found for SELECT Id FROM BotDefinition");
  for (const call of [
    () => handlers.agentPreviewSend({ ...project, apiName: "Nope", utterance: "hi" }),
    () => handlers.agentPreviewEnd({ ...project, apiName: "Nope" })
  ]) assert.equal((await envelope("agentPreviewSend", call())).name, "AgentNotFound");
  // As in sf, `start` lets a load failure that does not say "not found" through.
  await assert.rejects(handlers.agentPreviewStart({ ...project, apiName: "Nope" }), /No record found/);
  state.initError = undefined;

  state.sessions = ["a", "b"];
  const ambiguous = await envelope("agentPreviewSend", handlers.agentPreviewSend({ ...project, apiName: "Bot", utterance: "hi" }));
  assert.deepEqual([ambiguous.name, ambiguous.status, ambiguous.actions], ["PreviewSessionAmbiguous", 5, undefined]);
});

test("preview sessions list the project's cache without an org", async () => {
  const { handlers, state, home } = fixture();
  state.cached = [{ agentId: "B", displayName: "Bee", sessions: [{ sessionId: "a", timestamp: "t", sessionType: "live" }] }];
  assert.deepEqual((await handlers.agentPreviewSessions({ projectDir: home })).data,
    [{ agentId: "B", displayName: "Bee", sessionId: "a", timestamp: "t", sessionType: "live" }]);
});

// Contract with upstream: the real operations, given what sf's libraries returned
// in the recorded runs, must produce the envelope sf printed.
const captured = name => JSON.parse(readFileSync(new URL(`./fixtures/sf-json/${name}.json`, import.meta.url), "utf8"));
const USER = "user1@example.com";

/** The envelope sfd prints, with its command name and this fake's user put as sf's. */
async function envelope(op, call) {
  let response;
  try { response = { status: 0, result: await call() }; }
  catch (error) { response = { status: 1, name: error.name, message: error.message, actions: error.actions }; }
  return JSON.parse(JSON.stringify(sfEnvelope(op, response)).replaceAll("sfd agent", "sf agent").replaceAll("admin@example.test", USER));
}
const thrown = (message, name = "Error") => Object.assign(new Error(message), { name });
const assign = (handlers, op, names, user = USER) => () => handlers[op]({ names, onBehalfOf: [user] });

for (const [name, setup] of /** @type {[string, (f: ReturnType<typeof fixture>, expected: any) => [string, () => Promise<any>]][]} */ ([
  ["org-assign-permset", ({ handlers }) => ["orgAssignPermset", assign(handlers, "orgAssignPermset", ["Capture_One"])]],
  ...["org-assign-permset-partial", "org-assign-permset-fail", "org-assign-permset-duplicate"].map(name => [name, ({ handlers, state }, { result }) => {
    const failing = name.endsWith("duplicate") ? ["Capture_One"] : ["Nope_Set"];
    state.assign = (id, permSet) => { if (failing.includes(permSet)) throw thrown(result.failures[0].message); };
    return ["orgAssignPermset", assign(handlers, "orgAssignPermset", [...result.successes.map(s => s.value), ...failing])];
  }]),
  ...["org-assign-permsetlicense", "org-assign-permsetlicense-duplicate", "org-assign-permsetlicense-partial", "org-assign-permsetlicense-fail"].map(name => [name, ({ handlers, state }, { result, warnings }) => {
    if (warnings.length) state.psl = () => { throw thrown("duplicate value found: PermissionSetLicenseAssign"); };
    state.row = q => q.includes("'Nope_Psl'") ? thrown("No record found", "SingleRecordQuery_NoRecords") : undefined;
    const missing = result.failures.length ? ["Nope_Psl"] : [];
    return ["orgAssignPermsetLicense", assign(handlers, "orgAssignPermsetLicense", [...result.successes.map(s => s.value), ...missing])];
  }]),
  ["agent-activate", ({ handlers }) => ["agentActivate", () => handlers.agentActivate({ apiName: "Bot", version: 1 })]],
  ["agent-activate-auto", ({ handlers, state }) => {
    state.versions = [1, 2, 3].map(VersionNumber => ({ VersionNumber, Status: "Inactive" }));
    return ["agentActivate", () => handlers.agentActivate({ apiName: "Bot" })];
  }],
  ["agent-activate-not-found", ({ handlers }) => ["agentActivate", () => handlers.agentActivate({ apiName: "Nope_Agent" })]],
  ["agent-activate-failed", ({ handlers, state }, { actions }) => {
    state.activateError = thrown(actions[0]);
    return ["agentActivate", () => handlers.agentActivate({ apiName: "Bot", version: 99 })];
  }],
  ["agent-deactivate", ({ handlers, state }, { result }) => { state.deactivated = result.version; return ["agentDeactivate", () => handlers.agentDeactivate({ apiName: "Bot" })]; }],
  ["agent-deactivate-not-found", ({ handlers }) => ["agentDeactivate", () => handlers.agentDeactivate({ apiName: "Nope_Agent" })]],
  ...["agent-create", "agent-create-preview"].map(name => [name, ({ handlers, state, home, project }, { result }) => {
    const spec = join(home, "spec.yaml");
    writeFileSync(spec, JSON.stringify({ agentType: "customer", role: "r", companyName: "c", companyDescription: "d", topics: [{ name: "t" }] }));
    const { previewFilePath, ...response } = result;
    state.createResponse = response;
    return ["agentCreate", () => handlers.agentCreate({ ...project, name: "A", spec, preview: Boolean(previewFilePath) })];
  }]),
  ["agent-validate", ({ handlers, project }) => ["agentValidateBundle", () => handlers.agentValidateBundle({ ...project, apiName: "B" })]],
  ["agent-validate-compile-error", ({ handlers, state, project }, { data }) => {
    state.compile = { status: "failure", errors: data.errors };
    return ["agentValidateBundle", () => handlers.agentValidateBundle({ ...project, apiName: "B" })];
  }],
  ["agent-validate-not-found", ({ handlers, state, project }, { name, message }) => {
    state.initError = thrown(message, name);
    return ["agentValidateBundle", () => handlers.agentValidateBundle({ ...project, apiName: "Nope_Agent" })];
  }],
  ["agent-publish", ({ handlers, state, project }, { result, warnings }) => {
    Object.assign(state, result.summary, { developerName: result.botDeveloperName, publishWarning: warnings[0] });
    return ["agentPublishBundle", () => handlers.agentPublishBundle({ ...project, apiName: "Capture_Agent" })];
  }],
  ["agent-publish-compile-error", ({ handlers, state, project }, { data }) => {
    state.compile = { status: "failure", errors: data.errors };
    return ["agentPublishBundle", () => handlers.agentPublishBundle({ ...project, apiName: "B" })];
  }],
  ["agent-test-list", ({ handlers, state }, { result }) => { state.tests = result; return ["agentTestList", () => handlers.agentTestList({})]; }],
  ...["agent-test-create", "agent-test-create-preview"].map(name => [name, ({ handlers, state, home }, { result }) => {
    const preview = name.endsWith("preview");
    // The library returns an absolute path; sf prints a deployed one relative to the project.
    state.createdTest = () => ({ path: preview ? result.path : join(home, result.path), contents: result.contents });
    return ["agentTestCreate", () => handlers.agentTestCreate({ cwd: home, apiName: "T", spec: join(home, "spec.yaml"), preview })];
  }]),
  ["agent-test-create-failed", ({ handlers, state, home }, { actions }) => {
    state.createTestError = thrown(actions[0]);
    return ["agentTestCreate", () => handlers.agentTestCreate({ cwd: home, apiName: "T", spec: join(home, "spec.yaml") })];
  }],
  ["agent-test-run", ({ handlers, state }, { result }) => { state.runId = result.runId; return ["agentTestRun", () => handlers.agentTestRun({ apiName: "T" })]; }],
  ["agent-test-run-wait", ({ handlers, state }, { result }) => {
    Object.assign(state, { runId: result.runId, results: result });
    return ["agentTestRun", () => handlers.agentTestRun({ apiName: "T", waitMinutes: 1 })];
  }],
  ["agent-test-run-not-found", ({ handlers, state }) => {
    state.startError = thrown("Test suite not found");
    return ["agentTestRun", () => handlers.agentTestRun({ apiName: "Nope_Test" })];
  }],
  ["agent-test-resume", ({ handlers, state, home }, { result }) => {
    state.results = result;
    return ["agentTestResume", () => handlers.agentTestResume({ cwd: home, jobId: result.runId })];
  }],
  ["agent-test-resume-failed", ({ handlers, state, home }, { actions }) => {
    state.pollError = thrown(actions[0]);
    return ["agentTestResume", () => handlers.agentTestResume({ cwd: home, jobId: "4KBbad" })];
  }],
  ["agent-test-results", ({ handlers, state }, { result }) => { state.results = result; return ["agentTestResults", () => handlers.agentTestResults({ jobId: "4KB1" })]; }],
  ["agent-test-results-failed", ({ handlers, state }, { actions }) => {
    state.resultsError = thrown(actions[0]);
    return ["agentTestResults", () => handlers.agentTestResults({ jobId: "4KB1" })];
  }],
  ["agent-preview-start", ({ handlers, state, project }, { result }) => {
    state.startedSession = result.sessionId;
    return ["agentPreviewStart", () => handlers.agentPreviewStart({ ...project, apiName: result.agentApiName })];
  }],
  ["agent-preview-send", ({ handlers, state, project }, { result }) => {
    Object.assign(state, { sessions: [result.sessionId], messages: result.messages });
    return ["agentPreviewSend", () => handlers.agentPreviewSend({ ...project, apiName: result.agentApiName, utterance: "hi" })];
  }],
  ["agent-preview-send-not-found", ({ handlers, state, project }) => {
    state.initError = thrown("No record found");
    return ["agentPreviewSend", () => handlers.agentPreviewSend({ ...project, apiName: "Nope_Agent", utterance: "hi" })];
  }],
  ["agent-preview-send-no-session", ({ handlers, state, project }) => {
    state.sessions = [];
    return ["agentPreviewSend", () => handlers.agentPreviewSend({ ...project, apiName: "Bot", utterance: "hi" })];
  }],
  ["agent-preview-send-invalid-session", ({ handlers, state, project }) => {
    state.sessionError = thrown("no such session");
    return ["agentPreviewSend", () => handlers.agentPreviewSend({ ...project, apiName: "Bot", utterance: "hi", sessionId: "00000000-0000-0000-0000-000000000000" })];
  }],
  ["agent-preview-end", ({ handlers, state, project }, { result }) => {
    Object.assign(state, { sessions: [result.sessionId], historyDir: result.tracesPath });
    return ["agentPreviewEnd", () => handlers.agentPreviewEnd({ ...project, apiName: "Bot" })];
  }],
  ["agent-preview-end-partial", ({ handlers, state, project }, { message }) => {
    const [, failed, reason] = /\[([\w-]+): ([^\]]+)\]/.exec(message);
    const [, ended] = /session\(s\): \[([\w-]+)\]/.exec(message);
    Object.assign(state, { sessions: [failed, ended], endFails: failed, endMessage: reason });
    return ["agentPreviewEnd", () => handlers.agentPreviewEnd({ ...project, apiName: "Bot", all: true })];
  }],
  ["agent-preview-sessions", ({ handlers, state, home }, { result }) => {
    state.cached = result.map(({ agentId, displayName, ...session }) => ({ agentId, displayName, sessions: [session] }));
    return ["agentPreviewSessions", () => handlers.agentPreviewSessions({ projectDir: home })];
  }]
])) test(`sf capture: ${name}`, async () => {
  const context = fixture();
  const expected = captured(name);
  const [op, call] = setup(context, expected);
  const actual = await envelope(op, call);
  // The preview file is named after the moment it was written.
  if (expected.result?.previewFilePath) {
    assert.match(actual.result.previewFilePath, /A_Preview_[\dT.-]+Z\.json$/);
    actual.result.previewFilePath = expected.result.previewFilePath;
  }
  assert.deepEqual(actual, expected);
});

// The two differences: these messages quote each tool's own query text.
for (const [name, op] of [["org-assign-permset-unknown-user", "orgAssignPermset"], ["org-assign-permsetlicense-unknown-user", "orgAssignPermsetLicense"]]) test(`sf capture: ${name}`, async () => {
  const { handlers, state } = fixture();
  state.row = q => q.includes("nobody@") ? thrown(`No record found for ${q}`, "SingleRecordQuery_NoRecords") : undefined;
  const actual = await envelope(op, assign(handlers, op, ["A"], "nobody@example.invalid"));
  const expected = captured(name);
  const messages = [actual, expected].map(e => e.result ? e.result.failures[0] : e);
  for (const holder of messages) {
    assert.match(holder.message, /^No record found for select Id from User where Username ?= ?'nobody@example.invalid'$/i);
    delete holder.message;
  }
  assert.deepEqual(actual, expected);
});

test("every capture is compared with sfd's output", () => {
  const source = readFileSync(new URL(import.meta.url), "utf8");
  const names = readdirSync(new URL("./fixtures/sf-json/", import.meta.url)).filter(file => /^(agent|org-assign)-.*\.json$/.test(file)).map(file => file.slice(0, -5));
  // Usage errors are compared through the CLI, in sf-json.test.mjs.
  assert.deepEqual(names.filter(name => !name.endsWith("-usage") && !source.includes(`"${name}"`)), []);
});

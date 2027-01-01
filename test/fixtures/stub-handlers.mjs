// Stand-in for src/handlers.mjs so the CLI and daemon lifecycle can be tested without an org.
import { createPluginHandler } from "../../src/plugin/handler.mjs";
import { checkPolicy, loadPolicy } from "../../src/policy.mjs";
import { paths } from "../../src/paths.mjs";
import { serial, metadataSuggestion } from "../../src/handlers.mjs";
import { createJobStore } from "../../src/jobs.mjs";
import { results as agentTestResults } from "../../src/ops/agent-test.mjs";
import { UsageError } from "../../src/usage-error.mjs";
export function createHandlers(root, { supervisor, jobs = createJobStore() } = {}) {
  const pluginRaw = supervisor ? createPluginHandler({ supervisor, projectQueue: serial(), suggest: metadataSuggestion,
    policyCheck: input => input.alias === "policy-prod" ? checkPolicy({ ...input, policy: loadPolicy(), runtimeDir: paths().dir }) : { decision: "allow" },
    resolveOrg: async alias => ({ alias, username: `${alias}@example.com`, apiVersion: "62.0", type: "unknown" }) }) : undefined;
  const deploySync = async ({ sourcePaths, metadata, checkOnly }, { signal, emit } = {}) => {
    if (metadata?.includes("ApexClass:Slow")) {
      emit?.({ event: "progress", phase: "InProgress", done: 1, total: 2, message: "deploying" });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 120_000);
        const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error("Client disconnected; stopped waiting"), { name: "Aborted" })); };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return { success: true, sourcePaths, checkOnly };
  };
  const testSync = async args => {
    if (args.synchronous && !args.logs) return { ...args, testsRan: 1, passing: 1, failing: 0, outcome: "Passed", testExecutionTimeInMs: 12, setupFailures: [], failures: [] };
    if (args.logs) return { ...args, testsRan: 1, passing: 0, failing: 1, outcome: "Failed", setupFailures: [], failures: [],
      logs: [{ id: "07L000000000001", operation: "test", status: "Failed", body: "x|USER_DEBUG|[1]|DEBUG|hello" }] };
    throw Object.assign(new Error("org unreachable"), { name: "ConnectionError" });
  };
  const reports = { json: '{"status":"COMPLETED"}', junit: '<?xml version="1.0"?>\n<testsuites></testsuites>', tap: "TAP version 14\n1..0", human: "0 test cases" };
  const completedTest = async ({ resultFormat = "human" }) => ({ data: { status: "COMPLETED", runId: "4KB1" }, formatted: reports[resultFormat], exitCode: 0 });
  // The real operation, over a Testing Center run with a case that errored.
  const erroredRun = { status: "COMPLETED", subjectName: "Bot", testCases: [{ testNumber: 1, status: "ERROR", testResults: [] }] };
  const agents = () => ({ createAgentTester: async () => ({ runner: { results: async () => erroredRun } }) });
  return {
    agentTestResults: args => agentTestResults.run({ agents }, args),
    agentTestRun: completedTest,
    agentTestResume: completedTest,
    ...(pluginRaw ? { plugin: async (args, transport) => {
      if (args.async) {
        if (args.mode === "plan") throw new UsageError("--async cannot be combined with --plan.");
        return jobs.start({ op: "plugin", operation: args.operation, org: args.targetOrg, run: jobCtx => pluginRaw(args, { signal: jobCtx.signal, emit: jobCtx.emit }) });
      }
      return pluginRaw(args, transport);
    } } : {}),
    jobStatus: async ({ id }) => {
      const job = jobs.get(id);
      if (!job) throw Object.assign(new Error(`Job not found: ${id}`), { name: "JobNotFound", errorCode: "job-not-found" });
      return job;
    },
    jobWait: async ({ id, timeoutMinutes }, { signal, emit } = {}) => {
      const job = await jobs.wait(id, { timeoutMs: timeoutMinutes !== undefined ? timeoutMinutes * 60_000 : undefined, signal, emit });
      if (!job) throw Object.assign(new Error(`Job not found: ${id}`), { name: "JobNotFound", errorCode: "job-not-found" });
      return job;
    },
    jobCancel: async ({ id }) => {
      const outcome = await jobs.cancel(id);
      if (!outcome) throw Object.assign(new Error(`Job not found: ${id}`), { name: "JobNotFound", errorCode: "job-not-found" });
      return outcome;
    },
    jobList: async () => ({ jobs: jobs.list() }),
    org: async ({ org }) => ({ alias: org }),
    orgAssignPermset: async ({ names }) => ({ successes: [{ name: "user", value: names[0] }],
      failures: names.slice(1).map(name => ({ name: "user", message: `no ${name}` })) }),
    agentPreviewEnd: async () => ({ data: { ended: [{ sessionId: "a", tracesPath: "/traces/a" }] },
      error: { name: "PreviewEndPartialFailure", message: "Failed to end 1 session(s)" }, exitCode: 68 }),
    orgList: async args => {
      if ("org" in args) throw new Error("Unexpected target org");
      return { orgs: [{ alias: args.all ? "all" : "dev", username: "user", type: "Org", isDefault: true,
        ...(args.status ? { status: "Connected" } : {}) }], hiddenExpired: 0 };
    },
    listMetadataTypes: async () => ({ types: [{ name: "ApexClass", inFolder: false, children: [] }], apiVersion: "67.0", cached: true }),
    listMetadata: async args => {
      if (args.types.includes("ApexClas")) throw Object.assign(new Error("Unknown metadata type: ApexClas. Did you mean ApexClass?"), { name: "UsageError" });
      return { ...args, groups: args.types.map(type => ({ type, members: [{ fullName: args.folder ? `${args.folder}/Name` : "Name", manageableState: "unmanaged" }] })) };
    },
    rest: async ({ method, url }) => (url === "/empty" ? undefined : url === "/blank" ? "" : { method, url }),
    ping: async () => ({ pong: true }),
    triggerError: async ({ kind }) => { setImmediate(() => { if (kind === "rejection") Promise.reject(new Error("test rejection")); else throw new Error("test exception"); }); return "scheduled"; },
    slow: async (req, { emit }) => { emit({ event: "started" }); await new Promise(resolve => setTimeout(resolve, 200)); return "done"; },
    status: async () => ({ pid: process.pid, uptimeSeconds: 0, orgs: [] }),
    reload: async () => ({ reloaded: true }),
    describe: async ({ sobject, raw }) => ({ name: sobject, fields: [], ...(raw ? { full: true } : {}) }),
    impact: async ({ target, dml, org, inactive, fresh, graph }) => {
      const [object, field] = target.split(".");
      if (object === "Unknown") throw Object.assign(new Error("Unknown object: Unknown."), { name: "UsageError" });
      return {
        target: { object, field }, op: dml ?? "all", org, inactive, fresh, cached: false, phases: [], apex: [], other: {},
        coverage: { dependencyApi: "ok", crossObject: "partial", notes: [], notInspected: [] }, warnings: ["Flow Test: metadata unavailable"],
        ...(graph && { graph: {
          nodes: [{ id: "target", label: target }], edges: [], coverage: [`Fixture format ${graph}`]
        } })
      };
    },
    record: async ({ id, org, allFields, history }) => ({
      id, org, allFields, sobject: "Account", name: "Acme",
      modified: { date: null, by: { kind: "unknown" } },
      fields: [{ name: "Unset__c", label: "Unset", type: "string", value: null }],
      hidden: { null: 1, noAccess: 0 },
      history: { status: history ? "empty" : "skipped", object: "AccountHistory", trackedFields: [], limit: history, rows: [], sameSecondChanges: 0 },
      warnings: []
    }),
    query: async ({ org, q, limit, raw }) => {
      if (q === "inspect-limit") return { totalSize: 1, done: true, records: [{ limit: limit ?? null }] };
      if (q === "bad") throw Object.assign(new Error("Invalid field"), { name: "INVALID_FIELD", errorCode: "INVALID_FIELD" });
      if (q === "empty") return { totalSize: 0, done: true, records: [] };
      if (q === "rows") {
        const records = [{ Name: "A", Owner: { Name: "User" } }, { Name: "B", Owner: null }];
        return { totalSize: 5012, done: false, records: records.slice(0, limit), ...(limit ? { truncated: true } : {}) };
      }
      return { totalSize: 1, done: true, records: [{ org, q, ...(raw ? { attributes: { type: "Account" } } : {}) }] };
    },
    apex: async ({ body, org, confirm }) => {
      if (org === "policy-prod" || org === "policy-deny") {
        const policy = loadPolicy();
        if (org === "policy-deny") policy.rules.production["org-write"] = "deny";
        checkPolicy({ operation: "apex", username: "user@example.com", alias: org, options: { org, body },
          effects: ["org-write"], orgType: "production", policy, runtimeDir: paths().dir, confirm });
      }
      return body.includes("bad")
        ? { compiled: false, success: false, diagnostic: [{ compileProblem: "Unexpected token", lineNumber: 1, columnNumber: 1 }] }
        : { compiled: true, success: true, logs: "x|USER_DEBUG|[1]|DEBUG|hi" };
    },
    deploy: async (args, transport) => args.async
      ? jobs.start({ op: "deploy", org: args.org, run: jobCtx => deploySync(args, jobCtx) })
      : deploySync(args, transport),
    retrieve: async args => {
      if (args.org === "untracked") throw Object.assign(new Error("retrieve needs -d, -m or -x on an org without source tracking."), { name: "UsageError" });
      return { ...args, success: args.org !== "conflict" || Boolean(args.ignoreConflicts), status: "Succeeded", files: [], warnings: [],
        conflicts: args.org === "conflict" && !args.ignoreConflicts ? [{ type: "ApexClass", fullName: "Foo" }] : [] };
    },
    tracking: async args => {
      if (args.org === "untracked") throw Object.assign(new Error("tracking requires an org with source tracking."), { name: "UsageError" });
      return { ...args, local: [], remote: [], conflicts: [] };
    },
    logs: async args => ({ ...args, records: [{ Id: "07L000000000001", StartTime: "2026-10-22T14:02:11.000Z", Operation: "test", Status: "Success", LogLength: 2048, DurationMilliseconds: 30 }],
      trace: args.noTrace ? undefined : args.user === "scheduled" ? { username: "agent", action: "skipped", expires: "2026-10-22T14:02:11.000Z", notice: "Partial debug log coverage: scheduled." }
        : { username: "agent", id: "7tf", expires: "2026-10-22T14:32:11.000Z" } }),
    logGet: async args => {
      if (args.id === "missing") throw Object.assign(new Error("No debug logs found."), {
        trace: { username: "agent", id: "7tf", expires: "2026-10-22T14:32:11.000Z" }
      });
      return ({ ...args, id: "07L000000000001", operation: "test", status: "Failed", duration: 30, length: 2048,
      body: "x|EXECUTION_STARTED\n" + "x|USER_DEBUG|[1]|DEBUG|hello" });
    },
    test: async args => args.async
      ? jobs.start({ op: "test", org: args.org, run: () => testSync(args) })
      : testSync(args)
  };
}

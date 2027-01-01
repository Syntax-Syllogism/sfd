// agent test list, run, results, resume and create.
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { EFFECTS } from "./effects.mjs";
import { agentConnection, clearMetadataCaches, failedCall, inDirectory, namedError } from "./agent-util.mjs";
import { testCache } from "./agent-test-cache.mjs";
import { formatAgentTest, formatStudioReport } from "../format.mjs";
import { abortable, disconnected } from "../sf-util.mjs";
import { LIMIT_ERRORS } from "../limit.mjs";

/** @typedef {import("../types.js").OpContext} OpContext */
/** @typedef {import("../types.js").AgentTestOutput} AgentTestOutput */

const EXTENSIONS = { human: "txt", json: "json", junit: "xml", tap: "txt" };

/**
 * sf's rule for a run that could not execute: a Testing Center case in ERROR.
 * Agentforce Studio cases carry no status, and a failed assertion does not count.
 * @param {any} response
 */
const exitCodeFor = response => "subjectName" in response && response.testCases.some((/** @type {any} */ c) => c.status === "ERROR") ? 1 : 0;

/**
 * Formats results and writes them when an output directory was asked for.
 * @param {OpContext} ctx
 * @param {any} response
 * @param {string} runId
 * @param {AgentTestOutput} output
 */
async function report(ctx, response, runId, { resultFormat = "human", outputDir, verbose }) {
  // Testing Center results name their subject; Agentforce Studio results do not.
  const text = resultFormat === "json" ? JSON.stringify(response, null, 2)
    : resultFormat === "human" ? formatAgentTest(response, verbose)
    : "subjectName" in response ? await ctx.agents().convertTestResultsToFormat(response, resultFormat)
    : formatStudioReport(response, resultFormat);
  if (!outputDir) return { formatted: text };
  const file = join(outputDir, `test-result-${runId.replace(/[^\w-]/g, "_")}.${EXTENSIONS[/** @type {keyof typeof EXTENSIONS} */ (resultFormat)]}`);
  await mkdir(outputDir, { recursive: true });
  await writeFile(file, text);
  return { file };
}

/**
 * @param {OpContext} ctx
 * @param {{ explicitType?: string, runId?: string, testDefinitionName?: string }} options
 */
async function createRunner(ctx, options) {
  try { return await ctx.agents().createAgentTester(ctx.conn, options); }
  catch (error) {
    if (error.name === "AmbiguousTestDefinition") error.message += " Use --test-runner agentforce-studio or testing-center.";
    throw error;
  }
}

/**
 * Polls a started run until it finishes or the wait runs out.
 * @param {OpContext} ctx
 * @param {any} runner
 * @param {string} runId
 * @param {AgentTestOutput & { org?: string, waitMinutes: number }} options
 */
async function finish(ctx, runner, runId, { org, waitMinutes, ...output }) {
  let response;
  try {
    response = await abortable(runner.poll(runId, { timeout: ctx.Duration.minutes(waitMinutes) }), ctx.signal,
      () => disconnected(ctx.warn, "agent test", org, `test run ${runId} continues in the org`));
  } catch (error) {
    if (/timeout/i.test(error.name)) return { data: { status: "IN_PROGRESS", runId } };
    if (error.name === "Aborted") throw error;
    throw failedCall("TestPollFailed", "Failed to poll test results", error);
  }
  const reported = await report(ctx, response, runId, output);
  // Forgotten only once reported, so a failed write can be resumed.
  const cache = await testCache(ctx);
  cache.unset(runId);
  await cache.write();
  return { data: { ...response, status: "COMPLETED", runId }, exitCode: exitCodeFor(response), ...reported };
}

/** @type {import("../types.js").BuiltinOp} */
export const list = {
  name: "agentTestList", effects: EFFECTS.agentTestList, retry: "safe", project: false, policy: true,
  run: async ctx => {
    const { AgentTest } = ctx.agents();
    try { return { data: await AgentTest.list(ctx.conn) }; }
    catch (error) {
      // Left as it is, so the backoff still recognizes a request limit.
      if (LIMIT_ERRORS.has(error.errorCode ?? error.name)) throw error;
      throw failedCall("ListRetrievalFailed", "Failed to retrieve agent tests", error);
    }
  }
};

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentTestRunArgs>} */
export const run = {
  name: "agentTestRun", effects: EFFECTS.agentTestRun, retry: "never", project: false, policy: true,
  run: async (ctx, { org, apiName, testRunner, waitMinutes, resultFormat = "human", outputDir, verbose }) => {
    const { runner, type } = await createRunner(ctx, { explicitType: testRunner, testDefinitionName: apiName });
    let started;
    try { started = await runner.start(apiName); }
    catch (error) {
      if (/Invalid AiEvalDefinitionVersion identifier|not found|Failed to run test suite/i.test(error.message)) {
        const hint = `Try running "sfd agent test list -o ${/** @type {any} */ (ctx.org).getUsername()}" to see available options`;
        throw Object.assign(namedError("TestNotFound", `Test definition '${apiName}' not found.`, error), { actions: [hint] });
      }
      throw failedCall("TestStartFailed", "Failed to start test", error);
    }
    const { runId } = started;
    const cache = await testCache(ctx);
    cache.set(runId, { runId, name: apiName, outputDir, resultFormat, runnerType: type });
    await cache.write();
    if (!waitMinutes) return { data: { status: "NEW", runId } };
    return finish(ctx, runner, runId, { org, waitMinutes, resultFormat, outputDir, verbose });
  }
};

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentTestResultsArgs>} */
export const results = {
  name: "agentTestResults", effects: EFFECTS.agentTestResults, retry: "safe", project: false, policy: true,
  run: async (ctx, { jobId, testRunner, ...output }) => {
    const { runner } = await createRunner(ctx, { explicitType: testRunner, runId: jobId });
    let response;
    try { response = await runner.results(jobId); }
    catch (error) {
      if (/not found|invalid/i.test(error.message) || error.code === "ENOENT") throw namedError("JobNotFound", `Job ID '${jobId}' not found or invalid.`, error);
      throw failedCall("ResultsRetrievalFailed", "Failed to retrieve results", error);
    }
    return { data: response, exitCode: exitCodeFor(response), ...await report(ctx, response, jobId, output) };
  }
};

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentTestResumeArgs>} */
export const resume = {
  name: "agentTestResume", effects: EFFECTS.agentTestResume, retry: "safe", project: false, policy: true,
  run: async (ctx, { org, cwd, jobId, testRunner, waitMinutes = 5, resultFormat, outputDir, verbose }) => {
    const cache = await testCache(ctx);
    const latest = jobId ?? cache.getLatestKey();
    if (!latest) throw namedError("JobNotFound", "Job ID 'most recent' not found.");
    const entry = cache.has(latest) ? cache.get(latest) : { runId: latest };
    const { runner } = await createRunner(ctx, { explicitType: testRunner ?? entry.runnerType, runId: entry.runId, testDefinitionName: entry.name });
    // As in sf, what `run` was asked for wins over what `resume` asks for.
    return finish(ctx, runner, entry.runId, {
      org, waitMinutes, verbose, resultFormat: entry.resultFormat ?? resultFormat,
      outputDir: entry.outputDir ? resolve(cwd, entry.outputDir) : outputDir
    });
  }
};

// It writes the definition under the working directory and deploys it through SDR.
/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentTestCreateArgs>} */
export const create = {
  name: "agentTestCreate", effects: EFFECTS.agentTestCreate, retry: "never", project: true, policy: true,
  run: (ctx, { org, cwd, apiName, spec, preview, forceOverwrite, testRunner }) => inDirectory(cwd, async () => {
    const { AgentTest } = ctx.agents();
    const connection = await agentConnection(ctx);
    if (!forceOverwrite && (await AgentTest.list(connection)).some((/** @type {any} */ d) => d.fullName === apiName)) {
      throw namedError("AgentTestExists", `A test named ${apiName} already exists in the org. Use --force-overwrite to replace it.`);
    }
    const directory = testRunner === "agentforce-studio" ? "aiTestingDefinitions" : "aiEvaluationDefinitions";
    let created;
    try {
      created = await AgentTest.create(connection, apiName, spec, { outputDir: join(cwd, "force-app", "main", "default", directory), preview, testRunner });
    } catch (error) {
      if (error.code === "ENOENT") throw namedError("SpecFileNotFound", `Test spec file not found: ${spec}`, error);
      if (error.name?.startsWith("ngt") || !/deploy|api/i.test(error.message)) throw error;
      throw failedCall("DeploymentFailed", "Deployment failed", error);
    } finally { if (!preview) clearMetadataCaches(ctx, org); }
    // sf reports a deployed definition relative to the project, a preview in full; both with forward slashes.
    const path = relative(cwd, created.path).split(sep).join("/");
    return { data: { path: preview ? created.path : path, contents: created.contents } };
  })
};

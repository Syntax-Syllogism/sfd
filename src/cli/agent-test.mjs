// agent test list, run, results, resume and create.
import { resolve } from "node:path";
import { agentCommand, choice, exactlyOne, existingFile, required } from "./agent-common.mjs";
import { wait } from "./util.mjs";

const RUNNERS = ["testing-center", "agentforce-studio"];
const FORMATS = ["json", "human", "junit", "tap"];

/** @type {import("./types.js").SfFlagSpec[]} */
const outputFlags = [["result-format", "--result-format", true], ["d output-dir", "--output-dir", true], ["test-runner", "--test-runner", true], ["verbose", "--verbose", false]];
const outputOptions = /** @type {const} */ ({
  "result-format": { type: "string" },
  "output-dir": { type: "string", short: "d" },
  "test-runner": { type: "string" },
  verbose: { type: "boolean" }
});
const outputArgs = (/** @type {Record<string, any>} */ values, /** @type {string} */ cwd) => ({
  resultFormat: choice(values, "result-format", FORMATS),
  testRunner: choice(values, "test-runner", RUNNERS),
  outputDir: values["output-dir"] === undefined ? undefined : resolve(cwd, values["output-dir"]),
  verbose: values.verbose
});

/** Results either came back formatted or were written to a file. */
const report = (/** @type {{ formatted?: string, file?: string }} */ { formatted, file }) => file ? `results written to ${file}` : formatted;

/** @param {{ data: any, formatted?: string, file?: string }} result */
function progress(result) {
  const { status, runId } = result.data;
  if (status === "NEW") return `started test run ${runId}; read it with: sfd agent test resume -i ${runId}`;
  if (status === "IN_PROGRESS") return `test run ${runId} is still in progress; read it with: sfd agent test resume -i ${runId}`;
  if (result.file) return `${report(result)}\nrun id: ${runId}`;
  // The report is all that goes to stdout: JSON, JUnit and TAP readers reject anything after it.
  process.stderr.write(`run id: ${runId}\n`);
  return result.formatted;
}

export const list = agentCommand({
  name: "agent test list",
  op: "agentTestList",
  options: {},
  args: "",
  summary: "List the org's agent tests",
  agentTip: ": list agent tests",
  request: ({ org }) => ({ org: org() }),
  show: ({ data }) => data.length ? [...data].sort((a, b) => a.fullName.localeCompare(b.fullName))
    .map(t => `${t.fullName}  ${t.type === "AiEvaluationDefinition" ? "testing-center" : "agentforce-studio"}  ${t.id}  ${t.createdDate}`).join("\n") : "no agent tests"
});

export const run = agentCommand({
  name: "agent test run",
  op: "agentTestRun",
  flags: [["n api-name", "--api-name", true], ["w wait", "--wait", true], ...outputFlags],
  requiredFlags: ["api-name"],
  options: { "api-name": { type: "string", short: "n" }, wait: { type: "string", short: "w" }, ...outputOptions },
  args: "-n <test>",
  summary: "Run an agent test. -n/--api-name, -w <minutes>, --result-format human|json|junit|tap,\n-d/--output-dir, --test-runner testing-center|agentforce-studio, --verbose",
  agentTip: "-n <test> [-w <min>]: run agent test",
  confirm: true,
  request: ({ values, cwd, org }) => ({ apiName: required(values, "api-name", "agent test run"), waitMinutes: wait(values), ...outputArgs(values, cwd), org: org() }),
  show: progress
});

export const results = agentCommand({
  name: "agent test results",
  op: "agentTestResults",
  flags: [["i job-id", "--job-id", true], ...outputFlags],
  requiredFlags: ["job-id"],
  options: { "job-id": { type: "string", short: "i" }, ...outputOptions },
  args: "-i <job-id>",
  summary: "Read the results of an agent test run. -i/--job-id, --result-format, -d/--output-dir,\n--test-runner, --verbose",
  agentTip: "-i <id>: agent test results",
  request: ({ values, cwd, org }) => ({ jobId: required(values, "job-id", "agent test results"), ...outputArgs(values, cwd), org: org() }),
  show: report
});

export const resume = agentCommand({
  name: "agent test resume",
  op: "agentTestResume",
  flags: [["i job-id", "--job-id", true], ["use-most-recent r", "--use-most-recent", false], ["w wait", "--wait", true], ...outputFlags],
  oneOf: ["job-id", "use-most-recent"],
  options: { "job-id": { type: "string", short: "i" }, "use-most-recent": { type: "boolean", short: "r" }, wait: { type: "string", short: "w" }, ...outputOptions },
  args: "-i <job-id> | -r",
  summary: "Wait for a started agent test run. -i/--job-id or -r/--use-most-recent,\n-w <minutes> (default 5), --result-format, -d/--output-dir, --test-runner, --verbose",
  agentTip: "-i <id> | -r: wait for agent test",
  defaultWaitMinutes: 5,
  request({ values, cwd, org }) {
    exactlyOne(values, ["job-id", "use-most-recent"], "agent test resume");
    return { cwd, jobId: values["job-id"], waitMinutes: wait(values), ...outputArgs(values, cwd), org: org() };
  },
  show: progress
});

export const create = agentCommand({
  name: "agent test create",
  op: "agentTestCreate",
  flags: [["api-name", "--api-name", true], ["spec", "--spec", true], ["preview", "--preview", false], ["force-overwrite", "--force-overwrite", false], ["test-runner", "--test-runner", true]],
  requiredFlags: ["api-name", "spec"],
  options: { "api-name": { type: "string", short: "n" }, spec: { type: "string" }, preview: { type: "boolean" }, "force-overwrite": { type: "boolean" }, "test-runner": { type: "string" } },
  args: "--api-name <test> --spec <yaml>",
  summary: "Create an agent test from a test spec and deploy it. --api-name, --spec <yaml>,\n--preview (write the XML only), --force-overwrite, --test-runner",
  agentTip: "--api-name <n> --spec <yaml>: new test",
  confirm: true,
  defaultWaitMinutes: 33,
  request({ values, cwd, org }) {
    return {
      cwd, apiName: required(values, "api-name", "agent test create"), spec: existingFile(cwd, required(values, "spec", "agent test create")),
      preview: values.preview, forceOverwrite: values["force-overwrite"], testRunner: choice(values, "test-runner", RUNNERS), org: org()
    };
  },
  show: ({ data }) => `wrote ${data.path}`
});

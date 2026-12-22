import { formatDeploy, formatTests } from "../format.mjs";
import { jobResultExitCode } from "../jobs.mjs";
import { UsageError } from "../usage-error.mjs";
import { formatJobEvent, formatJobSummary, pluginProgress, print, renderPluginResult, responseError } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "job wait",
  op: "jobWait",
  options: {
    timeout: { type: "string" }
  },
  args: "<id> [--timeout <minutes>]",
  summary: "Wait for a background job to finish and print its result",
  agentTip: "<id> [--timeout <min>]: wait for job result",
  agentGroup: "agents",
  targetOrg: false,
  json: true,
  async run({ values, rest }) {
    if (rest.length !== 1) throw new UsageError("job wait needs exactly one job id.");
    /** @type {number | undefined} */
    let timeoutMinutes;
    if (values.timeout !== undefined) {
      timeoutMinutes = Number(values.timeout);
      if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) throw new UsageError("--timeout must be a positive number of minutes.");
    }
    const { call } = await import("../client.mjs");
    /** @type {any} */
    let res;
    try {
      res = await call(
        this.op,
        { id: rest[0], ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}) },
        { autoStart: false, defaultWaitMinutes: timeoutMinutes ?? 60, onEvent: pluginProgress(values.quiet) }
      );
    } catch (e) {
      if (["ENOENT", "ECONNREFUSED"].includes(/** @type {any} */ (e)?.code)) {
        const msg = `Job not found (daemon not running): ${rest[0]}`;
        if (values.json) print({ status: 1, name: "JobNotFound", message: msg });
        else process.stderr.write(`${msg}\n`);
        return 1;
      }
      throw e;
    }
    if (res.status !== 0) return responseError(res, values);
    const job = res.result;
    if (job.timedOut) {
      if (values.json) print(res);
      else {
        const event = formatJobEvent(job.latestEvent);
        print(`Job ${job.id} still running (timed out after ${timeoutMinutes}m)${event ? `: ${event}` : ""}`);
      }
      return 1;
    }
    if (job.status === "canceled") {
      print(values.json ? res : formatJobSummary(job));
      return 1;
    }
    if (job.status === "failed") {
      const errorExit = job.error?.exitCode ?? (job.error?.name === "UsageError" ? 2 : 1);
      if (values.json) {
        print(res);
        const resultExit = job.result !== undefined ? jobResultExitCode(job.op, job.result) : 0;
        return resultExit !== 0 ? resultExit : errorExit;
      }
      if (job.result !== undefined && !job.cancelFailed) {
        if (job.op === "deploy") {
          print(formatDeploy(job.result, job.org));
          return jobResultExitCode(job.op, job.result) || errorExit;
        }
        if (job.op === "test") {
          print(formatTests(job.result, job.org));
          return jobResultExitCode(job.op, job.result) || errorExit;
        }
        if (job.op === "plugin") {
          const code = await renderPluginResult(job.result, values, data => JSON.stringify(data) ?? "null");
          return code || errorExit;
        }
      }
      return responseError({ status: 1, ...job.error }, values);
    }
    if (values.json) {
      print(res);
      return jobResultExitCode(job.op, job.result);
    }
    if (job.op === "deploy") {
      print(formatDeploy(job.result, job.org));
      return jobResultExitCode(job.op, job.result);
    }
    if (job.op === "test") {
      print(formatTests(job.result, job.org));
      return jobResultExitCode(job.op, job.result);
    }
    if (job.op === "plugin") {
      return renderPluginResult(job.result, values, data => JSON.stringify(data) ?? "null");
    }
    print(job.result);
    return 0;
  }
};

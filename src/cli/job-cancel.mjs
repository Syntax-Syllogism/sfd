import { UsageError } from "../usage-error.mjs";
import { formatJobSummary, print, responseError } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "job cancel",
  op: "jobCancel",
  args: "<id>",
  summary: "Cancel a running background job",
  agentTip: "<id>: cancel a running job",
  agentGroup: "agents",
  targetOrg: false,
  json: true,
  confirm: true,
  async run({ values, rest }) {
    if (rest.length !== 1) throw new UsageError("job cancel needs exactly one job id.");
    const { call } = await import("../client.mjs");
    /** @type {any} */
    let res;
    try {
      res = await call(this.op, { id: rest[0], ...(values.confirm !== undefined ? { confirm: values.confirm } : {}) }, { autoStart: false });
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
    if (values.json) {
      print(res);
      return res.result.cancelFailed ? 1 : 0;
    }
    const { job, alreadyDone, cancelFailed } = res.result;
    if (alreadyDone) print(`Job ${job.id} already ${job.status}`);
    else if (cancelFailed) {
      process.stderr.write(`Failed to cancel job ${job.id} (${formatJobSummary(job)})\n`);
      return 1;
    } else if (job.status === "running" && job.cancelRequested) {
      print(`Cancel requested for job ${job.id} (${formatJobSummary(job)})`);
    } else {
      print(`Canceled job ${job.id} (${formatJobSummary(job)})`);
    }
    return 0;
  }
};

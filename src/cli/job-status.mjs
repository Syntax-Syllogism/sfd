import { UsageError } from "../usage-error.mjs";
import { formatJobSummary, print, responseError } from "./util.mjs";

const SUBCOMMAND_ERROR = "Use sfd job status <id> | wait <id> [--timeout <minutes>] | cancel <id> | list.";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "job status",
  op: "jobStatus",
  args: "<id>",
  summary: "Show background job status and latest progress event",
  agentTip: "<id>: job status and progress",
  agentGroup: "agents",
  targetOrg: false,
  json: true,
  subcommandError: SUBCOMMAND_ERROR,
  async run({ values, rest }) {
    if (rest.length !== 1) throw new UsageError("job status needs exactly one job id.");
    const { call } = await import("../client.mjs");
    /** @type {any} */
    let res;
    try {
      res = await call(this.op, { id: rest[0] }, { autoStart: false });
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
    print(values.json ? res : formatJobSummary(res.result));
    return 0;
  }
};

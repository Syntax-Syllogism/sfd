import { UsageError } from "../usage-error.mjs";
import { formatJobSummary, print, responseError } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "job list",
  op: "jobList",
  args: "",
  summary: "List background jobs in the daemon",
  agentTip: ": list daemon jobs",
  agentGroup: "agents",
  targetOrg: false,
  json: true,
  async run({ values, rest }) {
    if (rest.length) throw new UsageError("job list takes no arguments.");
    const { call } = await import("../client.mjs");
    /** @type {any} */
    let res;
    try {
      res = await call(this.op, {}, { autoStart: false });
    } catch (e) {
      if (["ENOENT", "ECONNREFUSED"].includes(/** @type {any} */ (e)?.code)) {
        const empty = { status: 0, result: { jobs: /** @type {import("../jobs.mjs").JobSummary[]} */ ([]) } };
        print(values.json ? empty : "No jobs.");
        return 0;
      }
      throw e;
    }
    if (res.status !== 0) return responseError(res, values);
    const jobs = res.result.jobs ?? [];
    print(values.json ? res : jobs.length ? jobs.map(formatJobSummary).join("\n") : "No jobs.");
    return 0;
  }
};

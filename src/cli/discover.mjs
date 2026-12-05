import { parseArgs } from "node:util";
import { UsageError } from "../usage-error.mjs";
import { DISCOVER_ARGS } from "./constants.mjs";
import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "discover",
  args: DISCOVER_ARGS,
  summary: "Report missed sfd opportunities in local agent transcripts",
  agentTip: "[--since 30d]: local transcript adoption report",
  docs: [{ file: "discover.md" }],
  agentGroup: "agents",
  targetOrg: false,
  json: false,
  rejectEarlySfJson: true,
  async runEarly(args) {
    const { values, positionals } = parseArgs({ args, options: {
      since: { type: "string" }, agent: { type: "string", multiple: true },
      project: { type: "string" }, top: { type: "string" }, all: { type: "boolean" }, json: { type: "boolean" },
      help: { type: "boolean", short: "h" }
    }, allowPositionals: true });
    if (values.help) { print(`sfd ${this.name} ${this.args}`); return 0; }
    if (positionals.length) throw new UsageError("discover does not accept positional arguments.");
    const { discover, discoverOptions, formatReport } = await import("../discover/index.mjs");
    const report = await discover(discoverOptions(values));
    print(values.json ? report : formatReport(report, { all: values.all }));
    return 0;
  }
};

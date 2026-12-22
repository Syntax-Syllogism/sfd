import { parseArgs } from "node:util";
import { UsageError } from "../usage-error.mjs";
import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "plugin check",
  args: "[<plugin-root>] [--strict] [--json]",
  summary: "Check a plugin statically and dynamically against the v0 contract",
  hidden: true,
  async runEarly(args) {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        strict: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" }
      }
    });
    if (values.help) { print(`sfd ${this.name} ${this.args}`); return 0; }
    if (positionals.length > 1) throw new UsageError("plugin check accepts at most one plugin root.");
    const { checkPlugin, formatCheckReport } = await import("../plugin/check.mjs");
    const report = await checkPlugin(positionals[0] ?? process.cwd(), { strict: Boolean(values.strict) });
    print(values.json ? report : formatCheckReport(report));
    return report.ok ? 0 : 1;
  }
};

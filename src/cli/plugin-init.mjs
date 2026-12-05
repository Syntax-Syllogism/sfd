import { parseArgs } from "node:util";
import { UsageError } from "../usage-error.mjs";
import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "plugin init",
  args: "[<plugin-root>] [--ops <id,…>] [--write]",
  summary: "Generate a plugin CLI table",
  hidden: true,
  async runEarly(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      ops: { type: "string" }, write: { type: "boolean" }, help: { type: "boolean", short: "h" }
    } });
    if (values.help) { print(`sfd ${this.name} ${this.args}`); return 0; }
    if (positionals.length > 1) throw new UsageError("plugin init accepts at most one plugin root.");
    const { initCliTable } = await import("../plugin/init.mjs");
    const { table, review } = await initCliTable(positionals[0] ?? process.cwd(), { ops: values.ops?.split(","), write: values.write });
    print(table);
    for (const line of review) process.stderr.write(`review: ${line}\n`);
    return 0;
  }
};

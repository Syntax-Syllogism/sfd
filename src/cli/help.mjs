import { parseArgs } from "node:util";
import { UsageError } from "../usage-error.mjs";
import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "help",
  args: "[-a | -g] [<command|guide>]",
  summary: "Show command manuals and concept guides",
  agentTip: "<command>: full documentation",
  targetOrg: false,
  json: false,
  helpOptions: [
    "",
    "Options:",
    "  -a, --all                 List all commands and guides",
    "  -g, --guides              List guides only"
  ],
  async runEarly(args) {
    const { values, positionals } = parseArgs({ args, options: {
      all: { type: "boolean", short: "a" }, guides: { type: "boolean", short: "g" },
      help: { type: "boolean", short: "h" }
    }, allowPositionals: true });
    const { commandUsage } = await import("../commands.mjs");
    if (values.help) { print(commandUsage(this.name)); return 0; }
    if (values.all && values.guides) throw new UsageError("sfd help accepts only one of --all or --guides.");
    if ((values.all || values.guides) && positionals.length) throw new UsageError("sfd help --all and --guides do not accept a topic.");
    const { helpUsageError, renderCommandManual, renderGuide, renderHelpIndex } = await import("../help-topics.mjs");
    const { loadTable } = await import("../plugin/table-cache.mjs");
    const table = loadTable();
    if (!positionals.length) { print(renderHelpIndex({ guidesOnly: values.guides, table })); return 0; }
    const topic = positionals.join(" ");
    const manual = renderCommandManual(topic, table);
    if (manual !== undefined) { print(manual); return 0; }
    const guide = renderGuide(topic);
    if (guide !== undefined) { print(guide); return 0; }
    throw new UsageError(helpUsageError(topic, table));
  }
};

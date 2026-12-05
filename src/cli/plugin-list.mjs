import { UsageError } from "../usage-error.mjs";
import { pluginProgress, print, responseError } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "plugin list",
  op: "pluginList",
  args: "",
  summary: "List plugin operations, effects, worker state and problems",
  agentTip: ": plugins and worker status",
  agentGroup: "agents",
  targetOrg: false,
  json: true,
  docs: [{ file: "plugins.md" }],
  subcommandError: "Use sfd plugin list [--json].",
  async run({ values, rest }) {
    if (rest.length) throw new UsageError(this.subcommandError);
    const { call } = await import("../client.mjs");
    const res = await call(this.op, {}, { onEvent: pluginProgress(values.quiet) });
    if (res.status !== 0) return responseError(res, values);
    // Plugin list entries are dynamic and come from the plugin host.
    /** @type {any} */
    const result = res.result;
    print(values.json ? result : result.map((/** @type {any} */ p) => `${p.name} ${p.version}  ${p.root}  ${p.operations.map((/** @type {any} */ o) => `${o.id} [${o.effects.join(",")}]`).join("; ")}  ${p.worker}${p.rss ? ` (${Math.round(p.rss / 1024 / 1024)} MiB)` : ""}${p.problems.length ? `  ${p.problems.join("; ")}` : ""}`).join("\n"));
    return 0;
  }
};

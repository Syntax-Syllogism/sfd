import { UsageError } from "../usage-error.mjs";
import { pluginProgress, readInputFile, readStdin, renderPluginResult, responseError } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "op",
  op: "plugin",
  options: {
    "options-json": { type: "string" },
    plan: { type: "boolean" }
  },
  args: "<id> [--options-json <json|@file|->] [--plan] [--quiet]",
  summary: "Run a plugin operation or preview its plan",
  agentTip: "<id> [--plan]: run a plugin operation",
  agentGroup: "agents",
  targetOrg: true,
  json: true,
  docs: [{ file: "plugins.md" }],
  confirm: true,
  async run({ values, rest, org, cwd }) {
    if (rest.length !== 1) throw new UsageError("op needs exactly one operation id.");
    const spec = values["options-json"];
    let operationOptions = {};
    if (spec !== undefined) {
      const text = spec === "-" ? readStdin() : spec.startsWith("@") ? readInputFile(spec.slice(1)) : spec;
      try { operationOptions = JSON.parse(text); } catch { throw new UsageError("--options-json must contain valid JSON."); }
    }
    let targetOrg;
    try { targetOrg = org(); } catch { /* Org-free operations do not need a default. */ }
    const args = { operation: rest[0], options: operationOptions, targetOrg, cwd, confirm: values.confirm, mode: values.plan ? "plan" : "apply" };
    const { call } = await import("../client.mjs");
    const res = await call(this.op, args, { onEvent: pluginProgress(values.quiet) });
    if (res.status !== 0) return responseError(res, values);
    return renderPluginResult(res.result, values, data => JSON.stringify(data) ?? "null");
  }
};

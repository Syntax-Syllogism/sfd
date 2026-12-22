import { call } from "../client.mjs";
import { resolveTargetOrg } from "../project.mjs";
import { formatPlugin, matchCommand, parseCommand, pluginManual } from "../plugin/cli-table.mjs";
import { loadTable } from "../plugin/table-cache.mjs";
import { UsageError } from "../usage-error.mjs";
import { pluginProgress, pluginRequestArgs, print, renderPluginResult, responseError } from "./util.mjs";

/** @param {string[]} argv */
export async function runDirectPlugin(argv) {
  const command = matchCommand(argv, loadTable());
  if (!command) return undefined;
  const { values, options: operationOptions, hostAsync } = parseCommand(argv, command);
  if (values.help) { print(pluginManual(command)); return 0; }
  if (hostAsync && values.plan) throw new UsageError("--async cannot be combined with --plan.");
  let targetOrg;
  try { targetOrg = resolveTargetOrg(values["target-org"], process.cwd()); } catch { /* Org-free operations do not need a default. */ }
  const args = pluginRequestArgs({
    operation: command.operation,
    options: operationOptions,
    targetOrg,
    apiVersion: values["api-version"],
    cwd: process.cwd(),
    confirm: values.confirm,
    plan: values.plan,
    async: hostAsync
  });
  const res = await call("plugin", args, { onEvent: pluginProgress(values.quiet) });
  if (res.status !== 0) return responseError(res, values);
  if (hostAsync) {
    /** @type {any} */
    const job = res.result;
    print(values.json ? job : `started job ${job.jobId}`);
    return 0;
  }
  return renderPluginResult(res.result, values, data => formatPlugin(data, command));
}

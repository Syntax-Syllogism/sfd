import { call } from "../client.mjs";
import { resolveTargetOrg } from "../project.mjs";
import { formatPlugin, parseCommand, pluginCommands, pluginGroupHelp, pluginManual, pluginPrefixes, validateCommandInvocation } from "../plugin/cli-table.mjs";
import { loadTable } from "../plugin/table-cache.mjs";
import { UsageError } from "../usage-error.mjs";
import { pluginProgress, pluginRequestArgs, print, renderPluginResult, responseError } from "./util.mjs";

/** @param {string[]} a @param {string[]} b */
function sameWords(a, b) {
  return a.length === b.length && a.every((word, i) => word === b[i]);
}

/** @param {string[]} words @param {string[]} prefix */
function hasWordPrefix(words, prefix) {
  return words.length > prefix.length && prefix.every((word, i) => words[i] === word);
}

/** @param {string[]} argv */
export async function runDirectPlugin(argv) {
  const table = loadTable();
  /** @type {string[]} */
  const words = [];
  for (const arg of argv) {
    if (arg.startsWith("-")) break;
    words.push(arg);
  }
  if (!words.length) return undefined;
  const wordName = words.join(" ");
  const rest = argv.slice(words.length);
  const isHelpOnly = rest.length === 0 || rest.every(arg => arg === "--help" || arg === "-h");
  const groupHelp = pluginGroupHelp(words, table);
  const commands = pluginCommands(table);
  let command = commands.find(c => sameWords(c.name.split(" "), words));
  if (!command) {
    if (groupHelp && isHelpOnly) {
      print(groupHelp);
      return 0;
    }
    if (groupHelp) {
      throw new UsageError(`Unknown option '${rest[0]}' for 'sfd ${wordName}'. Run 'sfd ${wordName} --help'.`);
    }
    if (!pluginPrefixes(table).includes(words[0])) return undefined;
    let parent = words.slice(0, 1);
    for (let i = words.length - 1; i >= 1; i--) {
      if (pluginGroupHelp(words.slice(0, i), table)) {
        parent = words.slice(0, i);
        break;
      }
    }
    const parentName = parent.join(" ");
    const parentIsCommand = commands.find(c => sameWords(c.name.split(" "), parent));
    const parentHasChildren = commands.some(c => hasWordPrefix(c.name.split(" "), parent));
    if (!parentIsCommand || parentHasChildren) {
      throw new UsageError(`Unknown command 'sfd ${wordName}'. Run 'sfd ${parentName} --help'.`);
    }
    command = parentIsCommand;
  }
  const parsed = parseCommand(argv, command);
  const { values, options: operationOptions, hostAsync } = parsed;
  if (values.help) { print(pluginManual(command)); return 0; }
  validateCommandInvocation(parsed);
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

import { parseArgs } from "node:util";
import { UsageError } from "../usage-error.mjs";
import { pluginRequestArgs, print } from "./util.mjs";

/**
 * @param {any} command
 * @param {string[]} flags
 * @param {string | undefined} targetOrg
 * @param {string} cwd
 */
async function runSfdCommand(command, flags, targetOrg, cwd) {
  const [{ call }, { resolveTargetOrg }, { parseCommand }, { pluginResultExitCode }] = await Promise.all([
    import("../client.mjs"),
    import("../project.mjs"),
    import("../plugin/cli-table.mjs"),
    import("../plugin/envelope.mjs")
  ]);
  const cmdWords = command.name.split(" ");
  const { values, options: operationOptions } = parseCommand([...cmdWords, ...flags], command, cwd);
  let org = targetOrg ?? values["target-org"];
  if (!org) {
    try { org = resolveTargetOrg(undefined, cwd); } catch { /* Org-free operations do not need a default. */ }
  }
  const args = {
    ...pluginRequestArgs({
      operation: command.operation,
      options: operationOptions,
      targetOrg: org,
      apiVersion: values["api-version"],
      cwd,
      confirm: values.confirm,
      plan: values.plan
    }),
    ...(command.root !== undefined ? { expectedRoot: command.root } : {}),
    ...(Array.isArray(command.sf) ? { expectedCliId: command.sf.join(":") } : {}),
    expectedKind: "read"
  };
  const res = await call("plugin", args);
  if (res.status !== 0) {
    const exitCode = res.exitCode ?? 1;
    return { status: exitCode, data: { status: exitCode, name: res.name, message: res.message } };
  }
  return { status: pluginResultExitCode(res.result), data: res.result };
}

/** @type {import("../types.js").CliCommand} */
export default {
  name: "plugin parity",
  args: "<cliId> [-o <org>] [--root <plugin-root>] [--json] [-- <flags>]",
  summary: "Compare sf <cmd> --json with sfd execution for a plugin command",
  hidden: true,
  async runEarly(args) {
    const separator = args.indexOf("--");
    const ownArgs = separator === -1 ? args : args.slice(0, separator);
    const flags = separator === -1 ? [] : args.slice(separator + 1);
    const { values, positionals } = parseArgs({
      args: ownArgs,
      allowPositionals: true,
      options: {
        "target-org": { type: "string", short: "o" },
        root: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" }
      }
    });
    if (values.help) { print(`sfd ${this.name} ${this.args}`); return 0; }
    if (positionals.length !== 1) throw new UsageError("plugin parity requires a single <cliId>.");
    const { runParity, formatParityReport } = await import("../plugin/parity.mjs");
    const report = await runParity(positionals[0], {
      targetOrg: values["target-org"],
      root: values.root,
      flags,
      runSfd: runSfdCommand
    });
    print(values.json ? report : formatParityReport(report));
    return report.ok ? 0 : 1;
  }
};

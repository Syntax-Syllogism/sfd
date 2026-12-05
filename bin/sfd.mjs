#!/usr/bin/env node
import { parseArgs } from "node:util";
import { call, DaemonError, VERSION } from "../src/client.mjs";
import { findProjectDir, resolveTargetOrg } from "../src/project.mjs";
import { paths, RuntimeDirError } from "../src/paths.mjs";
import { COMMON_FLAGS, SHARED_OPTIONS, commandHelp, commandUsage } from "../src/commands.mjs";
import { commandPrefixes, matchBuiltin, subcommandError } from "../src/cli/index.mjs";
import { print, renderPluginResult, responseError } from "../src/cli/util.mjs";
import { UsageError } from "../src/usage-error.mjs";
import { loadTable } from "../src/plugin/table-cache.mjs";
import { matchCommand, parseCommand, pluginManual, formatPlugin } from "../src/plugin/cli-table.mjs";
import { SF_JSON_COMMANDS, sfEnvelope, sfError } from "../src/sf-json.mjs";

const USAGE = `sfd ${VERSION}: fast Salesforce CLI operations through a warm local daemon

Usage: sfd <command> [options]

Commands:
${commandHelp()}

Common options:
  -o, --target-org <alias>  Org alias or username (default: sf target-org config)
  --json                    Print the raw JSON response
  --confirm <hash>          Confirm a policy approval (single use, 10 min)
  --version                 Print the sfd version
  -h, --help                Show this help

Run 'sfd help <command|guide>' for full documentation.

Exit codes: 0 success, 1 operation failed, 2 usage error, 3 daemon error, 4 approval required or policy denied.`;

/** @param {string[]} argv */
async function runDirectPlugin(argv) {
  const command = matchCommand(argv, loadTable());
  if (!command) return undefined;
  const { values, options: operationOptions } = parseCommand(argv, command);
  if (values.help) { print(pluginManual(command)); return 0; }
  let targetOrg;
  try { targetOrg = resolveTargetOrg(values["target-org"], process.cwd()); } catch {}
  let lastProgress = 0;
  const res = await call("plugin", { operation: command.operation, options: operationOptions, targetOrg,
    apiVersion: values["api-version"], cwd: process.cwd(), confirm: values.confirm, mode: values.plan ? "plan" : "apply" }, { onEvent: (/** @type {any} */ event) => {
    if (!values.quiet && event.event === "progress" && Date.now() - lastProgress >= 250) {
      lastProgress = Date.now(); process.stderr.write(`progress: ${event.phase ?? ""} ${event.message ?? ""}\n`);
    }
  } });
  if (res.status !== 0) return responseError(res, values);
  const result = res.result;
  return renderPluginResult(result, values, data => formatPlugin(data, command));
}

/**
 * @param {import("../src/types.js").CliCommand} entry
 * @param {import("../src/types.js").CliContext} ctx
 */
async function runRequest(entry, ctx) {
  const { values } = ctx;
  const req = entry.request(ctx);
  if (values.confirm !== undefined) req.confirm = values.confirm;
  // Each adapter consumes its own daemon result shape.
  /** @type {any} */
  const res = await call(entry.op, req, { defaultWaitMinutes: entry.defaultWaitMinutes, health: entry.health });
  if (values["sf-json"]) {
    const envelope = sfEnvelope(entry.op, res);
    print(envelope);
    return envelope.status;
  }
  if (res.status === 0 && entry.normalize) res.result = entry.normalize(res.result);
  const trace = res.result?.trace ?? res.trace;
  if (trace) {
    process.stderr.write(`sfd: enabled debug logging for ${trace.username} until ${trace.expires} (TraceFlag ${trace.id})\n`);
  }
  if (res.exitCode === 4) return responseError(res, values);
  if (res.status !== 0) {
    if (values.json) print(res);
    else process.stderr.write(`${res.name}: ${res.message}\n`);
    return res.name === "UsageError" ? 2 : 1;
  }
  if (values.json) print(entry.jsonResult ? entry.jsonResult(res.result) : res);
  else {
    const output = entry.render ? entry.render(res.result, ctx, req) : res.result;
    if (!entry.shouldPrint || entry.shouldPrint(output, ctx)) print(output);
    entry.after?.(res.result, ctx);
  }
  return entry.okStatus?.(res.result) ?? 0;
}

/** @param {string[]} argv */
async function run(argv) {
  if (argv.includes("--version")) { print(`sfd ${VERSION}`); return 0; }

  const early = matchBuiltin(argv);
  if (early?.runEarly && !argv[0].includes(" ")) {
    if (early.rejectEarlySfJson && argv.includes("--sf-json")) throw new UsageError("--sf-json is unsupported for this command.");
    return early.runEarly(argv.slice(early.name.split(" ").length));
  }

  // Direct plugin commands parse their own options.
  if (argv[0] && !argv[0].startsWith("-") && !commandPrefixes.has(argv[0])) {
    const status = await runDirectPlugin(argv);
    if (status !== undefined) return status;
  }

  const { values: parsed, positionals } = parseArgs({ args: argv, options: SHARED_OPTIONS, allowPositionals: true });
  /** @type {import("../src/types.js").CliContext["values"]} */
  const values = parsed;
  const [command] = positionals;
  const matched = matchBuiltin(positionals);
  const entry = matched?.hidden ? undefined : matched;
  const unknown = `Unknown command: ${command}. Run sfd --help.`;
  if (values.help && command) {
    const usage = entry && commandUsage(entry.name);
    if (!usage) throw new UsageError(unknown);
    print(usage);
    return 0;
  }
  if (values.help || !command) { print(USAGE); return 0; }
  if (values["sf-json"] && (!SF_JSON_COMMANDS.has(entry?.name) || values.csv || values.json || values.limit !== undefined)) {
    throw new UsageError("--sf-json requires query, describe, apex, org or org list, without --csv, --json or --limit.");
  }
  if (entry) {
    for (const [flag, value] of Object.entries(values)) {
      if (value !== undefined && !COMMON_FLAGS.includes(flag) && !Object.hasOwn(entry.options ?? {}, flag)) {
        throw new UsageError(`${entry.name} does not accept --${flag}. Run sfd help ${entry.name}.`);
      }
    }
  }
  if (!entry || command.includes(" ") || !(entry.run || entry.request)) {
    throw new UsageError(subcommandError(command) ?? unknown);
  }
  const cwd = process.cwd();
  /** @type {import("../src/types.js").CliContext} */
  const ctx = {
    values, cwd, rest: positionals.slice(entry.name.split(" ").length),
    org: () => resolveTargetOrg(values["target-org"], cwd),
    projectDir() {
      const dir = findProjectDir(cwd);
      if (!dir) throw new UsageError("No sfdx-project.json found in this directory or its parents.");
      return dir;
    }
  };
  return entry.run ? entry.run(ctx) : runRequest(entry, ctx);
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (e) {
  if (process.argv.includes("--sf-json")) {
    const exitCode = e instanceof UsageError || e.code?.startsWith?.("ERR_PARSE_ARGS") ? 2 : e instanceof DaemonError || e instanceof RuntimeDirError || ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(e.code) ? 3 : 1;
    const [first, ...args] = process.argv.slice(2);
    const entry = matchBuiltin([first, ...args]);
    const command = !first?.includes(" ") && SF_JSON_COMMANDS.has(entry?.name) ? entry.op : first;
    print(sfError(command, e, exitCode));
    process.exitCode = exitCode;
  } else if (e instanceof UsageError || e.code?.startsWith?.("ERR_PARSE_ARGS")) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 2;
  } else if (e instanceof DaemonError || e instanceof RuntimeDirError || ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(e.code)) {
    process.stderr.write(`sfd daemon error: ${e.message}\n${e instanceof RuntimeDirError ? "" : `log: ${paths().log}\n`}`);
    process.exitCode = 3;
  } else {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}

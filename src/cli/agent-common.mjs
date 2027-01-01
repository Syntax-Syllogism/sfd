// Shared by the `sfd agent ...` adapters. Hook consumers import these, so keep
// them free of the client.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { UsageError } from "../usage-error.mjs";

/** @typedef {import("../types.js").CliCommand} CliCommand */
/** @typedef {import("../types.js").CliContext} CliContext */

/**
 * @typedef {Pick<CliCommand, "name" | "op" | "args" | "summary" | "request"> & Partial<CliCommand> & {
 *   flags?: import("./types.js").SfFlagSpec[],
 *   requiredFlags?: string[],
 *   oneOf?: string[],
 *   show(result: any, ctx: CliContext): string | undefined
 * }} AgentCommandSpec
 */

/**
 * An adapter whose sf command has the same words. Its operation returns
 * `{ data, warnings?, error?, exitCode? }`.
 * @param {AgentCommandSpec} spec
 * @returns {CliCommand}
 */
export function agentCommand({ flags = [], requiredFlags, oneOf, show, options, ...spec }) {
  return {
    docs: [{ file: "safety.md" }],
    agentGroup: "orgs",
    noArgs: true,
    ...spec,
    // `raw` asks the daemon to send an error's `actions`, part of sf's envelope.
    request: ctx => ({ ...spec.request(ctx), raw: ctx.values["sf-json"] }),
    sf: {
      command: spec.name,
      flags: [...(spec.targetOrg === false ? [] : [SF_FLAG.org]), SF_FLAG.json, ...flags],
      ...(requiredFlags ? { requiredFlags } : {}),
      ...(oneOf ? { oneOf } : {})
    },
    options: { "sf-json": sharedOptions["sf-json"], ...options },
    render(result, ctx) {
      for (const warning of result.warnings ?? []) process.stderr.write(`warning: ${warning}\n`);
      if (result.error) process.stderr.write(`${result.error.name}: ${result.error.message}\n`);
      return show(result, ctx);
    },
    shouldPrint: output => output !== undefined && output !== "",
    okStatus: spec.okStatus ?? (result => result.exitCode ?? 0)
  };
}

/** @type {(values: Record<string, any>, flag: string, command: string) => string} */
export function required(values, flag, command) {
  const value = values[flag];
  if (!value) throw new UsageError(`${command} needs --${flag}.`);
  return value;
}

/** @type {(values: Record<string, any>, flags: [string, string], command: string) => void} */
export function exactlyOne(values, [first, second], command) {
  if (Boolean(values[first]) === Boolean(values[second])) throw new UsageError(`${command} needs exactly one of --${first} or --${second}.`);
}

/** @type {(values: Record<string, any>, flag: string, allowed: string[]) => string | undefined} */
export function choice(values, flag, allowed) {
  const value = values[flag];
  if (value !== undefined && !allowed.includes(value)) throw new UsageError(`--${flag} must be one of: ${allowed.join(", ")}.`);
  return value;
}

/** @param {string} cwd @param {string} file */
export function existingFile(cwd, file) {
  const path = resolve(cwd, file);
  if (!existsSync(path)) throw new UsageError(`No such file: ${path}`);
  return path;
}

/** The directory and project an operation reads local files from. */
export const projectArgs = (/** @type {CliContext} */ ctx) => ({ cwd: ctx.cwd, projectDir: ctx.projectDir() });

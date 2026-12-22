import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pluginResultExitCode } from "../plugin/envelope.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {(list: string[] | undefined) => string[] | undefined} */
export const split = list => list?.flatMap(v => v.split(",")).map(v => v.trim()).filter(Boolean);

export function readStdin() {
  if (process.stdin.isTTY) return "";
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}

/** @param {string} file */
export function readInputFile(file) {
  const path = resolve(file);
  try { return readFileSync(path, "utf8"); }
  catch (e) { throw new UsageError(`Cannot read input file ${path}: ${e.message}`); }
}

/** @param {string | undefined} spec */
export function readBody(spec) {
  if (spec === undefined) return undefined;
  const text = spec.startsWith("@") ? readInputFile(spec.slice(1)) : spec;
  try { return JSON.parse(text); } catch { return text; }
}

/** @param {Record<string, any>} values */
export function wait(values) {
  if (values.wait === undefined) return undefined;
  const minutes = Number(values.wait);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new UsageError("--wait must be a positive number of minutes.");
  return minutes;
}

/** @param {string | undefined} value */
export function queryLimit(value) {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new UsageError("--limit must be a positive integer.");
  return limit;
}

/** @param {unknown} value */
export function print(value) {
  process.stdout.write((typeof value === "string" ? value : JSON.stringify(value, null, 2)) + "\n");
}

/**
 * Plugin results are produced by plugin operations, so their shape is dynamic.
 * @param {any} result
 * @param {Record<string, any>} values
 * @param {(data: unknown) => unknown} format
 */
export async function renderPluginResult(result, values, format) {
  if (values.json) print(result);
  else if (result.ok) {
    print(result.policy ? result.data : await format(result.data));
    for (const warning of result.warnings ?? []) process.stderr.write(`warning: ${warning}\n`);
    if (result.failures > 0) process.stderr.write(`failed: ${result.failures} item(s)\n`);
    if (result.policy) {
      process.stderr.write(`policy: ${result.policy.decision}\n`);
      if (result.policy.hash) process.stderr.write(`re-run with: --confirm ${result.policy.hash}   (valid 10 min)\n`);
    } else if (result.truncated) process.stderr.write(`… result truncated (total ${result.total ?? "unknown"})\n`);
  } else {
    process.stderr.write(`${result.code}: ${result.message}\n`);
    for (const action of result.actions) process.stderr.write(`  → ${action}\n`);
  }
  return pluginResultExitCode(result);
}

/**
 * The daemon error envelope can include operation-specific fields.
 * @param {any} res
 * @param {Record<string, any>} values
 */
export function responseError(res, values) {
  const exitCode = res.exitCode ?? (res.name === "UsageError" ? 2 : 1);
  if (values.json) print(res.approvalRequired ? { status: 4, approvalRequired: res.approvalRequired } : { ...res, status: exitCode });
  else {
    process.stderr.write(`sfd: ${res.message}\n`);
    if (res.summary) process.stderr.write(`plan: ${res.summary}\n`);
    if (res.approvalRequired) process.stderr.write(`re-run with: --confirm ${res.approvalRequired.hash}   (valid 10 min)\n`);
  }
  return exitCode;
}

/**
 * Build plugin call arguments shared by `sfd op` and direct plugin commands.
 * @param {{ operation: string, options: unknown, targetOrg: string | undefined, apiVersion?: string, cwd: string, confirm?: string, plan?: boolean, async?: boolean }} params
 */
export function pluginRequestArgs({ operation, options, targetOrg, apiVersion, cwd, confirm, plan, async: isAsync }) {
  return {
    operation,
    options,
    targetOrg,
    ...(apiVersion !== undefined ? { apiVersion } : {}),
    cwd,
    confirm,
    mode: plan ? "plan" : "apply",
    ...(isAsync ? { async: true } : {})
  };
}

/** @param {any} event */
export function formatJobEvent(event) {
  if (!event || typeof event !== "object") return "";
  const count = event.done !== undefined || event.total !== undefined ? `${event.done ?? ""}/${event.total ?? ""}` : "";
  return [event.phase, count, event.message].filter(Boolean).join(" ");
}

/** @param {any} job */
export function formatJobSummary(job) {
  const op = job.operation ? `${job.op}:${job.operation}` : job.op;
  const event = formatJobEvent(job.latestEvent);
  const status = job.cancelRequested && job.status === "running" ? "canceling" : job.status;
  const parts = [job.id, status, op, job.org ?? "-", job.createdAt];
  if (event) parts.push(`[${event}]`);
  if (job.error?.message) parts.push(`error: ${job.error.message}`);
  if (job.remoteState === "uncertain") parts.push("remote-state: uncertain");
  if (job.cancelWarning) parts.push(`cancel-warning: ${job.cancelWarning}`);
  return parts.join("  ");
}

/** @param {boolean | undefined} quiet */
export function pluginProgress(quiet) {
  let lastProgress = 0;
  /** @param {import("../types.js").ProgressEvent} event */
  return event => {
    if (quiet) return;
    if (event.event === "progress" && Date.now() - lastProgress >= 250) {
      lastProgress = Date.now();
      process.stderr.write(`progress: ${event.phase ?? ""} ${event.done ?? ""}/${event.total ?? ""} ${event.message ?? ""}\n`);
    }
  };
}

// Shared by the Agentforce operations (src/ops/agent-*.mjs). The agents library
// itself loads through ctx.agents(), so nothing here imports it.

import { AsyncLocalStorage } from "node:async_hooks";
import { isSessionError } from "../sf-util.mjs";

/** @typedef {import("../types.js").OpContext} OpContext */

/**
 * The failure under sf's name for it. A session error passes through unchanged,
 * so `withConn` can still recognize it and retry or report it.
 * @param {string} name The error name sf reports for the same failure.
 * @param {string} message
 * @param {unknown} [cause]
 */
export const namedError = (name, message, cause) =>
  isSessionError(cause) ? /** @type {Error} */ (cause) : Object.assign(new Error(message, { cause }), { name });

/**
 * A failed call under sf's name, with the cause where sf's `actions` has it.
 * @param {string} name
 * @param {string} summary
 * @param {any} cause
 */
export const failedCall = (name, summary, cause) => {
  const error = namedError(name, `${summary}: ${cause.message}`, cause);
  return error === cause ? error : Object.assign(error, { actions: [cause.message] });
};

/** @type {AsyncLocalStorage<string[]>} */
const libraryWarnings = new AsyncLocalStorage();
const listening = new WeakSet();

/**
 * Adds the warnings the libraries emit on core's Lifecycle during an operation
 * to its result, as sf lists them.
 * @template {import("../types.js").BuiltinOp<any>} T
 * @param {T} op
 * @returns {T}
 */
export const forwardingWarnings = op => ({
  ...op,
  /** @param {OpContext} ctx @param {any} args */
  run: async (ctx, args) => {
    const lifecycle = ctx.core.Lifecycle.getInstance();
    if (!listening.has(lifecycle)) {
      listening.add(lifecycle);
      // One listener for the process; each operation collects only its own.
      lifecycle.onWarning(async (/** @type {string} */ warning) => {
        const collected = libraryWarnings.getStore();
        if (collected) collected.push(warning);
        else process.emitWarning(warning);
      });
    }
    /** @type {string[]} */
    const warnings = [];
    const result = /** @type {any} */ (await libraryWarnings.run(warnings, async () => op.run(ctx, args)));
    return warnings.length ? { ...result, warnings: [...(result.warnings ?? []), ...warnings] } : result;
  }
});

/**
 * A connection of its own. The agents library caches a JWT per Connection
 * object, which on the daemon's cached connection would outlive the JWT.
 * @param {OpContext} ctx
 */
export async function agentConnection({ core, org }) {
  const authInfo = await core.AuthInfo.create({ username: /** @type {any} */ (org).getUsername() });
  return core.Connection.create({ authInfo });
}

/** @type {AsyncLocalStorage<string>} */
const callerDirectory = new AsyncLocalStorage();
let overlaid = false;

/** Makes `process.cwd()` answer per async context, once per process. */
function overlayCwd() {
  if (overlaid) return;
  const processCwd = process.cwd.bind(process);
  process.cwd = () => callerDirectory.getStore() ?? processCwd();
  overlaid = true;
}

/**
 * Runs `fn` with the caller's directory as `process.cwd()`, which is how the
 * agents library and core find the project. The process never changes
 * directory, so concurrent requests keep seeing the daemon's own. Relative
 * file system paths still resolve against the daemon's: pass absolute ones.
 * @template T
 * @param {string} dir
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function inDirectory(dir, fn) {
  overlayCwd();
  return callerDirectory.run(dir, fn);
}

/**
 * Runs in the caller's directory with a freshly resolved project.
 * @template T
 * @param {OpContext} ctx
 * @param {{ cwd: string, projectDir: string }} args
 * @param {(project: any) => Promise<T>} fn
 */
export const inProject = (ctx, { cwd, projectDir }, fn) => inDirectory(cwd, async () => {
  ctx.clearProjects();
  return fn(await ctx.core.SfProject.resolve(projectDir));
});

/**
 * Drops metadata caches after an operation that changed the org's metadata.
 * @param {OpContext} ctx
 * @param {string | undefined} alias
 */
export function clearMetadataCaches({ session, org }, alias) {
  const username = /** @type {any} */ (org).getUsername();
  session.clearDescribes(alias, username);
  session.clearImpact(alias, username);
}

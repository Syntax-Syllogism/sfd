// Composition root: loads the Salesforce libraries, creates the org session and
// turns each built-in descriptor (src/ops/) into a request handler.
import { homedir } from "node:os";
import { policyLoader, checkPolicy } from "./policy.mjs";
import { sfRequire } from "./sf-root.mjs";
import { createPluginHandler } from "./plugin/handler.mjs";
import { createOrgSession } from "./org-session.mjs";
import { ensureTrace, metadataSuggestion, serial, throwIfAborted } from "./sf-util.mjs";
import { createJobStore } from "./jobs.mjs";
import { UsageError } from "./usage-error.mjs";
import { ops } from "./ops/index.mjs";

const ASYNC_OPS = new Set(["deploy", "test"]);

export { ensureTrace, metadataSuggestion, serial };

/** @typedef {import("./types.js").Handler} Handler */
/** @typedef {import("./types.js").BuiltinOp} BuiltinOp */
/** @typedef {import("./types.js").OpContext} OpContext */

/**
 * @typedef {object} HandlerOptions
 * @property {string} [home]
 * @property {(id: string) => any} [load]
 * @property {any} [supervisor]
 * @property {ReturnType<typeof createJobStore>} [jobs]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {(username?: string) => void} [onAuthChanged]
 * @property {(message: string) => void} [log]
 * @property {() => number} [now] Clock used for metadata cache expiry.
 */
/**
 * @param {string} sfRoot
 * @param {HandlerOptions} [options]
 */
export function createHandlers(sfRoot, { home = homedir(), load = sfRequire(sfRoot), supervisor, jobs, env = process.env, onAuthChanged = () => {}, log = console.error, now } = {}) {
  const jobStore = jobs ?? createJobStore({ log });
  // The Salesforce libraries are loaded from the user's sf install at runtime.
  const core = load("@salesforce/core");
  const { Duration } = load("@salesforce/kit");
  const lazy = (/** @type {string} */ name) => { /** @type {any} */ let mod; return () => (mod ??= load(name)); };
  const sdr = lazy("@salesforce/source-deploy-retrieve");
  const apex = lazy("@salesforce/apex-node");
  const tracking = lazy("@salesforce/source-tracking");
  const yaml = lazy("yaml");
  const loadAgents = lazy("@salesforce/agents");
  // Older or custom sf installs ship without it; only the agent commands need it.
  const agents = () => {
    try { return loadAgents(); }
    catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
      throw Object.assign(new Error("This command needs @salesforce/agents, which the installed sf CLI does not provide. Update sf (sf update), or run the `sf agent ...` command directly."),
        { name: "AgentsUnavailable" });
    }
  };
  const enqueueProject = serial();
  let inProjectQueue = false;
  /** @type {<T>(fn: () => Promise<T>, signal?: AbortSignal) => Promise<T>} */
  const projectQueue = (fn, signal) => enqueueProject(async () => {
    throwIfAborted(signal);
    inProjectQueue = true;
    try { return await fn(); } finally { inProjectQueue = false; }
  });
  function clearProjects() {
    if (!inProjectQueue) throw new Error("SfProject.clearInstances outside projectQueue");
    core.SfProject.clearInstances();
  }
  const session = createOrgSession({ core, home, env, onAuthChanged, now });
  const getPolicy = policyLoader({ home, env });

  const pluginRaw = supervisor && createPluginHandler({ supervisor, projectQueue, refreshAuth: session.refreshIfAuthChanged,
    suggest: metadataSuggestion,
    clearMetadata: (alias, username) => {
      session.clearDescribes(alias, username);
      session.clearImpact(alias, username);
    },
    policyCheck: (/** @type {any} */ input) => checkPolicy({ ...input, policy: getPolicy(), runtimeDir: session.runtimeDir() }),
    resolveOrg: async (/** @type {string | undefined} */ alias) => {
      const org = await session.getOrg(alias);
      const conn = org.getConnection();
      return { alias, username: org.getUsername(), apiVersion: conn.getApiVersion(), instanceUrl: conn.instanceUrl, type: await session.orgType(alias, org) };
    }
  });
  /** @type {Handler | undefined} */
  const plugin = pluginRaw ? async (args, transport) => {
    if (args?.async) {
      if (args.mode === "plan") throw new UsageError("--async cannot be combined with --plan.");
      const targetOrg = typeof args.targetOrg === "string" ? args.targetOrg : undefined;
      const operation = typeof args.operation === "string" ? args.operation : undefined;
      return jobStore.start({
        op: "plugin",
        operation,
        org: targetOrg,
        run: jobCtx => pluginRaw(args, { signal: jobCtx.signal, emit: jobCtx.emit })
      });
    }
    return pluginRaw(args, transport);
  } : undefined;

  /**
   * @param {string} operation
   * @param {import("./types.js").Request} args
   * @param {string[]} effects
   * @param {string} [alias] Alias for the policy's org overrides, when it differs from the org to connect to.
   * @param {string} [expected] Username that `args.org` must still resolve to.
   */
  async function policyGate(operation, args, effects, alias = args.org, expected = undefined) {
    const policy = getPolicy();
    // Default reads need no org lookup; custom read restrictions still apply.
    if (effects[0] !== "read" || Object.values(policy.rules).some(row => row.read !== "allow")) {
      const org = await session.withConn(args.org, (_conn, found) => found, { retry: true });
      const username = org.getUsername();
      if (expected !== undefined && username !== expected) {
        throw Object.assign(new Error(`An alias named ${expected} now points to ${username}, so the org this job runs against cannot be checked. Remove that alias and re-run the command.`),
          { errorCode: "org-changed" });
      }
      const { confirm, op, v, raw, async: _async, ...options } = args;
      checkPolicy({ operation, username, alias, options, effects,
        orgType: await session.orgType(args.org, org), policy, runtimeDir: session.runtimeDir(), confirm });
      return username;
    }
    // Default reads always resolve to "allow", so the confirmation store (runtimeDir) is never used here.
    else checkPolicy(/** @type {import("./policy.mjs").PolicyCheck} */ ({ operation, options: {}, effects, policy }));
  }

  // Policy first, then the project queue, then the connection: the order the handlers always used.
  /** @type {(op: BuiltinOp) => Handler} */
  const wrap = op => async (args, transport) => {
    /** @type {string | undefined} */
    let checkedUsername;
    if (op.policyTarget) {
      const target = op.policyTarget(jobStore, args);
      // Connect by the recorded username: the job's alias may have been repointed since.
      // An alias spelled like that username would redirect the lookup too, so it must resolve to itself.
      if (target) await policyGate(op.name, { ...args, org: target.username ?? target.org }, op.effects(args), target.org, target.username);
    } else if (op.policy) {
      checkedUsername = await policyGate(op.name, args, op.effects(args));
    }
    /** @param {import("./jobs.mjs").JobContext} [jobCtx] */
    const execute = jobCtx => {
      /** @type {OpContext} */
      const ctx = {
        session, core, Duration, sdr, apex, tracking, agents, yaml, home, getPolicy, clearProjects, jobs: jobStore,
        signal: jobCtx?.signal ?? transport?.signal,
        emit: jobCtx?.emit ?? transport?.emit,
        onCancel: jobCtx?.onCancel,
        isCancelRequested: jobCtx?.isCancelRequested,
        warn: transport?.log?.warn ?? log,
        state: {}
      };
      const exec = () => {
        if (op.needsOrg === false) return op.run(ctx, args);
        const retry = (typeof op.retry === "function" ? op.retry(args) : op.retry) === "safe";
        return session.withConn(args.org, (conn, org) => {
          const username = org.getUsername();
          if (checkedUsername !== undefined && username !== checkedUsername) {
            throw Object.assign(new Error(`Target org changed while waiting: ${args.org ?? "(default)"} now resolves to ${username}, approved for ${checkedUsername}. Re-run the command.`),
              { errorCode: "org-changed" });
          }
          return op.run({ ...ctx, conn, org }, args);
        }, { retry, backoff: op.backoff ?? retry, write: op.write, deployId: () => ctx.state.deployId });
      };
      return op.project ? projectQueue(exec, ctx.signal) : exec();
    };
    if (args?.async && ASYNC_OPS.has(op.name)) {
      return jobStore.start({ op: op.name, org: args.org, username: checkedUsername, run: execute });
    }
    return execute();
  };

  /** @type {Record<string, Handler>} */
  const handlers = { ...(plugin ? { plugin } : {}) };
  for (const op of ops) handlers[op.name] = wrap(op);
  Object.defineProperties(handlers, {
    sizes: { value: session.sizes },
    clearProjects: { value: clearProjects },
    jobs: { value: jobStore }
  });
  return handlers;
}

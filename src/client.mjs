import net from "node:net";
import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "./paths.mjs";
import {
  MAX_AUTH_LINE_BYTES,
  PipeAuthError,
  acquireStartLock,
  formatClientHello,
  formatClientProof,
  generateNonce,
  readPipeEndpoint,
  verifyServerHello
} from "./pipe-auth.mjs";
import { PROTOCOL } from "./version.mjs";

export { VERSION } from "./version.mjs";
export const SPAWN_LOCK_FILE = "sfd.spawn.lock";

export class DaemonError extends Error {}
/** An `autoStart: false` call reached a daemon of another version, which it may not replace. */
export class VersionMismatchError extends DaemonError {}

/** @typedef {import("./types.js").Request} Request */
/** @typedef {import("./types.js").Response} Response */
/** @typedef {(event: import("./types.js").ProgressEvent) => void} EventListener */

/**
 * @param {string} socket
 * @param {Request} req
 * @param {number} timeoutMs
 * @param {EventListener} [onEvent]
 * @param {{ secret: string }} [auth]
 * @returns {Promise<Response>}
 */
export function send(socket, req, timeoutMs, onEvent, auth) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(socket);
    conn.setEncoding("utf8");
    const timer = setTimeout(() => conn.destroy(new DaemonError(`sfd request timed out after ${timeoutMs / 1000} seconds.`)), timeoutMs);
    conn.on("close", () => clearTimeout(timer));
    let buf = "";
    const clientNonce = auth ? generateNonce() : undefined;
    /** @type {"auth-challenge" | "response"} */
    let phase = auth ? "auth-challenge" : "response";
    conn.on("connect", () => {
      if (auth && clientNonce) conn.write(formatClientHello(clientNonce));
      else conn.write(JSON.stringify(req) + "\n");
    });
    /** @type {Response | undefined} */
    let response;
    /** @type {unknown} */
    let parseError;
    const parseLine = (/** @type {string} */ line) => {
      try {
        const value = JSON.parse(line);
        if (value && typeof value === "object" && "event" in value) onEvent?.(value);
        else response = value;
      } catch (e) { parseError = e; }
    };
    conn.on("data", chunk => {
      buf += chunk;
      while (phase === "auth-challenge") {
        const nl = buf.indexOf("\n");
        const line = nl < 0 ? buf : buf.slice(0, nl);
        if (Buffer.byteLength(line) > MAX_AUTH_LINE_BYTES) {
          conn.destroy(asDaemonAuthError(new PipeAuthError("sfd pipe authentication failed: server challenge too large")));
          return;
        }
        if (nl < 0) return;
        buf = buf.slice(nl + 1);
        try {
          if (!auth || !clientNonce) throw new PipeAuthError("sfd pipe authentication failed: missing auth state");
          const serverNonce = verifyServerHello(line, auth.secret, clientNonce);
          const requestLine = JSON.stringify(req);
          conn.write(formatClientProof(auth.secret, clientNonce, serverNonce, requestLine) + requestLine + "\n");
          phase = "response";
        } catch (e) {
          conn.destroy(asDaemonAuthError(e));
          return;
        }
      }
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) parseLine(line);
      }
    });
    conn.on("end", () => {
      if (phase === "auth-challenge") {
        reject(asDaemonAuthError(new PipeAuthError("sfd pipe authentication failed: connection closed before server proof")));
        return;
      }
      if (buf.trim()) parseLine(buf);
      if (parseError || response === undefined) reject(new DaemonError(`Bad response from sfd: ${buf.slice(0, 200)}`));
      else resolve(response);
    });
    conn.on("error", reject);
  });
}

/** @param {unknown} err */
function asDaemonAuthError(err) {
  if (err instanceof DaemonError) return err;
  const wrapped = new DaemonError(err instanceof Error ? err.message : String(err), { cause: err });
  wrapped.name = "PipeAuthError";
  return wrapped;
}

/**
 * Send a content-free message to a pre-upgrade unauthenticated Windows pipe.
 * @param {string} legacyPipe
 * @param {string} line
 * @param {number} [timeoutMs]
 * @returns {Promise<Response | undefined>}
 */
function sendLegacyControl(legacyPipe, line, timeoutMs = 500) {
  return new Promise(resolve => {
    const conn = net.connect(legacyPipe);
    conn.setEncoding("utf8");
    let settled = false;
    /** @param {Response | undefined} value */
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    let buf = "";
    conn.on("connect", () => conn.write(line));
    conn.on("data", chunk => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try { finish(JSON.parse(buf.slice(0, nl))); }
      catch { finish(undefined); }
    });
    conn.on("end", () => {
      if (!buf.trim()) { finish(undefined); return; }
      try { finish(JSON.parse(buf)); }
      catch { finish(undefined); }
    });
    conn.on("error", () => finish(undefined));
  });
}

/**
 * Ask a pre-upgrade Windows daemon listening on the legacy predictable pipe to stop.
 * Never sends secrets, org aliases, or user request data.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<boolean>}
 */
export async function stopLegacyPipe(env = process.env) {
  const p = paths(env);
  if (!p.legacySocket) return false;
  const res = await sendLegacyControl(p.legacySocket, JSON.stringify({ op: "stop" }) + "\n");
  return !!res && res.status === 0 && "result" in res && typeof res.result === "object" && res.result !== null && /** @type {{ stopping?: unknown }} */ (res.result).stopping === true;
}

/**
 * Send a content-free ping to a pre-upgrade Windows daemon on the legacy pipe
 * so it drains on version mismatch before a replacement daemon starts.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<boolean>}
 */
export async function drainLegacyPipe(env = process.env) {
  const p = paths(env);
  if (!p.legacySocket) return false;
  const res = await sendLegacyControl(p.legacySocket, JSON.stringify({ op: "ping", v: "migration" }) + "\n");
  return !!res && res.restart === true;
}

/** @param {NodeJS.ProcessEnv} [env] */
export function startDaemon(env = process.env) {
  const p = paths(env);
  const out = openSync(join(p.dir, "sfd.boot.log"), "w");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./daemon.mjs", import.meta.url))], {
    detached: true, windowsHide: true, stdio: ["ignore", out, out], env
  });
  child.unref();
  closeSync(out);
  return child;
}

/**
 * Read a Windows pipe endpoint, retrying transient ACL command failures after
 * 50 ms. Guarantees at least one retry even if `deadline` has already passed
 * (a single ACL command can take 30 s), and continues retrying only while
 * inside `deadline`. Non-transient errors (such as ACL verdicts or ENOENT)
 * are thrown immediately.
 * @param {string} pipeFile
 * @param {{ deadline: number, readEndpoint?: (pipeFile: string) => import("./pipe-auth.mjs").PipeEndpoint | Promise<import("./pipe-auth.mjs").PipeEndpoint> }} options
 * @returns {Promise<import("./pipe-auth.mjs").PipeEndpoint>}
 */
export async function readEndpointRetrying(pipeFile, { deadline, readEndpoint = readPipeEndpoint }) {
  let retries = 0;
  for (;;) {
    try {
      return await readEndpoint(pipeFile);
    } catch (e) {
      const transient = e instanceof PipeAuthError && e.transient === true;
      if (!transient || (retries >= 1 && Date.now() >= deadline)) throw e;
      await new Promise(r => setTimeout(r, 50));
      // An optional retry must not start once the backoff has crossed the deadline.
      if (retries >= 1 && Date.now() >= deadline) throw e;
      retries++;
    }
  }
}

/**
 * @typedef {{
 *   exitCode?: number | null,
 *   signalCode?: NodeJS.Signals | null,
 *   on?: (event: string, listener: (...args: any[]) => void) => unknown,
 *   off?: (event: string, listener: (...args: any[]) => void) => unknown,
 *   removeListener?: (event: string, listener: (...args: any[]) => void) => unknown
 * }} SpawnedChild
 */

/** @param {SpawnedChild | void} child */
function watchChild(child) {
  /** @type {{ failed: boolean, code: number | null, signal: NodeJS.Signals | null, error: unknown }} */
  const state = { failed: false, code: null, signal: null, error: undefined };
  /** @type {(() => void) | undefined} */
  let onWake;
  const notify = () => {
    const wake = onWake;
    onWake = undefined;
    wake?.();
  };
  // Settles only for a spawn error, a signal or a non-zero exit. After exit code
  // 0 a daemon may still be answering, so a pending probe is left to finish.
  /** @type {() => void} */
  let interrupt = () => {};
  /** @type {Promise<undefined>} */
  const unsuccessful = new Promise(resolve => { interrupt = () => resolve(undefined); });
  /** @param {unknown} err */
  const onError = err => {
    if (state.failed) return;
    state.failed = true;
    state.error = err;
    interrupt();
    notify();
  };
  /** @param {number | null} code @param {NodeJS.Signals | null} signal */
  const onExit = (code, signal) => {
    if (state.failed) return;
    state.failed = true;
    state.code = code;
    state.signal = signal;
    if (code !== 0) interrupt();
    notify();
  };
  if (child && typeof child === "object") {
    if (child.exitCode !== undefined && child.exitCode !== null) {
      state.failed = true;
      state.code = child.exitCode;
      if (state.code !== 0) interrupt();
    } else if (child.signalCode !== undefined && child.signalCode !== null) {
      state.failed = true;
      state.signal = child.signalCode;
      interrupt();
    } else if (typeof child.on === "function") {
      child.on("error", onError);
      child.on("exit", onExit);
    }
  }
  return {
    state,
    unsuccessful,
    /** @param {number} ms */
    sleep: ms => new Promise(resolve => {
      if (state.failed) { resolve(undefined); return; }
      const timer = setTimeout(() => {
        onWake = undefined;
        resolve(undefined);
      }, ms);
      onWake = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
    }),
    dispose: () => {
      onWake = undefined;
      if (!child || typeof child !== "object") return;
      const remove = typeof child.off === "function" ? child.off : child.removeListener;
      if (typeof remove === "function") {
        remove.call(child, "error", onError);
        remove.call(child, "exit", onExit);
      }
    },
    toError: () => {
      if (state.error !== undefined) {
        const msg = state.error instanceof Error ? state.error.message : String(state.error);
        return new DaemonError(`sfd daemon failed to start (${msg}); see sfd.boot.log in the runtime directory.`, { cause: state.error });
      }
      const reason = state.signal ? `signal ${state.signal}` : `code ${state.code}`;
      return new DaemonError(`sfd daemon exited before starting (${reason}); see sfd.boot.log in the runtime directory.`);
    }
  };
}

/**
 * Ensure a daemon matching `PROTOCOL` is running, coordinating concurrent
 * callers through `sfd.spawn.lock` so only one spawns at a time while others
 * poll the endpoint concurrently and take over if the holder frees the lock or dies.
 * @param {{ dir: string, socket: string, pipeFile?: string }} runtimePaths
 * @param {number} timeoutMs
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   spawnDaemon?: (env: NodeJS.ProcessEnv) => SpawnedChild | void,
 *   readEndpoint?: (pipeFile: string) => import("./pipe-auth.mjs").PipeEndpoint | Promise<import("./pipe-auth.mjs").PipeEndpoint>,
 *   ping?: (socket: string, req: Request, timeoutMs: number, auth?: { secret: string }) => Promise<Response>,
 *   pollMs?: number
 * }} [options]
 */
export async function ensureDaemon(runtimePaths, timeoutMs, {
  env = process.env,
  spawnDaemon = startDaemon,
  readEndpoint = readPipeEndpoint,
  ping = (socket, req, pingTimeoutMs, auth) => send(socket, req, pingTimeoutMs, undefined, auth),
  pollMs = 50
} = {}) {
  const lockPath = join(runtimePaths.dir, SPAWN_LOCK_FILE);
  const deadline = Date.now() + timeoutMs;

  /**
   * @returns {Promise<{ response: Response } | { error: unknown }>}
   */
  const probeOnce = async () => {
    try {
      const target = runtimePaths.pipeFile
        ? await readEndpointRetrying(runtimePaths.pipeFile, { deadline, readEndpoint })
        : undefined;
      const pingTimeoutMs = target ? 3_000 : Math.max(1, Math.min(3_000, deadline - Date.now()));
      const res = await ping(
        target ? target.pipe : runtimePaths.socket,
        { op: "ping", v: PROTOCOL },
        pingTimeoutMs,
        target ? { secret: target.secret } : undefined
      );
      if (res && typeof res === "object" && "restart" in res && res.restart) {
        return { error: new Error("daemon restarting") };
      }
      return { response: res };
    } catch (e) {
      if (e instanceof PipeAuthError || e?.name === "PipeAuthError") throw asDaemonAuthError(e);
      return { error: e };
    }
  };

  /** @param {unknown} err */
  const timeoutError = err => {
    const e = /** @type {NodeJS.ErrnoException & { message?: string }} */ (err);
    return new DaemonError(`sfd did not start within ${timeoutMs} ms (${e?.code ?? e?.message ?? "still starting"}); see sfd.boot.log in the runtime directory.`);
  };

  /** @type {unknown} */
  let lastError;
  let probed = false;
  for (;;) {
    if (probed && Date.now() >= deadline) throw timeoutError(lastError);

    /** @type {import("./pipe-auth.mjs").LockHandle | undefined} */
    let lock;
    try {
      lock = await acquireStartLock(lockPath, 0);
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e)?.code !== "ELOCKTIMEOUT") throw e;
    }

    if (lock) {
      /** @type {ReturnType<typeof watchChild> | undefined} */
      let watcher;
      try {
        if (probed && Date.now() >= deadline) throw timeoutError(lastError);
        // Another caller may have finished starting the daemon before we won the lock.
        probed = true;
        const initial = await probeOnce();
        if ("response" in initial) return initial.response;
        lastError = initial.error;
        if (Date.now() >= deadline) throw timeoutError(lastError);

        watcher = watchChild(spawnDaemon(env));
        const activeWatcher = watcher;

        for (;;) {
          if (activeWatcher.state.failed) break;
          if (Date.now() >= deadline) throw timeoutError(lastError);
          // A failed child must not keep the lock until a pending probe returns.
          const check = await Promise.race([probeOnce(), activeWatcher.unsuccessful]);
          if (check === undefined) break;
          if ("response" in check) return check.response;
          lastError = check.error;
          if (activeWatcher.state.failed) break;
          if (Date.now() >= deadline) throw timeoutError(lastError);
          await activeWatcher.sleep(pollMs);
        }
        // Exit 0 is not a failed start: the child lost the election to a live
        // daemon, or idle-exited before this caller reached it. Release the lock
        // and carry on below, so a later pass can spawn again before the deadline.
        if (activeWatcher.state.code !== 0) throw activeWatcher.toError();
      } finally {
        watcher?.dispose();
        lock.release();
      }
    }

    // Waiter path, also taken after a child exits 0: never spawn while the lock
    // is held, and do not queue on the lock to probe. Loop back so we take over if the holder releases or dies.
    if (probed && Date.now() >= deadline) throw timeoutError(lastError);
    probed = true;
    const check = await probeOnce();
    if ("response" in check) return check.response;
    lastError = check.error;
    if (Date.now() >= deadline) throw timeoutError(lastError);
    await new Promise(r => setTimeout(r, pollMs));
  }
}

/**
 * @typedef {object} CallOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {boolean} [autoStart]
 * @property {boolean} [migrateLegacy]
 * @property {number} [startTimeoutMs]
 * @property {EventListener} [onEvent]
 * @property {boolean} [health]
 * @property {number} [defaultWaitMinutes]
 */

// Send one request. With `autoStart`, start the daemon if needed and replace it on a version mismatch.
/**
 * @param {string} op
 * @param {Record<string, unknown> & { waitMinutes?: number }} [args]
 * @param {CallOptions} [options]
 * @returns {Promise<import("./types.js").OkResponse | import("./types.js").ErrorResponse>}
 */
export async function call(op, args = {}, { env = process.env, autoStart = true, migrateLegacy = true, startTimeoutMs = 30_000, onEvent, health = false, defaultWaitMinutes = 0 } = {}) {
  const p = paths(env);
  /** @type {Request} */
  const req = { ...args, op, v: PROTOCOL };
  let migratedLegacy = !migrateLegacy;
  for (let attempt = 0; attempt < 3; attempt++) {
    /** @type {Response} */
    let res;
    try {
      const configured = Number(env.SFD_TIMEOUT_SECONDS);
      const waitMinutes = args.waitMinutes ?? defaultWaitMinutes;
      const timeoutMs = Number.isFinite(configured) && configured > 0
        ? configured * 1000
        : health ? 3000 : Math.max(120_000, waitMinutes * 60_000 + 60_000);
      if (p.pipeFile) {
        /** @type {import("./pipe-auth.mjs").PipeEndpoint} */
        let endpoint;
        try {
          endpoint = await readEndpointRetrying(p.pipeFile, { deadline: Date.now() + startTimeoutMs });
        } catch (e) {
          if (e instanceof PipeAuthError) throw asDaemonAuthError(e);
          if (e.code === "ENOENT" && autoStart && !migratedLegacy && p.legacySocket) {
            migratedLegacy = true;
            // Content-free ping triggers drain on any pre-upgrade unauthenticated daemon.
            await drainLegacyPipe(env);
          }
          throw e;
        }
        res = await send(endpoint.pipe, req, timeoutMs, onEvent, { secret: endpoint.secret });
      } else {
        res = await send(p.socket, req, timeoutMs, onEvent);
      }
    } catch (e) {
      if (!autoStart || !["ENOENT", "ECONNREFUSED"].includes(e.code)) throw e;
      await ensureDaemon(p, startTimeoutMs, { env });
      continue;
    }
    // Without strictNullChecks, `!res.restart` does not narrow the union.
    if (!res.restart) return /** @type {import("./types.js").OkResponse | import("./types.js").ErrorResponse} */ (res);
    if (!autoStart) {
      throw new VersionMismatchError("Version mismatch: the running sfd daemon is a different version from this client. The request did not run and no daemon was started. Any running jobs stay in the old daemon; the next command that starts a daemon replaces it, and those jobs can then no longer be looked up. `sfd stop` ends the old daemon now and aborts them.");
    }
    // The old daemon is draining and has freed the socket path; start ours.
    await ensureDaemon(p, startTimeoutMs, { env });
  }
  throw new DaemonError("sfd kept asking for a restart; run `sfd stop` and retry.");
}

/**
 * Whether a daemon of any version answers. The ping is passive, so asking never drains it.
 * @param {NodeJS.ProcessEnv} [env]
 */
export async function isRunning(env = process.env) {
  try {
    await call("ping", { passive: true }, { env, autoStart: false, health: true });
    return true;
  } catch (e) {
    if (e instanceof VersionMismatchError) return true;
    if (["ENOENT", "ECONNREFUSED"].includes(e.code)) return false;
    throw e;
  }
}

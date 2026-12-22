import net from "node:net";
import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "./paths.mjs";
import {
  MAX_AUTH_LINE_BYTES,
  PipeAuthError,
  formatClientHello,
  formatClientProof,
  generateNonce,
  readPipeEndpoint,
  verifyServerHello
} from "./pipe-auth.mjs";
import { PROTOCOL } from "./version.mjs";

export { VERSION } from "./version.mjs";

export class DaemonError extends Error {}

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
}

/**
 * @param {string} socket
 * @param {number} timeoutMs
 * @param {string} [pipeFile]
 */
async function waitForSocket(socket, timeoutMs, pipeFile) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const target = pipeFile ? readPipeEndpoint(pipeFile) : undefined;
      return await send(target ? target.pipe : socket, { op: "ping", v: PROTOCOL }, Math.max(1, Math.min(3000, deadline - Date.now())), undefined, target ? { secret: target.secret } : undefined);
    } catch (e) {
      if (e instanceof PipeAuthError || e?.name === "PipeAuthError") throw asDaemonAuthError(e);
      if (Date.now() > deadline) throw new DaemonError(`sfd did not start within ${timeoutMs} ms (${e.code ?? e.message}); see sfd.boot.log in the runtime directory.`);
      await new Promise(r => setTimeout(r, 50));
    }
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

// Send one request, starting the daemon if needed and replacing it once on a version mismatch.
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
          endpoint = readPipeEndpoint(p.pipeFile);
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
      startDaemon(env);
      await waitForSocket(p.socket, startTimeoutMs, p.pipeFile);
      continue;
    }
    // Without strictNullChecks, `!res.restart` does not narrow the union.
    if (!res.restart) return /** @type {import("./types.js").OkResponse | import("./types.js").ErrorResponse} */ (res);
    // The old daemon is draining and has freed the socket path; start ours.
    startDaemon(env);
    await waitForSocket(p.socket, startTimeoutMs, p.pipeFile);
  }
  throw new DaemonError("sfd kept asking for a restart; run `sfd stop` and retry.");
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function isRunning(env = process.env) {
  try {
    await call("ping", {}, { env, autoStart: false, health: true });
    return true;
  } catch (e) {
    if (["ENOENT", "ECONNREFUSED"].includes(e.code)) return false;
    throw e;
  }
}

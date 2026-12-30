import net from "node:net";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { isPipe } from "./paths.mjs";
import {
  AUTH_TIMEOUT_MS,
  MAX_AUTH_LINE_BYTES,
  PIPE_AUTH_VERSION,
  PipeAuthError,
  START_LOCK_TIMEOUT_MS,
  acquireStartLock,
  formatServerHello,
  generateNonce,
  generatePipeSecret,
  parseClientHello,
  randomPipeName,
  readPipeEndpoint,
  removePipeEndpoint,
  requestMac,
  safeHexEqual,
  startLockPath,
  tryAcquireStartLock,
  verifyClientProof,
  verifyServerHello,
  writePipeEndpoint
} from "./pipe-auth.mjs";

// Newline-delimited JSON over a Unix socket: one request and one response per connection.
// Responses are {status: 0, result} | {status: 1, name, message} | {restart: true}.

export class AlreadyRunning extends Error {}

/** How long a `version` or `stale` drain waits for running background jobs. */
export const DRAIN_CAP_MS = 60 * 60_000;
const DRAIN_POLL_MS = 100;

// Looking at jobs or at the daemon must not drain the daemon that owns running jobs.
const JOB_CONTROL_OPS = new Set(["jobStatus", "jobWait", "jobList", "jobCancel", "status"]);

/** Drains that replace the daemon let its jobs finish; `stop` and signals do not. */
const waitsForJobs = (/** @type {string} */ reason) => reason === "version" || reason === "stale";

/** @typedef {import("./types.js").Response} Response */
/** @typedef {import("./types.js").Transport} Transport */

/**
 * @param {string} socket
 * @returns {Promise<boolean>}
 */
function probe(socket) {
  return new Promise(resolve => {
    const s = net.connect(socket, () => { s.destroy(); resolve(true); });
    s.on("error", () => resolve(false));
  });
}

/**
 * Probe an authenticated pipe or socket by verifying the server challenge proof.
 * @param {string} socket
 * @param {string} secret
 * @returns {Promise<boolean>}
 */
function probeAuth(socket, secret) {
  return new Promise(resolve => {
    const clientNonce = generateNonce();
    const s = net.connect(socket);
    s.setEncoding("utf8");
    let settled = false;
    /** @param {boolean} ok */
    const done = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 1_000);
    let buf = "";
    s.once("connect", () => s.write(JSON.stringify({ auth: PIPE_AUTH_VERSION, clientNonce }) + "\n"));
    s.on("data", chunk => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      const line = nl < 0 ? buf : buf.slice(0, nl);
      if (Buffer.byteLength(line) > MAX_AUTH_LINE_BYTES) { done(false); return; }
      if (nl < 0) return;
      try { verifyServerHello(line, secret, clientNonce); done(true); }
      catch { done(false); }
    });
    s.on("error", () => done(false));
    s.on("end", () => done(false));
  });
}

/**
 * Read a pipe endpoint, retrying once after 50 ms on a transient ACL command failure.
 * @param {string} pipeFile
 * @param {{ allowUnix: boolean, checkAcl?: boolean, aclOps?: import("./pipe-auth.mjs").AclOps }} opts
 * @returns {Promise<import("./pipe-auth.mjs").PipeEndpoint>}
 */
async function readPipeEndpointWithRetry(pipeFile, opts) {
  for (let attempt = 0; ; attempt++) {
    try {
      return readPipeEndpoint(pipeFile, opts);
    } catch (e) {
      if (e instanceof PipeAuthError && e.transient === true && attempt === 0) {
        await new Promise(r => setTimeout(r, 50));
        continue;
      }
      throw e;
    }
  }
}

/**
 * @param {net.Server} server
 * @param {string} socket
 * @returns {Promise<void>}
 */
function listenOnce(server, socket) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => { server.off("error", reject); resolve(); });
  });
}

/** @type {import("./types.js").Logger} */
const noopLog = { info() {}, warn() {}, child() { return this; } };

/**
 * @typedef {object} ServerOptions
 * @property {string} socket
 * @property {string} [pipeFile] Endpoint descriptor file for mutual HMAC auth (required for Windows named pipes).
 * @property {boolean} [checkAcl] Override endpoint ACL checking (defaults to `process.platform === "win32"`).
 * @property {import("./pipe-auth.mjs").AclOps} [aclOps] Optional ACL operations override for endpoint checks.
 * @property {number} [lockTimeoutMs] Explicit override for both election and drain start-lock waits.
 * @property {string} version Protocol version; requests with another `v` get `{restart: true}`.
 * @property {Record<string, import("./types.js").Handler>} handlers
 * @property {import("./types.js").Logger} [log]
 * @property {number} [idleMs]
 * @property {number} [maxRequestBytes]
 * @property {number} [readTimeoutMs]
 * @property {() => boolean} [isStale]
 * @property {() => boolean} [hasBackgroundWork]
 * @property {number} [drainCapMs] Longest a `version` or `stale` drain waits for background work.
 * @property {() => void} [onDrainDeadline] Abort background work that outlived `drainCapMs`.
 * @property {() => void} [onElected]
 * @property {(reason: string) => void} [onDrain]
 * @property {() => void} [onEndpointRemoved]
 * @property {(reason: string) => void} [onExit]
 */

/** @param {ServerOptions} options */
export async function startServer({ socket, pipeFile, checkAcl, aclOps, lockTimeoutMs, version, handlers, log = noopLog, idleMs = 60 * 60_000, maxRequestBytes = 8 * 1024 * 1024, readTimeoutMs = 30_000, isStale = () => false, hasBackgroundWork = () => false, drainCapMs = DRAIN_CAP_MS, onElected = () => {}, onDrain = () => {}, onDrainDeadline = () => {}, onEndpointRemoved = () => {}, onExit = () => {} }) {
  const electionLockTimeoutMs = lockTimeoutMs ?? (process.platform === "win32" ? 30_000 : START_LOCK_TIMEOUT_MS);
  const drainLockTimeoutMs = lockTimeoutMs ?? START_LOCK_TIMEOUT_MS;
  const usePipe = isPipe(socket);
  if (usePipe && !pipeFile) {
    throw new Error("pipeFile is required for Windows named pipes");
  }
  const secret = pipeFile ? generatePipeSecret() : undefined;
  let activeSocket = usePipe ? randomPipeName() : socket;
  let seq = 0;
  let active = 0;
  /** @type {NodeJS.Timeout | undefined} */
  let idleTimer;
  /** @type {string | undefined} */
  let draining;
  let cleaned = !pipeFile;
  let exited = false;
  let drainDeadline = 0;
  let deadlinePassed = false;
  /** @type {NodeJS.Timeout | undefined} */
  let drainTimer;

  const maybeExit = () => {
    if (!draining || exited) return;
    // The cap also runs while requests are in flight: one of them may yet start a job.
    if (!deadlinePassed && waitsForJobs(draining) && (hasBackgroundWork() || active > 0 || !cleaned)) {
      const remaining = drainDeadline - performance.now();
      if (remaining > 0) {
        // Nothing calls back when a job ends, so poll. The timer stays ref'd to keep the process alive.
        drainTimer ??= setTimeout(() => { drainTimer = undefined; maybeExit(); }, Math.min(DRAIN_POLL_MS, remaining));
        return;
      }
      // Abort now: in-flight requests still finish, however long they take.
      deadlinePassed = true;
      log.warn("drain deadline passed; ending background work");
      onDrainDeadline();
    }
    if (active === 0 && cleaned) {
      exited = true;
      clearTimeout(drainTimer);
      onExit(draining);
    }
  };

  /** @param {unknown} e */
  const cleanupError = e => {
    const code = /** @type {NodeJS.ErrnoException | undefined} */ (e)?.code;
    return typeof code === "string" ? code : e instanceof Error ? e.name : "Error";
  };

  // Stop accepting connections and free the socket path right away, so a replacement
  // daemon can bind it, but let in-flight requests (deploys, test runs) finish.
  // When pipeFile is configured, coordinate endpoint removal with sfd.lock so a
  // draining daemon cannot unlink a successor's newly published endpoint.
  /** @param {string} reason */
  const drain = reason => {
    if (draining) {
      // A stop or signal ends a drain that is still waiting for jobs.
      if (waitsForJobs(draining) && !waitsForJobs(reason)) {
        draining = reason;
        maybeExit();
      }
      return;
    }
    draining = reason;
    drainDeadline = performance.now() + drainCapMs;
    clearTimeout(idleTimer);
    onDrain(reason);
    server.close();
    if (pipeFile) {
      const lockPath = startLockPath(pipeFile);
      /** @type {import("./pipe-auth.mjs").LockHandle | null} */
      let immediate = null;
      let syncFailed = false;
      try {
        immediate = tryAcquireStartLock(lockPath);
        if (immediate) {
          const removed = removePipeEndpoint(pipeFile, activeSocket, { lock: immediate });
          if (removed) onEndpointRemoved();
          if (!isPipe(activeSocket) && (removed || !existsSync(pipeFile))) {
            try { unlinkSync(activeSocket); } catch {}
          }
        }
      } catch (e) {
        syncFailed = true;
        // Do not unlink without holding sfd.lock; a live successor may own the endpoint.
        log.warn("endpoint cleanup failed", { error: cleanupError(e) });
      } finally {
        immediate?.release();
      }
      if (immediate || syncFailed) {
        cleaned = true;
      } else {
        void (async () => {
          /** @type {import("./pipe-auth.mjs").LockHandle | undefined} */
          let lock;
          try {
            lock = await acquireStartLock(lockPath, drainLockTimeoutMs);
            if (lock.isHeld()) {
              const removed = removePipeEndpoint(pipeFile, activeSocket, { lock });
              if (removed) onEndpointRemoved();
              if (!isPipe(activeSocket) && (removed || !existsSync(pipeFile))) {
                try { unlinkSync(activeSocket); } catch {}
              }
            }
          } catch (e) {
            // Do not unlink without holding sfd.lock; a live successor may own the endpoint.
            log.warn("endpoint cleanup failed", { error: cleanupError(e) });
          } finally {
            lock?.release();
            cleaned = true;
            maybeExit();
          }
        })();
      }
    } else if (!isPipe(activeSocket)) {
      try { unlinkSync(activeSocket); } catch {}
    }
    maybeExit();
  };
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (active !== 0) return;
      if (hasBackgroundWork()) { armIdle(); return; }
      drain("idle");
    }, idleMs);
    idleTimer.unref?.();
  };

  /**
   * @param {unknown} req
   * @returns {req is import("./types.js").RequestEnvelope}
   */
  // Only a well-formed envelope is dispatched or may drain the daemon. `stop` may omit `v`:
  // a client with no knowledge of this daemon's protocol sends it bare.
  const isRequest = req => {
    if (req === null || typeof req !== "object" || Array.isArray(req)) return false;
    const { op, v } = /** @type {{op?: unknown, v?: unknown}} */ (req);
    return typeof op === "string" && (typeof v === "string" || (op === "stop" && v === undefined));
  };

  /**
   * Whether a request leaves the daemon listening despite a version mismatch or stale install.
   * @param {import("./types.js").RequestEnvelope} req
   */
  const keepsDaemon = req => (req.op === "ping" && req.passive === true) || (JOB_CONTROL_OPS.has(req.op) && hasBackgroundWork());

  /**
   * @param {unknown} req
   * @param {Transport} transport
   * @returns {Promise<Response>}
   */
  async function respond(req, transport) {
    if (!isRequest(req)) return { status: 1, name: "BadRequest", message: "Malformed sfd request" };
    if (req.op === "stop") return { status: 0, result: { stopping: true } };
    if (req.v !== version) return { restart: true };
    // `v` matched the protocol string, so the envelope is a complete request.
    const request = /** @type {import("./types.js").Request} */ (req);
    const handler = Object.hasOwn(handlers, req.op) ? handlers[req.op] : undefined;
    if (typeof handler !== "function") return { status: 1, name: "UnknownOperation", message: `Unknown operation: ${req.op}` };
    try {
      return { status: 0, result: await handler(request, transport) };
    } catch (e) {
      return { status: 1, name: e.name ?? "Error", message: e.message ?? String(e), errorCode: e.errorCode, ...(e.exitCode === 4 ? { exitCode: 4, approvalRequired: e.approvalRequired, effect: e.effect, orgType: e.orgType, summary: e.summary, plan: e.plan } : {}), ...(e.trace ? { trace: e.trace } : {}), ...(req.raw && e.actions ? { actions: e.actions } : {}) };
    }
  }

  const server = net.createServer(conn => {
    conn.setEncoding("utf8");
    let buf = "";
    /** @type {"auth-hello" | "auth-proof" | "request"} */
    let phase = secret ? "auth-hello" : "request";
    /** @type {string | undefined} */
    let clientNonce;
    /** @type {string | undefined} */
    let serverNonce;
    /** @type {string | undefined} */
    let expectedReqMac;
    let handling = false;
    const readTimer = setTimeout(() => conn.destroy(), readTimeoutMs);
    /** @type {NodeJS.Timeout | undefined} */
    let authTimer = secret ? setTimeout(() => conn.destroy(), Math.min(readTimeoutMs, AUTH_TIMEOUT_MS)) : undefined;
    conn.once("close", () => {
      clearTimeout(readTimer);
      clearTimeout(authTimer);
    });
    conn.on("error", () => {});

    /** @param {string} line */
    const handleRequestLine = async line => {
      active++;
      clearTimeout(idleTimer);
      /** @type {unknown} */
      let req;
      /** @type {Response | undefined} */
      let res;
        try {
        try { req = JSON.parse(line); } catch { req = undefined; }
        const valid = isRequest(req);
        const reqId = valid ? `r${++seq}` : undefined;
        const t0 = performance.now();
        const controller = new AbortController();
        let responded = false;
        conn.once("close", () => { if (!responded) controller.abort(); });
        res = await respond(req, {
          signal: controller.signal,
          log: log.child({ reqId }),
          emit: (/** @type {unknown} */ event) => { if (!conn.destroyed) conn.write(JSON.stringify(event) + "\n"); }
        });
        let output;
        try { output = JSON.stringify(res); }
        catch (e) { res = { status: 1, name: "SerializeError", message: e.message }; output = JSON.stringify(res); }
        responded = true;
        conn.end(output + "\n");
        // `valid` came from isRequest(req), but a reassigned `let` does not keep the narrowing.
        const envelope = /** @type {import("./types.js").RequestEnvelope} */ (req);
        if (valid) log.info("request", { reqId, op: envelope.op, org: typeof envelope.org === "string" ? envelope.org : undefined, qLen: typeof envelope.q === "string" ? envelope.q.length : undefined, ms: Math.round(performance.now() - t0), status: res.status ?? (res.restart ? "restart" : undefined), error: res.name, aborted: controller.signal.aborted });
        else log.warn("rejected request", { error: "BadRequest" });
      } finally {
        active--;
        if (isRequest(req)) {
          if (req.op === "stop") drain("stop");
          else if (!keepsDaemon(req)) {
            if (res?.restart) drain("version");
            else if (isStale()) drain("stale");
          }
        }
        if (draining) maybeExit();
        else if (active === 0) armIdle();
      }
    };

    const rejectUnauth = () => {
      handling = true;
      conn.removeAllListeners("data");
      clearTimeout(readTimer);
      clearTimeout(authTimer);
      log.warn("rejected unauthorized connection", { error: "Unauthorized" });
      conn.destroy();
    };

    conn.on("data", chunk => {
      if (handling) return;
      buf += chunk;
      while (!handling) {
        const nl = buf.indexOf("\n");
        const line = nl < 0 ? buf : buf.slice(0, nl);
        if (phase === "auth-hello" || phase === "auth-proof") {
          if (Buffer.byteLength(line) > MAX_AUTH_LINE_BYTES) {
            rejectUnauth();
            return;
          }
          if (nl < 0) return;
          buf = buf.slice(nl + 1);
          if (phase === "auth-hello") {
            const nonce = parseClientHello(line);
            if (!nonce || !secret) {
              rejectUnauth();
              return;
            }
            clientNonce = nonce;
            serverNonce = generateNonce();
            conn.write(formatServerHello(secret, clientNonce, serverNonce));
            phase = "auth-proof";
          } else {
            const verified = secret && clientNonce && serverNonce
              ? verifyClientProof(line, secret, clientNonce, serverNonce)
              : null;
            if (!verified) {
              rejectUnauth();
              return;
            }
            expectedReqMac = verified.reqMac;
            clearTimeout(authTimer);
            authTimer = undefined;
            phase = "request";
          }
          continue;
        }
        if (Buffer.byteLength(line) > maxRequestBytes) {
          handling = true;
          conn.removeAllListeners("data");
          clearTimeout(readTimer);
          clearTimeout(authTimer);
          log.warn("rejected request", { error: "BadRequest" });
          conn.end(JSON.stringify({ status: 1, name: "BadRequest", message: "Request too large" }) + "\n");
          return;
        }
        if (nl < 0) return;
        handling = true;
        clearTimeout(readTimer);
        clearTimeout(authTimer);
        conn.removeAllListeners("data");
        if (secret && clientNonce && serverNonce && expectedReqMac !== undefined) {
          if (!safeHexEqual(expectedReqMac, requestMac(secret, clientNonce, serverNonce, line))) {
            rejectUnauth();
            return;
          }
        }
        void handleRequestLine(line);
        return;
      }
    });
  });

  const lockStart = performance.now();
  /** @type {import("./pipe-auth.mjs").LockHandle | undefined} */
  let lock;
  if (pipeFile) {
    try {
      lock = await acquireStartLock(startLockPath(pipeFile), electionLockTimeoutMs);
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e)?.code === "ELOCKTIMEOUT") {
        try {
          const published = await readPipeEndpointWithRetry(pipeFile, { allowUnix: !usePipe, checkAcl, aclOps });
          if (await probeAuth(published.pipe, published.secret)) {
            throw new AlreadyRunning("sfd is already running");
          }
        } catch (probeErr) {
          if (probeErr instanceof AlreadyRunning) throw probeErr;
        }
      }
      throw e;
    }
  }
  const lockWaitMs = pipeFile ? Math.round(performance.now() - lockStart) : 0;
  try {
    if (pipeFile) {
      /** @type {import("./pipe-auth.mjs").PipeEndpoint | undefined} */
      let existing;
      try {
        existing = await readPipeEndpointWithRetry(pipeFile, { allowUnix: !usePipe, checkAcl, aclOps });
      } catch (e) {
        if (e instanceof PipeAuthError && e.transient === true) throw e;
      }
      if (existing && await probeAuth(existing.pipe, existing.secret)) {
        throw new AlreadyRunning("sfd is already running");
      }
    }

    let listened = false;
    for (let attempt = 0; attempt < (usePipe ? 3 : 1); attempt++) {
      try {
        await listenOnce(server, activeSocket);
        listened = true;
        break;
      } catch (e) {
        if (e.code !== "EADDRINUSE") throw e;
        if (usePipe) {
          activeSocket = randomPipeName();
          continue;
        }
        if (await probe(activeSocket)) throw new AlreadyRunning("sfd is already running");
        unlinkSync(activeSocket);
        await listenOnce(server, activeSocket);
        listened = true;
        break;
      }
    }
    if (!listened) throw new Error(`Could not bind named pipe after retries`);
    if (!isPipe(activeSocket)) chmodSync(activeSocket, 0o600);
    if (pipeFile && secret) {
      try {
        if (lock && !lock.isHeld()) {
          throw new Error("sfd start lock was lost before publishing endpoint");
        }
        const publishStart = performance.now();
        writePipeEndpoint(pipeFile, { v: PIPE_AUTH_VERSION, pipe: activeSocket, secret }, { restrictAcl: checkAcl, aclOps });
        const publishMs = Math.round(performance.now() - publishStart);
        log.info("daemon elected", { lockWaitMs, publishMs });
        onElected();
      } catch (e) {
        server.close();
        if (!isPipe(activeSocket)) try { unlinkSync(activeSocket); } catch {}
        throw e;
      }
    } else {
      onElected();
    }
  } finally {
    lock?.release();
  }
  armIdle();
  return { server, drain, socket: activeSocket };
}

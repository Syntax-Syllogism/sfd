// In-memory daemon job store with a token-free JSON snapshot in the runtime dir.
// Jobs do not survive a daemon restart; completed jobs expire 24 h after completion.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { pluginResultExitCode } from "./plugin/envelope.mjs";

export const DEFAULT_JOB_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_EVENTS = 50;
const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60_000;

const SAFE_PHASE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const SAFE_EVENTS = new Set(["progress", "notice", "started", "done"]);
const SAFE_PLUGIN_PHASES = new Set([
  "queued", "running", "planning", "applying", "pending", "inprogress",
  "succeeded", "completed", "failed", "canceled", "cancelled", "canceling", "done", "aborted"
]);
const SAFE_ERROR_NAMES = new Set([
  "Error", "Aborted", "Timeout", "UsageError",
  "DeployFailed", "TestsFailed", "PluginFailures", "PluginError",
  "CancelFailed", "PolicyDenied", "ApprovalRequired", "JobNotFound",
  "INVALID_SESSION_ID", "INVALID_AUTH_HEADER", "NOT_FOUND"
]);
const SAFE_PLUGIN_ERROR_CODES = new Set([
  "error", "usage", "aborted", "invalid-plugin", "unknown-operation",
  "plugin-missing", "no-project", "plan-exceeds-effects", "invalid-plan",
  "invalid-options", "invalid-failures", "missing-salesforce-core",
  "worker-start-timeout", "worker-crashed", "worker-idle", "plugin-changed",
  "policy-denied", "approval-required"
]);
const SAFE_BUILTIN_ERROR_CODES = new Set([
  "policy-denied", "approval-required", "cancel-failed", "job-not-found",
  "org-changed", "INVALID_SESSION_ID", "INVALID_AUTH_HEADER", "NOT_FOUND",
  "Pending", "InProgress", "Succeeded", "SucceededPartial", "Failed", "Canceling", "Canceled"
]);
const SAFE_OP = /^[a-z][a-zA-Z0-9-]{0,31}$/;
const SAFE_OPERATION = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
const SAFE_JOB_ID = /^job-[0-9a-f]{12}$/;
const SAFE_ORG = /^[^\s!\x00-\x1f\x7f]{1,128}$/;
const SF_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** @typedef {"running" | "succeeded" | "failed" | "canceled"} JobStatus */

/**
 * @typedef {object} JobError
 * @property {string} name
 * @property {string} message
 * @property {string} [errorCode]
 * @property {number} [exitCode]
 * @property {unknown} [approvalRequired]
 * @property {unknown} [effect]
 * @property {unknown} [orgType]
 * @property {unknown} [summary]
 * @property {unknown} [plan]
 * @property {unknown} [trace]
 * @property {unknown} [actions]
 */

/**
 * @typedef {object} JobSummary
 * @property {string} id
 * @property {string} op
 * @property {string} [operation]
 * @property {string} [org]
 * @property {JobStatus} status
 * @property {boolean} [cancelRequested]
 * @property {boolean} [cancelFailed]
 * @property {"uncertain"} [remoteState]
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {string} [completedAt]
 * @property {string} [expiresAt]
 * @property {Record<string, unknown>} [latestEvent]
 * @property {number} eventCount
 * @property {JobError} [error]
 * @property {string} [cancelWarning]
 */

/**
 * @typedef {JobSummary & { result?: unknown, events: Record<string, unknown>[], timedOut?: boolean }} JobDetail
 */

/**
 * @typedef {object} JobContext
 * @property {string} jobId
 * @property {AbortSignal} signal
 * @property {(event: unknown) => void} emit
 * @property {(hook: () => Promise<void> | void) => void} onCancel
 * @property {() => boolean} isCancelRequested
 */

/**
 * @typedef {object} InternalJob
 * @property {string} id
 * @property {string} op
 * @property {string} [operation]
 * @property {string} [org]
 * @property {string} [username] Username the start was approved for. Memory only; never summarized or written.
 * @property {JobStatus} status
 * @property {boolean} cancelRequested
 * @property {boolean} explicitCancel
 * @property {boolean} cancelFailed
 * @property {"uncertain"} [remoteState]
 * @property {number} createdAtMs
 * @property {number} updatedAtMs
 * @property {number} [completedAtMs]
 * @property {number} [expiresAtMs]
 * @property {Record<string, unknown>[]} events
 * @property {Record<string, unknown>} [latestEvent]
 * @property {number} eventCount
 * @property {unknown} result
 * @property {JobError} [error]
 * @property {string} [cancelWarning]
 * @property {AbortController} controller
 * @property {(() => Promise<void> | void) | undefined} cancelHook
 * @property {Promise<void> | undefined} cancelPromise
 * @property {Promise<void>} done
 * @property {Set<(event: Record<string, unknown>) => void>} listeners
 */

/**
 * Exit code corresponding to a resolved operation result.
 * Shared by job outcome classification and `sfd job wait`.
 * @param {string} op
 * @param {any} result
 * @returns {number}
 */
export function jobResultExitCode(op, result) {
  if (op === "deploy") return result?.success ? 0 : 1;
  if (op === "test") return result?.failing === 0 && !result?.setupFailures?.length ? 0 : 1;
  if (op === "plugin") return pluginResultExitCode(result);
  return 0;
}

/**
 * Derive a job's terminal status and summary error from an operation's resolved result.
 * @param {string} op
 * @param {any} result
 * @returns {{ status: "succeeded" | "failed", error?: JobError }}
 */
function classifyOutcome(op, result) {
  const exitCode = jobResultExitCode(op, result);
  if (exitCode === 0) return { status: "succeeded" };
  if (op === "deploy") {
    const counts = [
      result?.numberComponentErrors ? `${result.numberComponentErrors} component error(s)` : "",
      result?.numberTestErrors ? `${result.numberTestErrors} test error(s)` : ""
    ].filter(Boolean).join(", ");
    const message = result?.errorMessage || `Deploy failed (${result?.status ?? "unknown"}${counts ? `: ${counts}` : ""})`;
    return {
      status: "failed",
      error: {
        name: "DeployFailed",
        message,
        ...(typeof result?.status === "string" ? { errorCode: result.status } : {}),
        exitCode
      }
    };
  }
  if (op === "test") {
    const parts = [
      result?.failing > 0 ? `${result.failing} test(s) failed` : "",
      result?.setupFailures?.length ? `${result.setupFailures.length} setup failure(s)` : ""
    ].filter(Boolean).join(", ");
    return {
      status: "failed",
      error: {
        name: "TestsFailed",
        message: parts || `Tests failed (${result?.outcome ?? "unknown"})`,
        exitCode
      }
    };
  }
  if (op === "plugin") {
    if (!result?.ok) {
      const code = typeof result?.code === "string" ? result.code : "error";
      return {
        status: "failed",
        error: {
          name: code,
          message: typeof result?.message === "string" ? result.message : `Plugin operation failed (${code})`,
          errorCode: code,
          exitCode
        }
      };
    }
    return {
      status: "failed",
      error: {
        name: "PluginFailures",
        message: `${result.failures} item(s) failed`,
        exitCode
      }
    };
  }
  return { status: "succeeded" };
}

/**
 * Serialize a thrown error into the same fields `src/server.mjs` returns.
 * @param {any} err
 * @returns {JobError}
 */
export function serializeJobError(err) {
  return {
    name: err?.name ?? "Error",
    message: err?.message ?? String(err),
    ...(err?.errorCode !== undefined ? { errorCode: err.errorCode } : {}),
    ...(err?.exitCode === 4
      ? {
          exitCode: 4,
          approvalRequired: err.approvalRequired,
          effect: err.effect,
          orgType: err.orgType,
          summary: err.summary,
          plan: err.plan
        }
      : {}),
    ...(err?.trace !== undefined ? { trace: err.trace } : {}),
    ...(err?.actions !== undefined ? { actions: err.actions } : {})
  };
}

/**
 * Normalize an emitted progress or notice event into a timestamped object.
 * @param {unknown} event
 * @param {number} atMs
 * @returns {Record<string, unknown>}
 */
function normalizeEvent(event, atMs) {
  const base = event && typeof event === "object" && !Array.isArray(event)
    ? /** @type {Record<string, unknown>} */ (event)
    : { event: "notice", message: String(event) };
  return { ...base, at: new Date(atMs).toISOString() };
}

/**
 * Build a strictly allowlisted error object for `jobs.json`.
 * Only fixed known error names and codes reach disk; untrusted values are replaced or omitted.
 * @param {InternalJob} job
 * @returns {{ name: string, errorCode?: string, exitCode?: number } | undefined}
 */
function snapshotError(job) {
  const err = job.error;
  if (!err) return undefined;
  const knownCodes = job.op === "plugin" ? SAFE_PLUGIN_ERROR_CODES : SAFE_BUILTIN_ERROR_CODES;
  const name = SAFE_ERROR_NAMES.has(err.name) || knownCodes.has(err.name)
    ? err.name
    : (job.op === "plugin" ? "PluginError" : "Error");
  const errorCode = typeof err.errorCode === "string" && knownCodes.has(err.errorCode)
    ? err.errorCode
    : undefined;
  const exitCode = typeof err.exitCode === "number" && Number.isInteger(err.exitCode) && err.exitCode >= 0 && err.exitCode <= 255
    ? err.exitCode
    : undefined;
  return {
    name,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(exitCode !== undefined ? { exitCode } : {})
  };
}

/**
 * Build a strictly allowlisted progress object for `jobs.json`.
 * Arbitrary plugin fields and free-form messages never touch disk.
 * @param {Record<string, unknown> | undefined} event
 * @param {string} op
 * @returns {Record<string, unknown> | undefined}
 */
function snapshotEvent(event, op) {
  if (!event || typeof event !== "object") return undefined;
  /** @type {Record<string, unknown>} */
  const safe = {};
  if (typeof event.event === "string" && SAFE_EVENTS.has(event.event)) safe.event = event.event;
  if (typeof event.phase === "string" && SAFE_PHASE.test(event.phase)) {
    if (op !== "plugin" || SAFE_PLUGIN_PHASES.has(event.phase.toLowerCase())) safe.phase = event.phase;
  }
  if (typeof event.done === "number" && Number.isFinite(event.done) && event.done >= 0) safe.done = event.done;
  if (typeof event.total === "number" && Number.isFinite(event.total) && event.total >= 0) safe.total = event.total;
  if (op === "deploy" && typeof event.deployId === "string" && SF_ID.test(event.deployId)) safe.deployId = event.deployId;
  if (op === "test" && typeof event.testRunId === "string" && SF_ID.test(event.testRunId)) safe.testRunId = event.testRunId;
  if (typeof event.at === "string" && ISO_TIME.test(event.at)) safe.at = event.at;
  return Object.keys(safe).length > 0 ? safe : undefined;
}

/**
 * Build a strictly allowlisted, token-free summary for `jobs.json`.
 * Omits results, event histories, event/error messages, approval plans, trace flags and raw warnings.
 * @param {InternalJob} job
 * @returns {Record<string, unknown>}
 */
function snapshotSummary(job) {
  const latestEvent = snapshotEvent(job.latestEvent, job.op);
  const error = snapshotError(job);
  return {
    ...(SAFE_JOB_ID.test(job.id) ? { id: job.id } : {}),
    op: SAFE_OP.test(job.op) ? job.op : "unknown",
    ...(typeof job.operation === "string" && SAFE_OPERATION.test(job.operation) ? { operation: job.operation } : {}),
    ...(typeof job.org === "string" && SAFE_ORG.test(job.org) ? { org: job.org } : {}),
    status: job.status,
    ...(job.cancelRequested && job.status === "running" ? { cancelRequested: true } : {}),
    ...(job.cancelFailed ? { cancelFailed: true } : {}),
    ...(job.remoteState === "uncertain" ? { remoteState: "uncertain" } : {}),
    createdAt: new Date(job.createdAtMs).toISOString(),
    updatedAt: new Date(job.updatedAtMs).toISOString(),
    ...(job.completedAtMs !== undefined ? { completedAt: new Date(job.completedAtMs).toISOString() } : {}),
    ...(job.expiresAtMs !== undefined ? { expiresAt: new Date(job.expiresAtMs).toISOString() } : {}),
    ...(latestEvent !== undefined ? { latestEvent } : {}),
    eventCount: job.eventCount,
    ...(error !== undefined ? { error } : {})
  };
}

/**
 * @param {InternalJob} job
 * @returns {JobSummary}
 */
function summarize(job) {
  return {
    id: job.id,
    op: job.op,
    ...(job.operation !== undefined ? { operation: job.operation } : {}),
    ...(job.org !== undefined ? { org: job.org } : {}),
    status: job.status,
    ...(job.cancelRequested && job.status === "running" ? { cancelRequested: true } : {}),
    ...(job.cancelFailed ? { cancelFailed: true } : {}),
    ...(job.remoteState !== undefined ? { remoteState: job.remoteState } : {}),
    createdAt: new Date(job.createdAtMs).toISOString(),
    updatedAt: new Date(job.updatedAtMs).toISOString(),
    ...(job.completedAtMs !== undefined ? { completedAt: new Date(job.completedAtMs).toISOString() } : {}),
    ...(job.expiresAtMs !== undefined ? { expiresAt: new Date(job.expiresAtMs).toISOString() } : {}),
    ...(job.latestEvent !== undefined ? { latestEvent: job.latestEvent } : {}),
    eventCount: job.eventCount,
    ...(job.error !== undefined ? { error: job.error } : {}),
    ...(job.cancelWarning !== undefined ? { cancelWarning: job.cancelWarning } : {})
  };
}

/**
 * @param {InternalJob} job
 * @returns {JobDetail}
 */
function detail(job) {
  return {
    ...summarize(job),
    events: [...job.events],
    ...(job.result !== undefined ? { result: job.result } : {})
  };
}

/**
 * @typedef {object} JobStoreOptions
 * @property {string} [runtimeDir] Directory for the `jobs.json` snapshot (token-free).
 * @property {boolean} [deferSnapshot] Wait for `activateSnapshot()` before touching `jobs.json` (used until daemon election succeeds).
 * @property {() => number} [now] Clock function returning epoch milliseconds.
 * @property {number} [ttlMs] Retention window after completion (default 24 h).
 * @property {number} [maxEvents] Maximum events retained per job (default 50).
 * @property {number} [pruneIntervalMs] Maximum wait between expiry sweeps (default 1 h).
 * @property {(message: string) => void} [log]
 */

/**
 * @param {JobStoreOptions} [options]
 */
export function createJobStore({ runtimeDir, deferSnapshot = false, now = () => Date.now(), ttlMs = DEFAULT_JOB_TTL_MS, maxEvents = DEFAULT_MAX_EVENTS, pruneIntervalMs = DEFAULT_PRUNE_INTERVAL_MS, log = () => {} } = {}) {
  /** @type {Map<string, InternalJob>} */
  const jobs = new Map();
  const snapshotPath = runtimeDir ? join(runtimeDir, "jobs.json") : undefined;
  const ownerId = randomBytes(12).toString("hex");
  let snapshotOwned = false;
  let snapshotReleased = false;
  /** @type {NodeJS.Timeout | undefined} */
  let pruneTimer;
  let closed = false;
  /** Pending `wait` calls, woken by shutdown because an aborted job may never settle. @type {Set<() => void>} */
  const shutdownWaiters = new Set();

  const writeSnapshot = () => {
    if (closed || !snapshotOwned || !snapshotPath || !runtimeDir) return;
    try {
      mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
      const payload = {
        version: 1,
        pid: process.pid,
        owner: ownerId,
        updatedAt: new Date(now()).toISOString(),
        jobs: [...jobs.values()].map(snapshotSummary)
      };
      const tmp = `${snapshotPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, snapshotPath);
    } catch (e) {
      log(`job snapshot write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /**
   * Unlink `jobs.json` only if it is a regular file owned by this job store instance.
   * @returns {boolean}
   */
  const removeOwnedSnapshot = () => {
    if (!snapshotPath) return false;
    /** @type {number | undefined} */
    let fd;
    try {
      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      /** @type {import("node:fs").BigIntStats | undefined} */
      let preStat;
      if (!noFollow) {
        preStat = lstatSync(snapshotPath, { bigint: true });
        if (preStat.isSymbolicLink() || !preStat.isFile()) return false;
      }
      fd = openSync(snapshotPath, fsConstants.O_RDONLY | noFollow);
      const st = fstatSync(fd, { bigint: true });
      if (!st.isFile()) return false;
      if (preStat && (st.dev !== preStat.dev || st.ino !== preStat.ino)) return false;
      const parsed = JSON.parse(readFileSync(fd, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.owner !== ownerId) return false;
      closeSync(fd);
      fd = undefined;
      const cur = lstatSync(snapshotPath, { bigint: true });
      if (cur.isSymbolicLink() || !cur.isFile() || cur.dev !== st.dev || cur.ino !== st.ino) return false;
      unlinkSync(snapshotPath);
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
    }
  };

  // Clear any snapshot left behind by a previous daemon once this store owns it.
  const activateSnapshot = () => {
    if (closed || snapshotReleased || snapshotOwned || !snapshotPath) return;
    snapshotOwned = true;
    try { unlinkSync(snapshotPath); } catch {}
    if (jobs.size > 0) writeSnapshot();
  };

  /**
   * Relinquish snapshot ownership so a draining daemon cannot overwrite or unlink
   * a successor's snapshot. Pass `{ unlink: false }` when removal must wait for a lock.
   * @param {{ unlink?: boolean }} [options]
   */
  const releaseSnapshot = ({ unlink = true } = {}) => {
    snapshotOwned = false;
    snapshotReleased = true;
    if (unlink) removeOwnedSnapshot();
  };

  if (!deferSnapshot) activateSnapshot();

  /** @returns {number} Number of pruned jobs */
  const prune = () => {
    const current = now();
    let removed = 0;
    for (const [id, job] of jobs) {
      if (job.status !== "running" && job.expiresAtMs !== undefined && job.expiresAtMs <= current) {
        jobs.delete(id);
        removed++;
      }
    }
    if (removed > 0) writeSnapshot();
    return removed;
  };

  const schedulePrune = () => {
    clearTimeout(pruneTimer);
    pruneTimer = undefined;
    if (closed) return;
    let earliest = Infinity;
    for (const job of jobs.values()) {
      if (job.status !== "running" && job.expiresAtMs !== undefined && job.expiresAtMs < earliest) {
        earliest = job.expiresAtMs;
      }
    }
    if (!Number.isFinite(earliest)) return;
    const cap = Number.isFinite(pruneIntervalMs) && pruneIntervalMs > 0
      ? Math.min(DEFAULT_PRUNE_INTERVAL_MS, pruneIntervalMs)
      : DEFAULT_PRUNE_INTERVAL_MS;
    const delay = Math.min(Math.max(0, earliest - now()), cap);
    pruneTimer = setTimeout(() => {
      pruneTimer = undefined;
      prune();
      schedulePrune();
    }, delay);
    pruneTimer.unref?.();
  };

  /**
   * Run a job's cancel hook at most once and track its settlement in `job.cancelPromise`.
   * @param {InternalJob} job
   * @returns {Promise<void>}
   */
  const runCancelHook = job => {
    if (job.cancelPromise) return job.cancelPromise;
    const hook = job.cancelHook;
    if (!hook) return Promise.resolve();
    job.cancelHook = undefined;
    job.cancelPromise = Promise.resolve()
      .then(hook)
      .catch(e => {
        job.cancelFailed = true;
        job.remoteState = "uncertain";
        job.cancelWarning = e instanceof Error ? e.message : String(e);
        writeSnapshot();
      });
    return job.cancelPromise;
  };

  /**
   * @param {{ op: string, operation?: string, org?: string, username?: string, run: (ctx: JobContext) => Promise<unknown> }} input
   * @returns {{ jobId: string, status: JobStatus, op: string, operation?: string, org?: string, createdAt: string }}
   */
  const start = ({ op, operation, org, username, run }) => {
    // A request can get here after shutdown, e.g. once a slow policy check returns.
    if (closed) {
      throw Object.assign(new Error("The sfd daemon is exiting, so the job was not started. Run the command again."), { name: "Aborted" });
    }
    if (prune() > 0) schedulePrune();
    const id = `job-${randomBytes(6).toString("hex")}`;
    const createdAtMs = now();
    const controller = new AbortController();
    /** @type {() => void} */
    let resolveDone = () => {};
    const done = new Promise(resolve => { resolveDone = () => resolve(undefined); });

    /** @type {InternalJob} */
    const job = {
      id,
      op,
      operation,
      org,
      username,
      status: "running",
      cancelRequested: false,
      explicitCancel: false,
      cancelFailed: false,
      createdAtMs,
      updatedAtMs: createdAtMs,
      events: [],
      eventCount: 0,
      result: undefined,
      controller,
      cancelHook: undefined,
      cancelPromise: undefined,
      done,
      listeners: new Set()
    };
    jobs.set(id, job);
    writeSnapshot();

    /** @type {JobContext} */
    const ctx = {
      jobId: id,
      signal: controller.signal,
      emit: event => {
        if (job.status !== "running") return;
        const atMs = now();
        const entry = normalizeEvent(event, atMs);
        job.latestEvent = entry;
        job.eventCount++;
        job.events.push(entry);
        if (job.events.length > maxEvents) job.events.splice(0, job.events.length - maxEvents);
        job.updatedAtMs = atMs;
        writeSnapshot();
        for (const listener of job.listeners) {
          try { listener(entry); } catch {}
        }
      },
      onCancel: hook => {
        job.cancelHook = hook;
        // If explicit cancel() ran before the op registered its cancel hook
        // (e.g. while connecting or submitting a deploy), invoke it right away.
        // Shutdown aborts must never invoke remote cancel hooks.
        if (job.explicitCancel && !closed) void runCancelHook(job);
      },
      isCancelRequested: () => job.explicitCancel && !closed
    };

    const complete = (/** @type {JobStatus} */ status, /** @type {{ result?: unknown, error?: JobError }} */ outcome) => {
      if (closed) { resolveDone(); return; }
      const completedAtMs = now();
      /** @type {JobStatus} */
      let finalStatus = status;
      /** @type {JobError | undefined} */
      let finalError = outcome.error;
      if (job.cancelFailed || outcome.error?.errorCode === "cancel-failed") {
        finalStatus = "failed";
        job.remoteState = "uncertain";
        if (!finalError || finalError.errorCode !== "cancel-failed") {
          const msg = job.cancelWarning
            ? `Cancellation failed; remote state is uncertain: ${job.cancelWarning}`
            : "Cancellation failed; remote state is uncertain.";
          finalError = { name: "CancelFailed", message: msg, errorCode: "cancel-failed", exitCode: 1 };
        }
      } else if (job.cancelRequested) {
        finalStatus = "canceled";
        finalError = undefined;
      }
      job.status = finalStatus;
      job.updatedAtMs = completedAtMs;
      job.completedAtMs = completedAtMs;
      job.expiresAtMs = completedAtMs + ttlMs;
      if (outcome.result !== undefined && finalStatus !== "canceled") job.result = outcome.result;
      if (finalError !== undefined) job.error = finalError;
      writeSnapshot();
      schedulePrune();
      resolveDone();
    };

    const finish = (/** @type {JobStatus} */ status, /** @type {{ result?: unknown, error?: JobError }} */ outcome) => {
      if (job.cancelPromise) {
        void job.cancelPromise.then(() => complete(status, outcome));
        return;
      }
      complete(status, outcome);
    };

    void Promise.resolve()
      .then(() => run(ctx))
      .then(
        result => {
          if (job.cancelRequested) return finish("canceled", { result });
          const { status, error } = classifyOutcome(op, result);
          return finish(status, { result, ...(error ? { error } : {}) });
        },
        err => finish("failed", { error: serializeJobError(err) })
      );

    return {
      jobId: id,
      status: job.status,
      op: job.op,
      ...(job.operation !== undefined ? { operation: job.operation } : {}),
      ...(job.org !== undefined ? { org: job.org } : {}),
      createdAt: new Date(createdAtMs).toISOString()
    };
  };

  /** @param {string} id @returns {JobSummary | undefined} */
  const get = id => {
    if (prune() > 0) schedulePrune();
    const job = jobs.get(id);
    return job ? summarize(job) : undefined;
  };

  /** @returns {JobSummary[]} */
  const list = () => {
    if (prune() > 0) schedulePrune();
    return [...jobs.values()]
      .sort((a, b) => b.createdAtMs - a.createdAtMs || b.id.localeCompare(a.id))
      .map(summarize);
  };

  /**
   * @param {string} id
   * @param {{ timeoutMs?: number, signal?: AbortSignal, emit?: (event: unknown) => void }} [options]
   * @returns {Promise<JobDetail | undefined>}
   */
  const wait = async (id, { timeoutMs, signal, emit } = {}) => {
    if (prune() > 0) schedulePrune();
    const job = jobs.get(id);
    if (!job) return undefined;
    if (job.status !== "running") return detail(job);
    if (signal?.aborted) throw Object.assign(new Error("Client disconnected; stopped waiting"), { name: "Aborted" });

    /** @type {(event: Record<string, unknown>) => void} */
    const onEvent = event => emit?.(event);
    if (emit) job.listeners.add(onEvent);

    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    /** @type {() => void} */
    let onAbort = () => {};
    /** @type {() => void} */
    let onShutdown = () => {};
    try {
      const outcome = await new Promise((resolve, reject) => {
        job.done.then(() => resolve("done"));
        onShutdown = () => resolve("shutdown");
        shutdownWaiters.add(onShutdown);
        if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
        }
        if (signal) {
          onAbort = () => reject(Object.assign(new Error("Client disconnected; stopped waiting"), { name: "Aborted" }));
          signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      // Shutdown drops the job without a terminal status, so there is no result to report.
      if (closed && job.status === "running") {
        throw Object.assign(new Error(`The sfd daemon exited before job ${id} finished. Work already submitted to the org may still be running.`), { name: "Aborted" });
      }
      if (outcome === "timeout") {
        return { ...detail(job), timedOut: true };
      }
      return detail(job);
    } finally {
      clearTimeout(timer);
      shutdownWaiters.delete(onShutdown);
      if (emit) job.listeners.delete(onEvent);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  };

  /**
   * @param {string} id
   * @returns {Promise<{ job: JobSummary, canceled: boolean, alreadyDone: boolean, cancelFailed?: boolean } | undefined>}
   */
  const cancel = async id => {
    if (prune() > 0) schedulePrune();
    const job = jobs.get(id);
    if (!job) return undefined;
    if (job.status !== "running") {
      return { job: summarize(job), canceled: false, alreadyDone: true };
    }
    if (!job.cancelRequested) {
      job.cancelRequested = true;
      job.explicitCancel = true;
      job.updatedAtMs = now();
      writeSnapshot();
    } else if (!job.explicitCancel && !closed) {
      job.explicitCancel = true;
    }
    // Wait for any registered cancel hook before aborting the poll so the
    // job and project queue remain active until remote cancellation settles.
    if (job.cancelHook || job.cancelPromise) {
      await runCancelHook(job);
    }
    if (!job.controller.signal.aborted) {
      job.controller.abort();
    }
    if (job.cancelFailed) {
      return { job: summarize(job), canceled: false, alreadyDone: false, cancelFailed: true };
    }
    return { job: summarize(job), canceled: true, alreadyDone: false };
  };

  /**
   * The org that canceling this job would reach, or undefined when the cancel stays local.
   * A deploy counts before it has registered its hook, because it may already be submitted.
   * @param {string} id
   * @returns {{ org?: string, username?: string } | undefined}
   */
  const cancelTarget = id => {
    const job = jobs.get(id);
    if (!job || job.status !== "running") return undefined;
    if (job.op !== "deploy" && !job.cancelHook && !job.cancelPromise) return undefined;
    return { org: job.org, username: job.username };
  };

  /** @returns {number} */
  const activeCount = () => {
    let count = 0;
    for (const job of jobs.values()) if (job.status === "running") count++;
    return count;
  };

  const shutdown = () => {
    closed = true;
    clearTimeout(pruneTimer);
    pruneTimer = undefined;
    for (const job of jobs.values()) {
      if (job.status === "running") {
        job.cancelRequested = true;
        job.controller.abort();
      }
    }
    jobs.clear();
    for (const wake of shutdownWaiters) wake();
    if (snapshotOwned) {
      snapshotOwned = false;
      snapshotReleased = true;
      removeOwnedSnapshot();
    }
  };

  return { start, get, list, wait, cancel, cancelTarget, prune, activeCount, activateSnapshot, releaseSnapshot, shutdown, snapshotPath };
}

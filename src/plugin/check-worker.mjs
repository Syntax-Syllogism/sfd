// @ts-check
import { pathToFileURL } from "node:url";
import { validateOperationModule, validateCliTable } from "../../packages/sfd-plugin/validate.mjs";
import { assertConformance, runOperation, stubContext, stubOrg } from "../../packages/sfd-plugin/testkit.mjs";

const CONN_SENTINEL = Object.assign(new Error("stub connection called"), { __sfdStubConn: true });
const TRAP_EXIT = Object.assign(new Error("process.exit trapped"), { __sfdTrapExit: true });
const TIMEOUT_SENTINEL = Object.assign(new Error("stub run timed out"), { __sfdTimeout: true });

/** @param {any} message */
const send = message => { if (process.connected) process.send?.(message); };

/** @returns {any} */
function createThrowingConn() {
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === "then") return undefined;
      throw CONN_SENTINEL;
    },
    apply() { throw CONN_SENTINEL; }
  });
}

/** @param {unknown} error */
function formatError(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/**
 * @param {any} op
 * @param {string} root
 * @param {number} timeoutMs
 * @returns {Promise<{ violations: { kind: string, operation: string, message: string }[], timedOut: boolean }>}
 */
async function runWithTrap(op, root, timeoutMs) {
  const opId = op.descriptor.id;
  /** @type {{ kind: string, operation: string, message: string }[]} */
  const violations = [];
  let timedOut = false;
  const origCwd = process.cwd;
  const origExit = process.exit;
  const origLog = console.log;
  const origExitCode = process.exitCode;
  const controller = new AbortController();
  const ctx = stubContext({
    cwd: root,
    signal: controller.signal,
    org: op.descriptor.requiresOrg === "none" ? undefined : stubOrg(),
    projectRoot: op.descriptor.requiresProject ? root : undefined
  });
  const conn = createThrowingConn();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;

  process.cwd = () => {
    violations.push({ kind: "process.cwd", operation: opId, message: `${opId}: called process.cwd()` });
    return origCwd.call(process);
  };
  process.exit = /** @type {typeof process.exit} */ ((code) => {
    violations.push({ kind: "process.exit", operation: opId, message: `${opId}: called process.exit(${code ?? ""})` });
    throw TRAP_EXIT;
  });
  console.log = () => {
    violations.push({ kind: "console.log", operation: opId, message: `${opId}: called console.log()` });
  };
  // Node defines process.exitCode as non-configurable, so clear it before the run and detect any assignment in finally.
  process.exitCode = undefined;

  const execute = async () => {
    try {
      await runOperation(op, { conn, options: {}, ctx });
    } catch (error) {
      const err = /** @type {any} */ (error);
      if (err?.__sfdTrapExit || err?.__sfdStubConn) return;
      if (err?.code === "invalid-options") {
        // Still exercise the operation body when required options aren't supplied.
        try {
          if (op.kind === "read") await op.run(conn, {}, ctx);
          else await op.plan(conn, {}, ctx);
        } catch (inner) {
          const innerErr = /** @type {any} */ (inner);
          if (innerErr?.__sfdTrapExit || innerErr?.__sfdStubConn) return;
          if (!timedOut) {
            violations.push({
              kind: "unexpected-error",
              operation: opId,
              message: `${opId}: threw unexpected error during stub run: ${formatError(inner)}`
            });
          }
        }
        return;
      }
      if (!timedOut) {
        violations.push({
          kind: "unexpected-error",
          operation: opId,
          message: `${opId}: threw unexpected error during stub run: ${formatError(error)}`
        });
      }
    }
  };

  const execPromise = execute();
  // Prevent late rejections after timeout from triggering unhandledRejection in the worker.
  execPromise.catch(() => {});

  try {
    await Promise.race([
      execPromise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(TIMEOUT_SENTINEL);
        }, timeoutMs);
        timer.unref?.();
      })
    ]);
  } catch (error) {
    if (/** @type {any} */ (error)?.__sfdTimeout) {
      timedOut = true;
      violations.push({
        kind: "timeout",
        operation: opId,
        message: `${opId}: stub run timed out after ${timeoutMs}ms (inconclusive)`
      });
    } else {
      violations.push({
        kind: "unexpected-error",
        operation: opId,
        message: `${opId}: stub run failed unexpectedly: ${formatError(error)}`
      });
    }
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
    process.cwd = origCwd;
    process.exit = origExit;
    console.log = origLog;
    if (process.exitCode !== undefined) {
      violations.push({ kind: "process.exitCode", operation: opId, message: `${opId}: set process.exitCode = ${String(process.exitCode)}` });
    }
    process.exitCode = origExitCode;
  }

  return { violations, timedOut };
}

process.on("message", async message => {
  const msg = /** @type {any} */ (message);
  if (msg?.t === "describe") {
    const origExit = process.exit;
    /** @type {{ loadError?: string, operations: { id: string, cliId?: string, kind: string, effects?: string[] }[] }} */
    const desc = { operations: [] };
    try {
      const loaded = await import(pathToFileURL(msg.operationsFile).href);
      const mod = loaded.default ?? loaded;
      if (Array.isArray(mod?.operations)) {
        for (const op of mod.operations) {
          const d = op?.descriptor;
          if (d && typeof d.id === "string") {
            desc.operations.push({
              id: d.id,
              ...(typeof d.cliId === "string" ? { cliId: d.cliId } : {}),
              kind: op.kind,
              ...(Array.isArray(d.effects) ? { effects: d.effects } : {})
            });
          }
        }
      }
    } catch (error) {
      desc.loadError = error instanceof Error ? error.message : String(error);
    }
    send({ t: "describe", ...desc });
    origExit.call(process, 0);
    return;
  }
  if (msg?.t !== "check") return;
  const origExit = process.exit;
  const startIndex = typeof msg.startIndex === "number" && msg.startIndex > 0 ? msg.startIndex : 0;
  /** @type {{
   *   loadError?: string,
   *   apiVersion?: unknown,
   *   moduleProblems: string[],
   *   conformanceError?: string,
   *   cliProblems?: string[],
   *   operations: { id: string, cliId?: string, kind: string }[],
   *   trapViolations: { kind: string, operation: string, message: string }[],
   *   resumeIndex?: number
   * }} */
  const report = {
    moduleProblems: [],
    operations: [],
    trapViolations: []
  };
  try {
    const loaded = await import(pathToFileURL(msg.operationsFile).href);
    const mod = loaded.default ?? loaded;
    if (startIndex === 0) {
      report.apiVersion = mod?.apiVersion;
      report.moduleProblems = validateOperationModule(mod);
      try {
        assertConformance(mod);
      } catch (error) {
        report.conformanceError = /** @type {Error} */ (error).message;
      }
      if (msg.cliTable !== undefined) {
        const ops = Array.isArray(mod?.operations) ? mod.operations : undefined;
        report.cliProblems = validateCliTable(msg.cliTable, ops);
      }
    }
    const validModule = startIndex > 0 || !report.moduleProblems.some(p => !p.startsWith("warning: "));
    if (Array.isArray(mod?.operations)) {
      if (startIndex === 0) {
        for (const op of mod.operations) {
          const d = op?.descriptor;
          if (d && typeof d.id === "string") {
            report.operations.push({ id: d.id, ...(typeof d.cliId === "string" ? { cliId: d.cliId } : {}), kind: op.kind });
          }
        }
      }
      if (validModule) {
        for (let i = startIndex; i < mod.operations.length; i++) {
          const op = mod.operations[i];
          const d = op?.descriptor;
          if (op && typeof d?.id === "string" && (op.kind === "read" ? typeof op.run === "function" : typeof op.plan === "function")) {
            const { violations, timedOut } = await runWithTrap(op, msg.root, msg.timeoutMs ?? 500);
            report.trapViolations.push(...violations);
            if (timedOut) {
              // Exit this worker after a timeout so a hung operation cannot overlap the next operation's trap.
              if (i + 1 < mod.operations.length) report.resumeIndex = i + 1;
              break;
            }
          }
        }
      }
    }
  } catch (error) {
    report.loadError = error instanceof Error ? error.message : String(error);
  }
  send({ t: "result", report });
  origExit.call(process, 0);
});

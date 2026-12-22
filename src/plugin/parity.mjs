// @ts-check
import { execFile, fork } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, parseArgs } from "node:util";
import { UsageError } from "../usage-error.mjs";
import { findSfRootFromBin, whichSf } from "../sf-root.mjs";
import { buildCommandOptions, containedPath, parseCommand } from "./cli-table.mjs";
import { pluginResultExitCode } from "./envelope.mjs";
import { loadTable } from "./table-cache.mjs";

const execFileAsync = promisify(execFile);
const WORKER_PATH = fileURLToPath(new URL("./check-worker.mjs", import.meta.url));

export const DEFAULT_PARITY_IGNORE = Object.freeze([
  "timestamp",
  "createdDate",
  "lastModifiedDate",
  "durationMs",
  "elapsedMs",
  "generatedAt",
  "stack"
]);

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SF_ID_RE = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;

/**
 * @typedef {{
 *   path: string,
 *   kind: "missing" | "extra" | "type" | "value",
 *   sf?: unknown,
 *   sfd?: unknown
 * }} ParityDiff
 *
 * @typedef {{
 *   ok: boolean,
 *   cliId: string,
 *   operation?: string,
 *   ignored: string[],
 *   diffs: ParityDiff[],
 *   sfStatus?: number,
 *   sfdStatus?: number,
 *   error?: string
 * }} ParityReport
 */

/**
 * Check whether a property key or path matches any entry in the ignore list.
 * Supports plain key names (at any depth) and dotted paths (with optional `[]` wildcard for arrays).
 * @param {string} key
 * @param {string[]} segments
 * @param {ReadonlySet<string>} keyIgnores
 * @param {string[][]} pathIgnores
 */
function isIgnored(key, segments, keyIgnores, pathIgnores) {
  if (keyIgnores.has(key)) return true;
  const candidatePaths = segments[0] === "result" ? [segments, segments.slice(1)] : [segments];
  for (const segs of candidatePaths) {
    for (const pattern of pathIgnores) {
      if (pattern.length !== segs.length) continue;
      let matched = true;
      for (let i = 0; i < pattern.length; i++) {
        const part = pattern[i];
        const seg = segs[i];
        if (part === seg) continue;
        if (part === "[]" && /^\d+$/.test(seg)) continue;
        matched = false;
        break;
      }
      if (matched) return true;
    }
  }
  return false;
}

/**
 * Normalize timestamps, Salesforce IDs (on id/Id fields), and remove ignored fields/paths.
 * @param {unknown} value
 * @param {readonly string[]} [ignoreList]
 * @returns {unknown}
 */
export function normalizeForParity(value, ignoreList = []) {
  const keyIgnores = new Set();
  /** @type {string[][]} */
  const pathIgnores = [];
  for (const entry of [...DEFAULT_PARITY_IGNORE, ...ignoreList]) {
    if (typeof entry !== "string" || !entry) continue;
    if (entry.includes(".")) {
      const normalized = entry.replace(/^\$\.?/, "").split(".").flatMap(part => {
        if (part.endsWith("[]") && part.length > 2) return [part.slice(0, -2), "[]"];
        return [part];
      });
      pathIgnores.push(normalized);
    } else {
      keyIgnores.add(entry);
    }
  }

  /** @param {unknown} current @param {string} key @param {string[]} segments @returns {unknown} */
  const walk = (current, key, segments) => {
    if (typeof current === "string") {
      if (ISO_TIMESTAMP_RE.test(current)) return "<timestamp>";
      if ((key === "id" || key === "Id" || key.endsWith("Id")) && SF_ID_RE.test(current)) return "<id>";
      return current;
    }
    if (Array.isArray(current)) {
      return current.map((item, idx) => walk(item, String(idx), [...segments, String(idx)]));
    }
    if (current !== null && typeof current === "object") {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const k of Object.keys(current).sort()) {
        const nextSegs = [...segments, k];
        if (isIgnored(k, nextSegs, keyIgnores, pathIgnores)) continue;
        Object.defineProperty(out, k, {
          value: walk(/** @type {Record<string, unknown>} */ (current)[k], k, nextSegs),
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
      return out;
    }
    return current;
  };

  return walk(value, "", []);
}

/**
 * Recursively diff two normalized JSON values.
 * @param {unknown} sfValue
 * @param {unknown} sfdValue
 * @param {string} [path]
 * @returns {ParityDiff[]}
 */
export function diffJson(sfValue, sfdValue, path = "$") {
  if (Object.is(sfValue, sfdValue)) return [];
  const sfIsArr = Array.isArray(sfValue);
  const sfdIsArr = Array.isArray(sfdValue);
  if (sfIsArr || sfdIsArr) {
    if (!(sfIsArr && sfdIsArr)) return [{ path, kind: "type", sf: sfValue, sfd: sfdValue }];
    /** @type {ParityDiff[]} */
    const diffs = [];
    const max = Math.max(sfValue.length, sfdValue.length);
    for (let i = 0; i < max; i++) {
      if (i >= sfValue.length) diffs.push({ path: `${path}[${i}]`, kind: "extra", sfd: sfdValue[i] });
      else if (i >= sfdValue.length) diffs.push({ path: `${path}[${i}]`, kind: "missing", sf: sfValue[i] });
      else diffs.push(...diffJson(sfValue[i], sfdValue[i], `${path}[${i}]`));
    }
    return diffs;
  }
  const sfIsObj = sfValue !== null && typeof sfValue === "object";
  const sfdIsObj = sfdValue !== null && typeof sfdValue === "object";
  if (sfIsObj || sfdIsObj) {
    if (!(sfIsObj && sfdIsObj)) return [{ path, kind: "type", sf: sfValue, sfd: sfdValue }];
    const sfObj = /** @type {Record<string, unknown>} */ (sfValue);
    const sfdObj = /** @type {Record<string, unknown>} */ (sfdValue);
    const keys = [...new Set([...Object.keys(sfObj), ...Object.keys(sfdObj)])].sort();
    /** @type {ParityDiff[]} */
    const diffs = [];
    for (const key of keys) {
      const childPath = `${path}.${key}`;
      if (!Object.hasOwn(sfdObj, key)) diffs.push({ path: childPath, kind: "missing", sf: sfObj[key] });
      else if (!Object.hasOwn(sfObj, key)) diffs.push({ path: childPath, kind: "extra", sfd: sfdObj[key] });
      else diffs.push(...diffJson(sfObj[key], sfdObj[key], childPath));
    }
    return diffs;
  }
  return [{ path, kind: "value", sf: sfValue, sfd: sfdValue }];
}

/**
 * Convert an sfd plugin envelope into sf-compatible `{ status, result }` shape for comparison.
 * @param {any} raw
 * @returns {{ status: number, body: any }}
 */
function toComparableEnvelope(raw) {
  if (raw && typeof raw === "object") {
    if ("ok" in raw && typeof raw.ok === "boolean") {
      const status = pluginResultExitCode(raw);
      if (raw.ok) {
        return {
          status,
          body: { status, result: raw.data, ...(raw.failures > 0 ? { failures: raw.failures } : {}) }
        };
      }
      return { status, body: { status, name: raw.code, message: raw.message } };
    }
    if ("status" in raw && typeof raw.status === "number") {
      const body = raw.status === 0
        ? { status: 0, result: raw.result }
        : { status: raw.status, name: raw.name, message: raw.message };
      return { status: raw.status, body };
    }
  }
  return { status: 0, body: { status: 0, result: raw } };
}

/** @param {unknown} value @returns {value is string[]} */
const isValidCommandWords = value => Array.isArray(value) && value.length > 0 && value.every(word => typeof word === "string" && /^[a-z][a-z0-9-]*$/.test(word));

/**
 * Normalize a CLI table entry into the same representation produced by `pluginCommands()`.
 * Static `cli.json` callers strip `effects` so untrusted JSON cannot spoof operation safety.
 * @param {any} command
 * @param {{ plugin?: string, root?: string, operationsFile?: string, stripEffects?: boolean, fromRoot?: boolean }} [meta]
 * @returns {any}
 */
function normalizeCommand(command, { plugin, root, operationsFile, stripEffects = false, fromRoot = false } = {}) {
  const base = stripEffects ? (({ effects: _ignored, ...rest }) => rest)(command) : { ...command };
  return {
    ...base,
    name: Array.isArray(command.name) ? command.name.join(" ") : command.name,
    args: "[flags]",
    ...(Array.isArray(command.sf) ? { sf: [...command.sf] } : {}),
    ...(plugin !== undefined ? { plugin } : {}),
    ...(root !== undefined ? { root } : {}),
    ...(operationsFile !== undefined ? { operationsFile } : {}),
    ...(fromRoot ? { fromRoot: true } : {})
  };
}

/**
 * Look up a plugin command whose verified `sf` mapping matches `cliId`.
 * Returns the normalized representation expected by `parseCommand()`.
 * @param {string} cliId
 * @param {{ root?: string, table?: { plugins: any[] } }} [options]
 * @returns {any | undefined}
 */
export function findParityCommand(cliId, { root, table } = {}) {
  const normalized = cliId.trim().replace(/\s+/g, ":");
  const matches = (/** @type {any} */ cmd) => isValidCommandWords(cmd?.sf) && cmd.sf.join(":") === normalized;
  if (root) {
    const absRoot = resolve(root);
    const pkgPath = join(absRoot, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (typeof pkg.sfd?.cli === "string") {
        const cliTable = JSON.parse(readFileSync(containedPath(absRoot, pkg.sfd.cli), "utf8"));
        const found = cliTable.commands?.find(matches);
        if (!found) return undefined;
        /** @type {string | undefined} */
        let operationsFile;
        if (typeof pkg.sfd?.operations === "string") {
          try { operationsFile = containedPath(absRoot, pkg.sfd.operations); } catch { /* Fail closed in parity preflight. */ }
        }
        return normalizeCommand(found, { plugin: pkg.name, root: absRoot, operationsFile, stripEffects: true, fromRoot: true });
      }
    }
    return undefined;
  }
  const merged = table ?? loadTable();
  for (const plugin of merged.plugins ?? []) {
    const found = plugin.commands?.find(matches);
    if (found) {
      return normalizeCommand(found, {
        plugin: plugin.name,
        root: plugin.root,
        operationsFile: plugin.operationsFile
      });
    }
  }
  return undefined;
}

/**
 * Inspect an operations module inside an isolated worker to read its descriptor metadata without running traps or operations.
 * @param {string} operationsFile
 * @param {string} operationId
 * @returns {Promise<{ id: string, cliId?: string, kind: string, effects?: string[] } | undefined>}
 */
function describeOperationsFile(operationsFile, operationId) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = fork(WORKER_PATH, [], { stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
    let settled = false;
    let stderr = "";
    child.stderr?.on("data", chunk => { stderr += String(chunk); });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(new Error("operation describe worker timed out"));
    }, 5000);
    timer.unref?.();

    const finish = (/** @type {() => void} */ fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    child.on("message", message => {
      const msg = /** @type {any} */ (message);
      if (msg?.t === "describe") {
        finish(() => {
          if (msg.loadError) rejectPromise(new Error(`failed to load operations module: ${msg.loadError}`));
          else resolvePromise(Array.isArray(msg.operations) ? msg.operations.find((/** @type {any} */ op) => op.id === operationId) : undefined);
        });
      }
    });
    child.on("error", error => finish(() => rejectPromise(error)));
    child.on("exit", code => {
      finish(() => rejectPromise(new Error(`operation describe worker exited unexpectedly (code ${code})${stderr ? `: ${stderr.trim()}` : ""}`)));
    });
    child.send({ t: "describe", operationsFile });
  });
}

/**
 * Resolve a single target org across outer `-o` and inner `flags`, using the same `parseArgs`
 * option definitions as `parseCommand()` so clustered short options and repeated flags are checked consistently.
 * @param {string | undefined} targetOrg
 * @param {string[]} flags
 * @param {any} [command]
 * @returns {{ effectiveOrg: string | undefined, hasInnerOrgFlag: boolean }}
 */
export function resolveEffectiveOrg(targetOrg, flags, command) {
  const options = buildCommandOptions(command);
  const { tokens } = parseArgs({ args: flags, options, tokens: true, strict: false, allowPositionals: true });

  /** @type {string | undefined} */
  let innerOrg;
  let hasInnerOrgFlag = false;
  /** @param {string} next */
  const recordOrg = next => {
    hasInnerOrgFlag = true;
    if (innerOrg !== undefined && innerOrg !== next) {
      throw new UsageError(`Conflicting target org flags: "${innerOrg}" vs "${next}".`);
    }
    innerOrg = next;
  };

  for (const token of tokens) {
    if (token.kind === "option-terminator") break;
    if (token.kind === "option" && token.name === "target-org") {
      const { rawName, value } = /** @type {{ rawName: string, value?: string | boolean }} */ (token);
      if (typeof value !== "string") throw new UsageError(`Missing value for ${rawName}.`);
      recordOrg(value);
    }
  }

  if (targetOrg !== undefined && innerOrg !== undefined && targetOrg !== innerOrg) {
    throw new UsageError(`Conflicting target org flags: "${targetOrg}" vs "${innerOrg}".`);
  }
  return { effectiveOrg: targetOrg ?? innerOrg, hasInnerOrgFlag };
}

/**
 * Resolve the executable and argument vector for launching `sf` without a shell.
 * On Windows, npm installs an `sf.cmd` shim next to `node_modules/@salesforce/cli`;
 * launching the underlying Node entrypoint directly preserves argument boundaries.
 * @param {string[]} args
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   platform?: NodeJS.Platform,
 *   execPath?: string,
 *   findBin?: () => string
 * }} [options]
 * @returns {{ file: string, args: string[] }}
 */
export function resolveSfLaunch(args, {
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  findBin
} = {}) {
  if (platform !== "win32") return { file: "sf", args };
  const bin = (findBin ?? (() => whichSf(platform, env)))();
  if (!bin) throw new Error("Could not locate sf on PATH.");
  if (/\.exe$/i.test(bin)) return { file: bin, args };
  if (/\.(cmd|bat)$/i.test(bin)) {
    const cliRoot = findSfRootFromBin(bin) ?? (env.SFD_SF_ROOT ? resolve(env.SFD_SF_ROOT) : undefined);
    if (cliRoot) {
      try {
        const pkg = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8"));
        const binField = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.sf ?? pkg.bin?.sfdx;
        if (typeof binField === "string" && binField) {
          const entry = containedPath(cliRoot, binField);
          return { file: execPath, args: [entry, ...args] };
        }
      } catch { /* Report actionable error below. */ }
    }
    throw new Error(`Could not resolve the Node entrypoint for ${bin}; set SFD_SF_ROOT to the @salesforce/cli directory.`);
  }
  return { file: bin, args };
}

/**
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<{ status: number, stdout: string, stderr: string }>}
 */
async function defaultRunSf(args, cwd) {
  try {
    const launch = resolveSfLaunch(args);
    const { stdout, stderr } = await execFileAsync(launch.file, launch.args, { cwd, maxBuffer: 20 * 1024 * 1024, windowsHide: true });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const err = /** @type {any} */ (error);
    return {
      status: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? "")
    };
  }
}

/**
 * Compare `sf <cliId> --json` against `sfd`'s plugin execution for the same inputs.
 * @param {string} cliId
 * @param {{
 *   targetOrg?: string,
 *   flags?: string[],
 *   root?: string,
 *   cwd?: string,
 *   ignore?: string[],
 *   table?: { plugins: any[] },
 *   resolveOperation?: (command: any) => Promise<{ id?: string, cliId?: string, kind?: string, effects?: string[] } | undefined>,
 *   runSf?: (args: string[], cwd: string) => Promise<{ status: number, stdout: string, stderr: string }>,
 *   runSfd: (command: any, flags: string[], targetOrg: string | undefined, cwd: string) => Promise<{ status: number, data: unknown }>
 * }} options
 * @returns {Promise<ParityReport>}
 */
export async function runParity(cliId, {
  targetOrg,
  flags = [],
  root,
  cwd = process.cwd(),
  ignore,
  table,
  resolveOperation,
  runSf = defaultRunSf,
  runSfd
}) {
  const command = findParityCommand(cliId, { root, table });
  if (!command && (root !== undefined || table !== undefined || !ignore)) {
    throw new UsageError(`No plugin command found for "${cliId}". Pass --root <plugin-root> or install the plugin.`);
  }
  const normalizedCliId = cliId.trim().replace(/\s+/g, ":");
  const extraIgnore = [...(command?.parityIgnore ?? []), ...(ignore ?? [])];
  const effectiveIgnore = [...new Set([...DEFAULT_PARITY_IGNORE, ...extraIgnore])];

  // Preflight command mapping, flags, target org, and read-only safety before launching either side.
  /** @type {string[]} */
  let sfWords = cliId.split(":");
  if (command) {
    if (!isValidCommandWords(command.sf)) {
      throw new UsageError(`Command "${command.operation}" does not declare a valid sf mapping.`);
    }
    sfWords = [...command.sf];
    const canonicalSfId = sfWords.join(":");
    if (canonicalSfId !== normalizedCliId) {
      throw new UsageError(`Command "${command.operation}" maps to sf "${canonicalSfId}", not "${cliId}".`);
    }
    const cmdWords = command.name.split(" ");
    const parsed = parseCommand([...cmdWords, ...flags], command, cwd);
    if (parsed.values.help) throw new UsageError("sfd plugin parity does not support --help in command flags.");
    if (parsed.values.plan) throw new UsageError("sfd plugin parity does not support --plan.");
    if (parsed.values.confirm !== undefined) throw new UsageError("sfd plugin parity does not support --confirm.");
    if (parsed.hostAsync) throw new UsageError("sfd plugin parity does not support --async.");
  }

  const { effectiveOrg, hasInnerOrgFlag } = resolveEffectiveOrg(targetOrg, flags, command);

  if (command) {
    const canonicalSfId = sfWords.join(":");
    /** @type {string[] | undefined} */
    let effects;
    /** @type {string | undefined} */
    let kind;
    if (resolveOperation || command.operationsFile) {
      let meta;
      if (resolveOperation) {
        meta = await resolveOperation(command);
      } else {
        try {
          meta = await describeOperationsFile(command.operationsFile, command.operation);
        } catch (error) {
          throw new UsageError(`Cannot verify effects for "${command.operation}": ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!meta) {
        throw new UsageError(`Cannot verify descriptor for "${command.operation}"; parity refuses to run unverified operations.`);
      }
      if (meta.id !== undefined && meta.id !== command.operation) {
        throw new UsageError(`Operation descriptor mismatch: expected "${command.operation}", got "${meta.id}".`);
      }
      if (meta.cliId !== canonicalSfId) {
        throw new UsageError(`Descriptor cliId (${JSON.stringify(meta.cliId)}) does not match sf mapping "${canonicalSfId}" for "${command.operation}".`);
      }
      if (Array.isArray(meta.effects) && meta.effects.length) effects = meta.effects;
      if (typeof meta.kind === "string") kind = meta.kind;
    } else if (!command.fromRoot) {
      if (command.cliId !== undefined && command.cliId !== canonicalSfId) {
        throw new UsageError(`Command cliId (${JSON.stringify(command.cliId)}) does not match sf mapping "${canonicalSfId}" for "${command.operation}".`);
      }
      if (Array.isArray(command.effects) && command.effects.length) effects = command.effects;
      if (typeof command.kind === "string") kind = command.kind;
    }
    if (!effects || effects.length === 0) {
      throw new UsageError(`Cannot verify effects for "${command.operation}"; parity refuses to run operations without verified read-only effects.`);
    }
    if (kind === "write" || effects.some(effect => effect !== "read" && effect !== "local-write")) {
      throw new UsageError(`sfd plugin parity only supports read operations; "${command.operation}" declares non-read effects (${effects.join(", ")}).`);
    }
  }

  const sfArgs = [
    ...sfWords,
    ...(effectiveOrg && !hasInnerOrgFlag ? ["-o", effectiveOrg] : []),
    ...flags,
    ...(flags.includes("--json") ? [] : ["--json"])
  ];

  // Run sfd first and require an authorized ok:true result before running sf outside sfd's safety gate.
  let sfdExec;
  try {
    sfdExec = await runSfd(command, flags, effectiveOrg, cwd);
  } catch (error) {
    return {
      ok: false,
      cliId,
      ...(command?.operation ? { operation: command.operation } : {}),
      ignored: effectiveIgnore,
      diffs: [],
      error: `sfd failed: ${error instanceof Error ? error.message : String(error)}`
    };
  }
  const sfdDataObj = sfdExec.data && typeof sfdExec.data === "object" ? /** @type {any} */ (sfdExec.data) : undefined;
  if (sfdDataObj?.code === "plugin-mismatch") {
    return {
      ok: false,
      cliId,
      ...(command?.operation ? { operation: command.operation } : {}),
      ignored: effectiveIgnore,
      diffs: [],
      sfdStatus: sfdExec.status,
      error: `sfd rejected dispatch identity (${sfdDataObj.message}); sf was not run`
    };
  }
  if (sfdExec.status === 4 || sfdDataObj?.status === 4) {
    return {
      ok: false,
      cliId,
      ...(command?.operation ? { operation: command.operation } : {}),
      ignored: effectiveIgnore,
      diffs: [],
      sfdStatus: sfdExec.status,
      error: `sfd denied execution (exit 4); sf was not run`
    };
  }
  const isAuthorizedPartialFailure = sfdExec.status === 1
    && sfdDataObj?.ok === true
    && typeof sfdDataObj.failures === "number"
    && sfdDataObj.failures > 0;
  if (sfdDataObj?.ok !== true || (sfdExec.status !== 0 && !isAuthorizedPartialFailure)) {
    const detail = sfdDataObj?.code
      ? `${sfdDataObj.code}${sfdDataObj.message ? `: ${sfdDataObj.message}` : ""}`
      : sfdDataObj?.name
        ? `${sfdDataObj.name}${sfdDataObj.message ? `: ${sfdDataObj.message}` : ""}`
        : `exit ${sfdExec.status}`;
    return {
      ok: false,
      cliId,
      ...(command?.operation ? { operation: command.operation } : {}),
      ignored: effectiveIgnore,
      diffs: [],
      sfdStatus: sfdExec.status,
      error: `sfd did not authorize execution (${detail}); sf was not run`
    };
  }

  const sfExec = await runSf(sfArgs, cwd);
  /** @type {any} */
  let sfParsed;
  try {
    sfParsed = JSON.parse(sfExec.stdout);
  } catch (error) {
    return {
      ok: false,
      cliId,
      ...(command?.operation ? { operation: command.operation } : {}),
      ignored: effectiveIgnore,
      diffs: [],
      sfStatus: sfExec.status,
      sfdStatus: sfdExec.status,
      error: `sf did not return valid JSON (exit ${sfExec.status}): ${sfExec.stderr.trim() || /** @type {Error} */ (error).message}`
    };
  }

  const sfComparable = toComparableEnvelope(sfParsed);
  const sfdComparable = toComparableEnvelope(sfdExec.data);
  const sfNormalized = normalizeForParity(sfComparable.body, extraIgnore);
  const sfdNormalized = normalizeForParity(sfdComparable.body, extraIgnore);
  const diffs = diffJson(sfNormalized, sfdNormalized);

  /** @type {string[]} */
  const errors = [];
  if (sfExec.status !== sfComparable.status) {
    errors.push(`sf exit status (${sfExec.status}) disagrees with JSON status (${sfComparable.status})`);
  }
  if (sfdExec.status !== sfdComparable.status) {
    errors.push(`sfd exit status (${sfdExec.status}) disagrees with JSON status (${sfdComparable.status})`);
  }
  if (errors.length === 0 && (sfExec.status !== 0 || sfdExec.status !== 0 || sfComparable.status !== 0 || sfdComparable.status !== 0)) {
    errors.push(`command failed (sf status ${sfExec.status}, sfd status ${sfdExec.status})`);
  }
  const error = errors.length ? errors.join("; ") : undefined;

  return {
    ok: !error && diffs.length === 0,
    cliId,
    ...(command?.operation ? { operation: command.operation } : {}),
    ignored: effectiveIgnore,
    diffs,
    sfStatus: sfExec.status,
    sfdStatus: sfdExec.status,
    ...(error ? { error } : {})
  };
}

/** @param {ParityDiff} diff */
function formatDiff(diff) {
  if (diff.kind === "missing") return `  ${diff.path}: missing in sfd (sf=${JSON.stringify(diff.sf)})`;
  if (diff.kind === "extra") return `  ${diff.path}: extra in sfd (sfd=${JSON.stringify(diff.sfd)})`;
  return `  ${diff.path}: sf=${JSON.stringify(diff.sf)} sfd=${JSON.stringify(diff.sfd)}`;
}

/** @param {ParityReport} report */
export function formatParityReport(report) {
  if (report.error) {
    const lines = [`parity failed: ${report.cliId}`, `error: ${report.error}`];
    for (const diff of report.diffs) lines.push(formatDiff(diff));
    return lines.join("\n");
  }
  const lines = [`parity ${report.ok ? "ok" : "mismatch"}: ${report.cliId}${report.operation ? ` (${report.operation})` : ""}`];
  if (report.ignored.length) lines.push(`ignored: ${report.ignored.join(", ")}`);
  for (const diff of report.diffs) lines.push(formatDiff(diff));
  return lines.join("\n");
}

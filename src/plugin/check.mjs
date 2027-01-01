// @ts-check
import { createHash } from "node:crypto";
import { fork } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateCliTable, validateManifest } from "../../packages/sfd-plugin/validate.mjs";
import { checkCliExamples, containedPath } from "./cli-table.mjs";

const SCHEMA_PATH = fileURLToPath(new URL("../../packages/sfd-plugin/cli.schema.json", import.meta.url));
const CONTRACT_PATH = fileURLToPath(new URL("../../packages/sfd-plugin/index.d.ts", import.meta.url));
const WORKER_PATH = fileURLToPath(new URL("./check-worker.mjs", import.meta.url));
const HOST_ONLY_FLAGS = new Set(["target-org", "api-version"]);

/**
 * @typedef {{
 *   rule: string,
 *   severity: "error" | "warning",
 *   message: string,
 *   file?: string,
 *   line?: number,
 *   operation?: string
 * }} CheckFinding
 *
 * @typedef {{
 *   name: string,
 *   status: "pass" | "fail" | "warn" | "skip",
 *   detail?: string
 * }} CheckStatus
 *
 * @typedef {{
 *   ok: boolean,
 *   root: string,
 *   name?: string,
 *   version?: string,
 *   strict: boolean,
 *   errors: number,
 *   warnings: number,
 *   findings: CheckFinding[],
 *   operations: string[],
 *   checks: CheckStatus[]
 * }} CheckReport
 */

/** @param {string} path @returns {any} */
function readJsonFile(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** @param {any} item @returns {string} */
function canonicalJsonKey(item) {
  if (item === null || typeof item !== "object") return `${typeof item}:${String(item)}`;
  if (Array.isArray(item)) return `[${item.map(canonicalJsonKey).join(",")}]`;
  const keys = Object.keys(item).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJsonKey(item[k])}`).join(",")}}`;
}

/**
 * Validate a value against the Draft 2020-12 subset used by cli.schema.json.
 * @param {any} value
 * @param {any} schema
 * @param {string} [pointer]
 * @returns {string[]}
 */
export function validateJsonSchema(value, schema, pointer = "$") {
  if (!schema || typeof schema !== "object") return [];
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((/** @type {any} */ sub) => validateJsonSchema(value, sub, pointer).length === 0);
    if (matches.length !== 1) return [`${pointer}: must match exactly one allowed schema`];
    return [];
  }
  if ("const" in schema && value !== schema.const) {
    return [`${pointer}: expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return [`${pointer}: must be one of ${schema.enum.map((/** @type {any} */ v) => JSON.stringify(v)).join(", ")}`];
  }
  if (schema.type) {
    const ok = schema.type === "array" ? Array.isArray(value)
      : schema.type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value)
        : schema.type === "integer" ? typeof value === "number" && Number.isInteger(value)
          : typeof value === schema.type;
    if (!ok) return [`${pointer}: expected ${schema.type}`];
  }
  const errors = [];
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${pointer}: length must be at least ${schema.minLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${pointer}: must match pattern ${schema.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${pointer}: must be >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${pointer}: must be <= ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${pointer}: must have at least ${schema.minItems} item(s)`);
    }
    if (schema.uniqueItems === true) {
      const seen = new Set();
      for (let i = 0; i < value.length; i++) {
        const key = canonicalJsonKey(value[i]);
        if (seen.has(key)) {
          errors.push(`${pointer}: items must be unique (duplicate at index ${i})`);
          break;
        }
        seen.add(key);
      }
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateJsonSchema(value[i], schema.items, `${pointer}[${i}]`));
      }
    }
  } else if (value !== null && typeof value === "object") {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key)) errors.push(`${pointer}: missing required property "${key}"`);
      }
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(value, key)) {
          errors.push(...validateJsonSchema(value[key], propSchema, `${pointer}.${key}`));
        }
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) {
          errors.push(`${pointer}: unexpected property "${key}"`);
        }
      }
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      errors.push(...validateJsonSchema(value, sub, pointer));
    }
  }
  if ("if" in schema) {
    const matched = validateJsonSchema(value, schema.if, pointer).length === 0;
    if (matched && "then" in schema) errors.push(...validateJsonSchema(value, schema.then, pointer));
    else if (!matched && "else" in schema) errors.push(...validateJsonSchema(value, schema.else, pointer));
  }
  if ("not" in schema && validateJsonSchema(value, schema.not, pointer).length === 0) {
    const forbidden = Array.isArray(schema.not?.required) && schema.not.required.length === 1 && Object.keys(schema.not).length === 1
      ? schema.not.required[0]
      : undefined;
    errors.push(forbidden
      ? `${pointer}: property "${forbidden}" is not allowed here`
      : `${pointer}: must not match disallowed schema`);
  }
  return errors;
}

/**
 * Strip leading comment headers (vendoring commit notice, eslint-disable) and normalize EOL.
 * @param {string} text
 */
export function normalizeContract(text) {
  let body = text.replace(/\r\n/g, "\n");
  for (;;) {
    const trimmed = body.trimStart();
    if (trimmed.startsWith("//")) {
      const nl = trimmed.indexOf("\n");
      body = nl === -1 ? "" : trimmed.slice(nl + 1);
    } else if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/");
      if (end === -1) break;
      body = trimmed.slice(end + 2);
    } else {
      body = trimmed;
      break;
    }
  }
  return body.trim();
}

/** @param {string} text */
function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Blank comments and string/template literal text while preserving newlines and `${...}` expressions.
 * @param {string} source
 */
function stripCommentsAndStrings(source) {
  const out = [];
  let i = 0;
  /** @type {number[]} */
  const templateDepth = [];
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    // Handle returning from a template expression `${...}` back into template literal text.
    if (ch === "}" && templateDepth.length > 0 && templateDepth[templateDepth.length - 1] === 0) {
      out.push(" ");
      i++;
      while (i < source.length) {
        const tc = source[i];
        if (tc === "\\") { out.push(" "); if (source[i + 1] === "\n") out.push("\n"); else if (i + 1 < source.length) out.push(" "); i += 2; continue; }
        if (tc === "`") { templateDepth.pop(); out.push(" "); i++; break; }
        if (tc === "$" && source[i + 1] === "{") { out.push("  "); i += 2; break; }
        out.push(tc === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out.push("  ");
      i += 2;
      while (i < source.length && source[i] !== "\n") { out.push(" "); i++; }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push("  ");
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out.push(source[i] === "\n" ? "\n" : " ");
        i++;
      }
      if (i < source.length) { out.push("  "); i += 2; }
      continue;
    }
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      out.push(" ");
      i++;
      while (i < source.length) {
        if (source[i] === "\\") { out.push(" "); if (source[i + 1] === "\n") out.push("\n"); else if (i + 1 < source.length) out.push(" "); i += 2; continue; }
        if (source[i] === quote) { out.push(" "); i++; break; }
        out.push(source[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    if (ch === "`") {
      out.push(" ");
      i++;
      while (i < source.length) {
        if (source[i] === "\\") { out.push(" "); if (source[i + 1] === "\n") out.push("\n"); else if (i + 1 < source.length) out.push(" "); i += 2; continue; }
        if (source[i] === "`") { out.push(" "); i++; break; }
        if (source[i] === "$" && source[i + 1] === "{") { templateDepth.push(0); out.push("  "); i += 2; break; }
        out.push(source[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    if (ch === "{" && templateDepth.length > 0) templateDepth[templateDepth.length - 1]++;
    else if (ch === "}" && templateDepth.length > 0) templateDepth[templateDepth.length - 1]--;
    out.push(ch);
    i++;
  }
  return out.join("");
}

/** @type {readonly { name: string, regex: RegExp }[]} */
const FORBIDDEN_PATTERNS = Object.freeze([
  { name: "process.cwd()", regex: /\bprocess\s*\.\s*cwd\s*\(/ },
  { name: "process.exit", regex: /\bprocess\s*\.\s*exit(?!\w)/ },
  { name: "process.exitCode", regex: /\bprocess\s*\.\s*exitCode\b/ },
  { name: "console.log", regex: /\bconsole\s*\.\s*log(?!\w)/ }
]);

const IMPORT_SPEC_RE = /(?:(?:import|export)\s+(?:[^"']*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["'](\.[^"']+)["']/g;

/**
 * @param {string} baseFile
 * @param {string} specifier
 * @param {string} realRoot
 */
function resolveLocalImport(baseFile, specifier, realRoot) {
  const candidate = resolve(dirname(baseFile), specifier);
  const attempts = [candidate, `${candidate}.js`, `${candidate}.mjs`, `${candidate}.cjs`, join(candidate, "index.js"), join(candidate, "index.mjs")];
  for (const attempt of attempts) {
    if (!existsSync(attempt)) continue;
    try {
      const target = realpathSync(attempt);
      const rel = relative(realRoot, target);
      if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) continue;
      if (rel.split(/[\\/]/).includes("node_modules")) continue;
      return target;
    } catch { /* Ignore unreadable candidate. */ }
  }
  return undefined;
}

/**
 * Recursively scan the operations entry file and local relative imports for forbidden patterns.
 * @param {string} entryFile
 * @param {string} root
 * @returns {CheckFinding[]}
 */
export function scanForbiddenPatterns(entryFile, root) {
  const realRoot = realpathSync(root);
  const visited = new Set();
  const queue = [entryFile];
  /** @type {CheckFinding[]} */
  const findings = [];
  while (queue.length) {
    const file = /** @type {string} */ (queue.shift());
    if (visited.has(file)) continue;
    visited.add(file);
    let source;
    try { source = readFileSync(file, "utf8"); } catch { continue; }
    const relFile = relative(realRoot, file).replace(/\\/g, "/");
    for (const match of source.matchAll(IMPORT_SPEC_RE)) {
      const resolved = resolveLocalImport(file, match[1], realRoot);
      if (resolved && !visited.has(resolved)) queue.push(resolved);
    }
    const lines = stripCommentsAndStrings(source).split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.regex.test(lines[i])) {
          findings.push({
            rule: "forbidden-patterns",
            severity: "error",
            file: relFile,
            line: i + 1,
            message: `${relFile}:${i + 1}: forbidden pattern ${pattern.name}`
          });
        }
      }
    }
  }
  return findings;
}

/**
 * @param {string} root
 * @param {string} operationsFile
 * @param {any} cliTable
 * @param {number} timeoutMs
 * @param {number} [startIndex]
 * @returns {Promise<{
 *   loadError?: string,
 *   apiVersion?: unknown,
 *   moduleProblems: string[],
 *   conformanceError?: string,
 *   cliProblems?: string[],
 *   operations: { id: string, cliId?: string, kind: string }[],
 *   trapViolations: { kind: string, operation: string, message: string }[],
 *   resumeIndex?: number
 * }>}
 */
function runCheckWorker(root, operationsFile, cliTable, timeoutMs, startIndex = 0) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = fork(WORKER_PATH, [], { stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
    let settled = false;
    let stderr = "";
    child.stderr?.on("data", chunk => { stderr += String(chunk); });
    const workerTimeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(new Error("check worker timed out"));
    }, Math.max(5000, timeoutMs * 20));
    workerTimeout.unref?.();

    const finish = (/** @type {() => void} */ fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(workerTimeout);
      fn();
    };

    child.on("message", message => {
      const msg = /** @type {any} */ (message);
      if (msg?.t === "result") {
        finish(() => resolvePromise(msg.report));
      }
    });
    child.on("error", error => finish(() => rejectPromise(error)));
    child.on("exit", code => {
      finish(() => rejectPromise(new Error(`check worker exited unexpectedly (code ${code})${stderr ? `: ${stderr.trim()}` : ""}`)));
    });
    child.send({ t: "check", root, operationsFile, cliTable: startIndex === 0 ? cliTable : undefined, timeoutMs, startIndex });
  });
}

/**
 * @param {string} rootDir
 * @param {{ strict?: boolean, timeoutMs?: number }} [options]
 * @returns {Promise<CheckReport>}
 */
export async function checkPlugin(rootDir, { strict = false, timeoutMs = 500 } = {}) {
  const root = resolve(rootDir);
  /** @type {CheckFinding[]} */
  const findings = [];
  /** @type {CheckStatus[]} */
  const checks = [];
  /** @type {string[]} */
  const operations = [];
  /** @type {string | undefined} */
  let name;
  /** @type {string | undefined} */
  let version;

  const finalize = () => {
    const errors = findings.filter(f => f.severity === "error").length;
    const warnings = findings.filter(f => f.severity === "warning").length;
    return {
      ok: errors === 0 && (!strict || warnings === 0),
      root,
      ...(name ? { name } : {}),
      ...(version ? { version } : {}),
      strict,
      errors,
      warnings,
      findings,
      operations,
      checks
    };
  };

  /** @param {string} rule @param {CheckFinding[]} items */
  const recordCheck = (rule, items) => {
    findings.push(...items);
    if (items.some(f => f.severity === "error")) checks.push({ name: rule, status: "fail" });
    else if (items.some(f => f.severity === "warning")) checks.push({ name: rule, status: "warn" });
    else checks.push({ name: rule, status: "pass" });
  };

  // 1. package.json and sfd manifest
  /** @type {any} */
  let pkg;
  try {
    pkg = readJsonFile(join(root, "package.json"));
    if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg)) {
      throw new Error("package.json must be a JSON object");
    }
    name = typeof pkg.name === "string" ? pkg.name : undefined;
    version = typeof pkg.version === "string" ? pkg.version : undefined;
  } catch (error) {
    recordCheck("manifest", [{ rule: "manifest", severity: "error", file: "package.json", message: `cannot read package.json: ${/** @type {Error} */ (error).message}` }]);
    return finalize();
  }
  if (!("sfd" in pkg)) {
    recordCheck("manifest", [{ rule: "manifest", severity: "error", file: "package.json", message: "package.json is missing required \"sfd\" manifest key" }]);
    return finalize();
  }
  const manifestProblems = validateManifest(pkg.sfd).map(msg => /** @type {CheckFinding} */ ({ rule: "manifest", severity: "error", file: "package.json", message: msg }));
  recordCheck("manifest", manifestProblems);

  // 2. operations and cli paths exist and stay within plugin root
  /** @type {CheckFinding[]} */
  const pathFindings = [];
  /** @type {string | undefined} */
  let operationsFile;
  /** @type {string | undefined} */
  let cliFile;
  if (typeof pkg.sfd?.operations === "string" && !manifestProblems.some(p => p.message.includes("manifest.operations"))) {
    try {
      operationsFile = containedPath(root, pkg.sfd.operations);
    } catch (error) {
      const err = /** @type {NodeJS.ErrnoException} */ (error);
      pathFindings.push({
        rule: "paths",
        severity: "error",
        file: pkg.sfd.operations,
        message: err.code === "ENOENT"
          ? `operations file does not exist: ${pkg.sfd.operations}`
          : `operations path invalid: ${err.message}`
      });
    }
  }
  if (typeof pkg.sfd?.cli === "string" && !manifestProblems.some(p => p.message.includes("manifest.cli"))) {
    try {
      cliFile = containedPath(root, pkg.sfd.cli);
    } catch (error) {
      const err = /** @type {NodeJS.ErrnoException} */ (error);
      pathFindings.push({
        rule: "paths",
        severity: "error",
        file: pkg.sfd.cli,
        message: err.code === "ENOENT"
          ? `cli file does not exist: ${pkg.sfd.cli}`
          : `cli path invalid: ${err.message}`
      });
    }
  }
  recordCheck("paths", pathFindings);

  // 3. cli.json against cli.schema.json
  /** @type {any} */
  let cliTable;
  /** @type {CheckFinding[]} */
  const cliSchemaFindings = [];
  if (cliFile) {
    try {
      cliTable = readJsonFile(cliFile);
      const schema = readJsonFile(SCHEMA_PATH);
      for (const err of validateJsonSchema(cliTable, schema)) {
        cliSchemaFindings.push({ rule: "cli-schema", severity: "error", file: pkg.sfd.cli, message: `cli.json schema violation: ${err}` });
      }
    } catch (error) {
      cliSchemaFindings.push({ rule: "cli-schema", severity: "error", file: pkg.sfd.cli, message: `cannot parse cli.json: ${/** @type {Error} */ (error).message}` });
    }
    recordCheck("cli-schema", cliSchemaFindings);
  } else {
    checks.push({ name: "cli-schema", status: "skip", detail: pkg.sfd?.cli ? "cli file missing" : "no sfd.cli declared" });
  }

  // 4. Vendored contract.d.ts hash check
  /** @type {CheckFinding[]} */
  const contractFindings = [];
  const declaredContract = typeof pkg.sfd?.contract?.path === "string" ? pkg.sfd.contract.path : undefined;
  const contractCandidates = declaredContract ? [declaredContract] : ["src/sfd/contract.d.ts", "contract.d.ts"];
  /** @type {string | undefined} */
  let contractFile;
  /** @type {string | undefined} */
  let contractRel;
  for (const candidate of contractCandidates) {
    if (existsSync(resolve(root, candidate))) {
      try {
        contractFile = containedPath(root, candidate);
        contractRel = candidate;
        break;
      } catch (error) {
        contractFindings.push({ rule: "contract", severity: "error", file: candidate, message: `contract path invalid: ${/** @type {Error} */ (error).message}` });
      }
    }
  }
  if (contractFile) {
    const hostHash = sha256(normalizeContract(readFileSync(CONTRACT_PATH, "utf8")));
    const vendorHash = sha256(normalizeContract(readFileSync(contractFile, "utf8")));
    if (vendorHash !== hostHash) {
      contractFindings.push({
        rule: "contract",
        severity: "error",
        file: contractRel,
        message: `vendored ${contractRel} hash mismatch against host index.d.ts (expected ${hostHash.slice(0, 12)}, got ${vendorHash.slice(0, 12)})`
      });
    }
  } else if (contractFindings.length === 0) {
    contractFindings.push({
      rule: "contract",
      severity: "warning",
      message: declaredContract
        ? `vendored contract file not found: ${declaredContract}`
        : "no vendored contract.d.ts found (expected src/sfd/contract.d.ts)"
    });
  }
  recordCheck("contract", contractFindings);

  // 5. Static grep for forbidden patterns in operation code paths
  if (operationsFile) {
    const staticFindings = scanForbiddenPatterns(operationsFile, root);
    recordCheck("forbidden-patterns", staticFindings);
  } else {
    checks.push({ name: "forbidden-patterns", status: "skip", detail: "operations file missing" });
  }

  // 6. Dynamic checks in isolated worker (validateOperationModule, assertConformance, validateCliTable with ops, runtime trap)
  /** @type {{ id: string, cliId?: string, kind: string }[]} */
  let workerOps = [];
  if (operationsFile) {
    try {
      const workerReport = await runCheckWorker(root, operationsFile, cliTable, timeoutMs);
      workerOps = workerReport.operations;
      operations.push(...workerOps.map(op => op.id));
      if (workerReport.loadError) {
        recordCheck("operations", [{ rule: "operations", severity: "error", file: pkg.sfd.operations, message: `failed to load operations module: ${workerReport.loadError}` }]);
        checks.push({ name: "conformance", status: "skip", detail: "operations module failed to load" });
        checks.push({ name: "runtime-trap", status: "skip", detail: "operations module failed to load" });
      } else {
        const opFindings = workerReport.moduleProblems.map(problem => {
          const isWarn = problem.startsWith("warning: ");
          return /** @type {CheckFinding} */ ({
            rule: "operations",
            severity: isWarn ? "warning" : "error",
            message: isWarn ? problem.slice("warning: ".length) : problem
          });
        });
        recordCheck("operations", opFindings);
        if (workerReport.conformanceError) {
          recordCheck("conformance", [{ rule: "conformance", severity: "error", message: workerReport.conformanceError }]);
        } else {
          checks.push({ name: "conformance", status: "pass" });
        }
        if (cliTable !== undefined && workerReport.cliProblems) {
          const cliFindings = workerReport.cliProblems.map(problem => {
            const isWarn = problem.startsWith("warning: ");
            return /** @type {CheckFinding} */ ({
              rule: "cli-table",
              severity: isWarn ? "warning" : "error",
              file: pkg.sfd.cli,
              message: isWarn ? problem.slice("warning: ".length) : problem
            });
          });
          for (const problem of checkCliExamples(cliTable)) {
            cliFindings.push({ rule: "cli-table", severity: "error", file: pkg.sfd.cli, message: problem });
          }
          recordCheck("cli-table", cliFindings);
        }
        const allTrapViolations = [...workerReport.trapViolations];
        let currentStart = 0;
        let nextIndex = workerReport.resumeIndex;
        while (nextIndex !== undefined && nextIndex > currentStart && nextIndex < workerOps.length) {
          currentStart = nextIndex;
          const resumed = await runCheckWorker(root, operationsFile, undefined, timeoutMs, currentStart);
          if (resumed.loadError) {
            allTrapViolations.push({ kind: "unexpected-error", operation: workerOps[currentStart]?.id ?? "unknown", message: `failed to resume dynamic check worker: ${resumed.loadError}` });
            break;
          }
          allTrapViolations.push(...resumed.trapViolations);
          nextIndex = resumed.resumeIndex;
        }
        const trapFindings = allTrapViolations.map(v => /** @type {CheckFinding} */ ({
          rule: "runtime-trap",
          severity: "error",
          operation: v.operation,
          message: `runtime trap: ${v.message}`
        }));
        recordCheck("runtime-trap", trapFindings);
      }
    } catch (error) {
      recordCheck("operations", [{ rule: "operations", severity: "error", message: `dynamic check worker failed: ${/** @type {Error} */ (error).message}` }]);
      checks.push({ name: "conformance", status: "skip", detail: "check worker failed" });
      checks.push({ name: "runtime-trap", status: "skip", detail: "check worker failed" });
    }
  } else {
    checks.push({ name: "operations", status: "skip", detail: "operations file missing" });
    checks.push({ name: "conformance", status: "skip", detail: "operations file missing" });
    checks.push({ name: "runtime-trap", status: "skip", detail: "operations file missing" });
  }

  // Fallback semantic CLI table check if dynamic worker did not run.
  if (cliTable !== undefined && !checks.some(c => c.name === "cli-table")) {
    const cliFindings = validateCliTable(cliTable).map(problem => {
      const isWarn = problem.startsWith("warning: ");
      return /** @type {CheckFinding} */ ({
        rule: "cli-table",
        severity: isWarn ? "warning" : "error",
        file: pkg.sfd.cli,
        message: isWarn ? problem.slice("warning: ".length) : problem
      });
    });
    for (const problem of checkCliExamples(cliTable)) {
      cliFindings.push({ rule: "cli-table", severity: "error", file: pkg.sfd.cli, message: problem });
    }
    recordCheck("cli-table", cliFindings);
  }

  // 7. oclif.manifest.json: each cliId exists, and every mapped flag exists on the oclif command
  /** @param {unknown} v */
  const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
  /** @type {CheckFinding[]} */
  const oclifFindings = [];
  /** @type {any} */
  let oclifManifest;
  let hasOclifManifest = true;
  const oclifPath = join(root, "oclif.manifest.json");
  try {
    oclifManifest = readJsonFile(oclifPath);
  } catch (error) {
    hasOclifManifest = false;
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
      oclifFindings.push({ rule: "oclif-manifest", severity: "warning", file: "oclif.manifest.json", message: "oclif.manifest.json not found; run your build to verify cliId and flags" });
    } else {
      oclifFindings.push({ rule: "oclif-manifest", severity: "error", file: "oclif.manifest.json", message: `cannot parse oclif.manifest.json: ${/** @type {Error} */ (error).message}` });
    }
  }
  if (hasOclifManifest) {
    if (!isPlainObject(oclifManifest)) {
      oclifFindings.push({ rule: "oclif-manifest", severity: "error", file: "oclif.manifest.json", message: "oclif.manifest.json must be a JSON object" });
    } else if (!isPlainObject(oclifManifest.commands)) {
      oclifFindings.push({ rule: "oclif-manifest", severity: "error", file: "oclif.manifest.json", message: "oclif.manifest.json \"commands\" must be a JSON object" });
    } else {
      const manifestCommands = oclifManifest.commands;
      for (const [cmdId, cmdEntry] of Object.entries(manifestCommands)) {
        if (!isPlainObject(cmdEntry)) {
          oclifFindings.push({ rule: "oclif-manifest", severity: "error", file: "oclif.manifest.json", message: `oclif.manifest.json entry for "${cmdId}" must be a JSON object` });
        } else if (cmdEntry.flags !== undefined && !isPlainObject(cmdEntry.flags)) {
          oclifFindings.push({ rule: "oclif-manifest", severity: "error", file: "oclif.manifest.json", message: `oclif.manifest.json flags for "${cmdId}" must be a JSON object` });
        }
      }
      const checkedCliIds = new Set();
      for (const op of workerOps) {
        if (!op.cliId) continue;
        checkedCliIds.add(op.cliId);
        if (!Object.hasOwn(manifestCommands, op.cliId)) {
          oclifFindings.push({
            rule: "oclif-manifest",
            severity: "error",
            file: "oclif.manifest.json",
            operation: op.id,
            message: `${op.id}: cliId "${op.cliId}" does not exist in oclif.manifest.json`
          });
        }
      }
      if (Array.isArray(cliTable?.commands)) {
        for (const command of cliTable.commands) {
          if (!command || typeof command !== "object") continue;
          const opMeta = workerOps.find(op => op.id === command.operation);
          const cliId = Array.isArray(command.sf) && command.sf.length
            ? command.sf.join(":")
            : opMeta?.cliId;
          if (!cliId) continue;
          const oclifCmd = Object.hasOwn(manifestCommands, cliId) ? manifestCommands[cliId] : undefined;
          if (!oclifCmd) {
            if (!checkedCliIds.has(cliId)) {
              checkedCliIds.add(cliId);
              oclifFindings.push({
                rule: "oclif-manifest",
                severity: "error",
                file: "oclif.manifest.json",
                operation: command.operation,
                message: `${command.operation}: cliId "${cliId}" does not exist in oclif.manifest.json`
              });
            }
            continue;
          }
          if (!isPlainObject(oclifCmd)) continue;
          if (oclifCmd.flags !== undefined && !isPlainObject(oclifCmd.flags)) continue;
          const oclifFlags = oclifCmd.flags ?? {};
          if (Array.isArray(command.flags)) {
            for (const flag of command.flags) {
              if (!flag || typeof flag.name !== "string") continue;
              if (flag.option === undefined && HOST_ONLY_FLAGS.has(flag.name)) continue;
              if (!Object.hasOwn(oclifFlags, flag.name)) {
                oclifFindings.push({
                  rule: "oclif-manifest",
                  severity: "error",
                  file: "oclif.manifest.json",
                  operation: command.operation,
                  message: `${command.operation}: mapped flag --${flag.name} does not exist on oclif command "${cliId}"`
                });
              }
            }
          }
        }
      }
    }
  }
  recordCheck("oclif-manifest", oclifFindings);

  return finalize();
}

/** @param {CheckReport} report */
export function formatCheckReport(report) {
  const header = `sfd plugin check: ${report.name ?? report.root}${report.version ? `@${report.version}` : ""} (${report.root})`;
  const lines = [header];
  for (const check of report.checks) {
    const tag = check.status.toUpperCase().padEnd(4);
    lines.push(`  [${tag}] ${check.name}${check.detail ? ` (${check.detail})` : ""}`);
  }
  for (const finding of report.findings) {
    lines.push(`${finding.severity} [${finding.rule}] ${finding.message}`);
  }
  const summary = `${report.ok ? "ok" : "failed"}: ${report.errors} error(s), ${report.warnings} warning(s)`;
  lines.push(summary);
  return lines.join("\n");
}

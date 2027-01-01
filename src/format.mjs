import { relative, resolve } from "node:path";

// Compact, token-friendly renderings of Salesforce results.

/** @type {(x: any) => any[]} */
export const asArray = x => (x === undefined || x === null ? [] : Array.isArray(x) ? x : [x]);

/** @param {import("./impact/model.js").ImpactResult} result @param {number} [now] */
export function formatImpact(result, now = Date.now()) {
  const { target, op, cached, fetchedAt, coverage } = result;
  const minutes = Math.max(0, Math.floor((now - Date.parse(fetchedAt)) / 60_000));
  const lines = [`${target.object}${target.field ? `.${target.field}` : ""} (${op})${cached ? `   cached ${minutes ? `${minutes}m ago` : "just now"}` : ""}`];
  let deleteHeading = false;
  for (const phase of result.phases) {
    if (!phase.inspected || (!phase.items.length && (!target.field || (op === "all" && phase.group === "delete")))) continue;
    if (!deleteHeading && op === "all" && phase.group === "delete") {
      lines.push("On delete");
      deleteHeading = true;
    }
    const heading = `${String(phase.number).padStart(2)} ${phase.label}`;
    if (!phase.items.length) {
      lines.push(`${heading}   none`);
      continue;
    }
    lines.push(heading + (phase.unordered ? "   (order not guaranteed)" : ""));
    for (const entry of phase.items) {
      const mark = entry.access === "write" ? "W" : entry.access === "read" ? "R" : "·";
      const prefix = mark + (entry.confidence === "possible" ? "?" : "");
      const name = entry.namespace && !entry.name.startsWith(`${entry.namespace}__`) && !entry.name.includes(".")
        ? `${entry.namespace}.${entry.name}` : entry.name;
      const trigger = entry.type === "ApexTrigger" ? entry.operations?.map(op =>
        `${phase.id.startsWith("before") ? "before" : "after"} ${op}`).join(", ") : undefined;
      const detail = [entry.active ? "" : "inactive", entry.order === undefined ? "" : `order ${entry.order}`, trigger, entry.detail]
        .filter(Boolean).join("   ");
      lines.push(`     ${prefix.padEnd(2)} ${name}${detail ? `   ${detail}` : ""}`);
    }
  }
  if (result.apex.length) lines.push(`Apex referencing field: ${result.apex.map(entry =>
    `${entry.namespace ? `${entry.namespace}.` : ""}${entry.name}${entry.confidence === "possible" ? "?" : ""}`).join(", ")}`);
  if (result.agentforce?.length) lines.push(`Agentforce actions: ${result.agentforce.map(entry => {
    const action = entry.namespace ? `${entry.namespace}.${entry.action}` : entry.action;
    const topics = entry.topics.length ? ` [${entry.topics.join(", ")}]` : "";
    return `${action} → ${entry.targetType} ${entry.target}${topics}`;
  }).join("; ")}`);
  const other = Object.entries(result.other).map(([type, names]) => {
    const label = { LightningComponentBundle: "LWC bundle", AuraDefinitionBundle: "Aura bundle" }[type] ?? type;
    return `${names.length} ${label}${names.length === 1 ? "" : "s"}`;
  });
  if (other.length) lines.push(`Also referenced by: ${other.join(", ")}`);
  if (!["ok", "object target"].includes(coverage.dependencyApi)) lines.push(`Dependency API: ${coverage.dependencyApi}`);
  if (coverage.agentforce && !["ok", "skipped"].includes(coverage.agentforce)) lines.push(`Agentforce coverage: ${coverage.agentforce}`);
  if (coverage.flowsListedOnly) lines.push(`Flow or process metadata unavailable: ${coverage.flowsListedOnly}`);
  if (target.field) lines.push(`Cross-object coverage: ${coverage.crossObject}`);
  for (const note of coverage.notes) lines.push(`Note: ${note}`);
  /** @type {Record<string, string>} */
  const labels = {
    "duplicate-rules": "duplicate rules",
    "assignment-autoresponse-workflow": "assignment/auto-response/workflow rules",
    "escalation-rules": "escalation rules", "entitlement-rules": "entitlement rules",
    "approval-processes": "approvals", reports: "reports", agentforce: "Agentforce actions"
  };
  lines.push(`Not inspected: ${coverage.notInspected.map(id => labels[id] ?? id).join(", ")}`);
  return lines.join("\n");
}

/**
 * @param {any} value
 * @returns {any}
 */
export function stripAttributes(value) {
  if (Array.isArray(value)) return value.map(stripAttributes);
  if (value === null || typeof value !== "object") return value;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key !== "attributes") out[key] = stripAttributes(inner);
  }
  return out;
}

/** @param {any} result */
export function compactQuery(result) {
  return { totalSize: result.totalSize, done: result.done, ...(result.nextRecordsUrl ? { nextRecordsUrl: result.nextRecordsUrl } : {}), records: stripAttributes(result.records ?? []) };
}

/**
 * @param {Record<string, any>} record
 * @param {string} [prefix]
 * @returns {Record<string, any>}
 */
export function flattenRecord(record, prefix = "") {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "attributes") continue;
    const column = prefix + key;
    if (value === null || typeof value !== "object") out[column] = value;
    else if (Array.isArray(value.records)) out[column] = JSON.stringify(stripAttributes(value.records));
    else Object.assign(out, flattenRecord(value, column + "."));
  }
  return out;
}

/** @param {any[]} records */
export function toCsv(records) {
  if (!records.length) return "";
  const rows = records.map(record => flattenRecord(record));
  const keys = [...new Set(rows.flatMap(row => Object.keys(row)))];
  // A null parent supplies empty cells for its dotted columns, not an extra column.
  const columns = keys.filter(key => !keys.some(other => other.startsWith(key + ".")) || rows.some(row => row[key] != null));
  const escape = (/** @type {unknown} */ value) => {
    const text = value == null ? "" : String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  return [columns.map(escape).join(","), ...rows.map(row => columns.map(key => escape(row[key])).join(","))].join("\n");
}

/** @param {any} d */
export function compactDescribe(d) {
  return {
    name: d.name, label: d.label, keyPrefix: d.keyPrefix, custom: d.custom,
    createable: d.createable, updateable: d.updateable, deletable: d.deletable,
    fields: d.fields.map((/** @type {any} */ f) => {
      /** @type {Record<string, any>} */
      const field = { name: f.name, type: f.type, label: f.label };
      if (f.length) field.length = f.length;
      if (f.referenceTo?.length) field.referenceTo = f.referenceTo;
      if (f.picklistValues?.length) field.picklistValues = f.picklistValues.filter((/** @type {any} */ p) => p.active).map((/** @type {any} */ p) => p.value);
      if (!f.nillable && f.createable && !f.defaultedOnCreate) field.required = true;
      if (!f.updateable) field.readOnly = true;
      if (f.calculated) field.formula = true;
      return field;
    }),
    childRelationships: d.childRelationships.filter((/** @type {any} */ c) => c.relationshipName).map((/** @type {any} */ c) => `${c.relationshipName} (${c.childSObject}.${c.field})`)
  };
}

/** @param {unknown} value */
function recordValue(value) {
  if (value == null) return "null";
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return (text.length > 200 ? `${text.slice(0, 200)}…(${text.length} chars)` : text).replaceAll("\r", "\\r").replaceAll("\n", "\\n");
}

/** @param {string | null} value */
const recordDate = value => value?.slice(0, 19).replace("T", " ") ?? "unknown date";

/**
 * @param {import("./record.js").RecordResult} result
 * @param {{ allFields?: boolean }} [options]
 */
export function formatRecord(result, { allFields = false } = {}) {
  const { sobject, id, name, fields, modified, hidden, history } = result;
  const { by } = modified;
  const facts = [by.userType, by.profile].filter(Boolean).join(", ");
  const modifier = `${by.name ?? by.id ?? "unknown"} [${by.kind}${facts ? `: ${facts}` : ""}]`;
  const lines = [`${sobject} ${id}${name == null ? "" : ` ${JSON.stringify(recordValue(name))}`}   modified ${recordDate(modified.date)} by ${modifier}`];
  const visibleFields = fields.filter(field => allFields || field.value != null);
  const fieldNames = visibleFields.map(field => `${field.label} (${field.name}):`);
  const width = Math.min(42, Math.max(0, ...fieldNames.map(label => label.length)));
  const sizeField = sobject === "ContentVersion" ? "ContentSize" : ["Attachment", "Document"].includes(sobject) ? "BodyLength" : undefined;
  const binarySize = fields.find(field => field.name === sizeField)?.value;
  for (const [index, { type, value, ref }] of visibleFields.entries()) {
    let display = recordValue(value);
    if (ref) display += ` → ${recordValue(ref.name)} (${ref.sobject})`;
    if (type === "base64" && value != null) display = `<binary${typeof binarySize === "number" ? `, ${binarySize} bytes` : ""}>  ${value}`;
    lines.push(`  ${fieldNames[index].padEnd(width)} ${display}`);
  }
  const counts = [];
  if (!allFields && hidden.null) counts.push(`${hidden.null} null fields hidden; --all-fields to show`);
  if (hidden.noAccess) counts.push(`${hidden.noAccess} custom fields not visible to you`);
  if (counts.length) lines.push(`  (${counts.join(". ")})`);

  if (history.status === "not-tracked") {
    lines.push(`History: not tracked for ${sobject}${history.reason === "no-tracked-fields" ? " (no tracked fields)" : ""}`);
  } else if (history.status === "empty" || history.status === "ok") {
    const tracked = history.trackedFields.length ? `, tracked: ${history.trackedFields.join(", ")}` : "";
    lines.push(`History (${history.object}${tracked}; ${history.rows.length} of ${history.limit}):`);
    if (!history.rows.length) lines.push("  No history rows.");
    for (const row of history.rows) {
      const label = row.label === row.field || row.field === "created" ? row.label : `${row.label} (${row.field})`;
      const change = row.field === "created" ? "" : `  ${recordValue(row.oldValue)} → ${recordValue(row.newValue)}`;
      lines.push(`  ${recordDate(row.date)}  ${label}${change}  by ${row.by.name ?? row.by.id ?? "unknown"}`);
    }
    if (history.sameSecondChanges > 1) {
      lines.push(`  ${history.sameSecondChanges} changes share the latest second. Automation may have set some fields. Run: sfd impact ${sobject}`);
    }
  } else if (history.reason === "unavailable") {
    lines.push(`History: unavailable for ${sobject}`);
  }
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`);
  return lines.join("\n");
}

/** @param {any} d */
const loc = d => (d.lineNumber ? ` [${d.lineNumber}:${d.columnNumber ?? ""}]` : "");

/**
 * @param {any} result
 * @param {{ fullLog?: boolean }} [options]
 */
export function formatApex(result, { fullLog = false } = {}) {
  /** @type {string[]} */
  const lines = [];
  if (!result.compiled) {
    lines.push("COMPILE ERROR");
    for (const d of asArray(result.diagnostic)) lines.push(`  ✖ ${d.compileProblem ?? d.exceptionMessage}${loc(d)}`);
    return lines.join("\n");
  }
  lines.push(result.success ? "OK" : "EXCEPTION");
  if (!result.success) {
    for (const d of asArray(result.diagnostic)) {
      lines.push(`  ✖ ${d.exceptionMessage}`);
      if (d.exceptionStackTrace) lines.push(`    ${d.exceptionStackTrace}`);
    }
  }
  const log = result.logs ?? "";
  if (fullLog) {
    lines.push(log);
  } else {
    lines.push(...filterLog(log, { apexOnly: true }));
  }
  return lines.join("\n");
}

// Anonymous Apex retains its original two-event rendering.
/**
 * @param {string} text
 * @param {{ apexOnly?: boolean }} [options]
 * @returns {string[]}
 */
export function filterLog(text, { apexOnly = false } = {}) {
  /** @type {string[]} */
  const lines = [];
  let inLimits = false;
  for (const line of text.split(/\r?\n/)) {
    const debug = line.match(/\|USER_DEBUG\|\[(\d+|EXTERNAL)\]\|\w+\|(.*)$/);
    if (debug && (!apexOnly || debug[1] !== "EXTERNAL")) { lines.push(`[${debug[1]}] ${debug[2]}`); continue; }
    if (/\|FATAL_ERROR\|/.test(line)) { lines.push(line.replace(/^.*\|FATAL_ERROR\|/, "FATAL: ")); continue; }
    if (apexOnly) continue;
    const event = line.match(/\|(EXCEPTION_THROWN|VALIDATION_FAIL|VALIDATION_ERROR|FLOW_ELEMENT_ERROR)(?:\|(.*))?$/);
    if (event) {
      const label = event[1] === "EXCEPTION_THROWN" ? "EXCEPTION" : event[1].startsWith("FLOW") ? "FLOW" : "VALIDATION";
      lines.push(`${label} ${(event[2] ?? "").replaceAll("|", " ")}`.trimEnd());
      continue;
    }
    if (line.includes("|LIMIT_USAGE_FOR_NS|")) { inLimits = true; continue; }
    if (inLimits && /^\s*Number of |^\s*(Maximum CPU time|Maximum heap size)/.test(line)) {
      const usage = line.match(/^\s*(.+?):\s*(\d+) out of (\d+)/);
      if (usage && Number(usage[3]) > 0 && Number(usage[2]) >= Number(usage[3]) / 2) {
        const name = usage[1].replace(/^Number of /, "").replace(/ queries$/, "").replace(/^Maximum /, "");
        lines.push(`LIMIT ${name} ${usage[2]}/${usage[3]}`);
      }
    } else if (line.includes("|")) inLimits = false;
  }
  if (apexOnly) return lines;
  const deduped = [];
  for (let i = 0; i < lines.length;) {
    let end = i + 1;
    while (lines[end] === lines[i]) end++;
    deduped.push(lines[i] + (end - i > 1 ? ` ×${end - i}` : ""));
    i = end;
  }
  return deduped;
}

/** @param {any} bytes */
const logSize = bytes => bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes ?? 0} B`;

/** @param {any} log */
export function formatLog(log) {
  return [`${log.operation} ${log.status} ${log.duration ?? 0}ms ${logSize(log.length)}`, ...filterLog(log.body)].join("\n");
}

/** @param {any[]} rows */
export function formatLogList(rows) {
  return rows.length ? rows.map(row => `${row.Id} ${row.StartTime.replace("T", " ").replace(/\.\d+Z$/, "")} ${row.Operation} ${row.Status} ${logSize(row.LogLength)} ${row.DurationMilliseconds}ms`).join("\n") : "No debug logs found.";
}

/**
 * @param {any} summary
 * @param {string} org
 */
export function formatDeploy(summary, org) {
  const action = summary.checkOnly ? "Validated" : "Deployed";
  const tests = summary.numberTestsTotal > 0
    ? `, tests ${summary.numberTestsCompleted}/${summary.numberTestsTotal}${summary.numberTestErrors ? ` (${summary.numberTestErrors} failed)` : ""}`
    : "";
  const head = summary.success
    ? `${action} ${summary.numberComponentsDeployed}/${summary.numberComponentsTotal} components${tests} to ${org} (${summary.id})`
    : `FAILED (${summary.status}) ${org} (${summary.id})`;
  const lines = [head];
  for (const c of summary.componentFailures) lines.push(`  ✖ ${c.type} ${c.fullName}: ${c.problem}${loc(c)}`);
  for (const t of summary.testFailures) lines.push(`  ✖ test ${t.name}.${t.methodName}: ${t.message}`);
  for (const w of summary.coverageWarnings ?? []) lines.push(`  ✖ coverage${w.name ? ` ${w.name}` : ""}: ${w.message}`);
  if (summary.errorMessage && !summary.componentFailures.length) lines.push(`  ${summary.errorMessage}`);
  return lines.join("\n");
}

// Reduce an SDR DeployResult response to the fields formatDeploy and --json callers need.
/** @param {any} response */
export function summarizeDeploy(response) {
  const details = response.details ?? {};
  return {
    id: response.id,
    status: response.status,
    success: response.success,
    checkOnly: response.checkOnly,
    numberComponentsDeployed: response.numberComponentsDeployed,
    numberComponentsTotal: response.numberComponentsTotal,
    numberComponentErrors: response.numberComponentErrors,
    numberTestsCompleted: response.numberTestsCompleted,
    numberTestsTotal: response.numberTestsTotal,
    numberTestErrors: response.numberTestErrors,
    errorMessage: response.errorMessage,
    componentFailures: asArray(details.componentFailures).map(c => ({
      type: c.componentType, fullName: c.fullName, problem: c.problem, lineNumber: c.lineNumber, columnNumber: c.columnNumber
    })),
    testFailures: asArray(details.runTestResult?.failures).map(t => ({
      name: t.name, methodName: t.methodName, message: t.message, stackTrace: t.stackTrace
    })),
    coverageWarnings: asArray(details.runTestResult?.codeCoverageWarnings).map(w => ({ name: w.name, message: w.message }))
  };
}

/** @param {any} result */
export function summarizeTests(result) {
  const s = result.summary;
  return {
    outcome: s.outcome, testRunId: s.testRunId, testsRan: s.testsRan, passing: s.passing, failing: s.failing,
    skipped: s.skipped, testExecutionTimeInMs: s.testExecutionTimeInMs,
    testRunCoverage: s.testRunCoverage, orgWideCoverage: s.orgWideCoverage,
    failures: asArray(result.tests).filter(t => t.outcome !== "Pass" && t.outcome !== "Skip").map(t => ({
      name: t.fullName ?? `${t.apexClass?.name}.${t.methodName}`, outcome: t.outcome, message: t.message, stackTrace: t.stackTrace
    })),
    setupFailures: asArray(result.setup).filter(s => s.message).map(s => ({ name: s.fullName, message: s.message, stackTrace: s.stackTrace })),
    coverage: result.codecoverage
      ? result.codecoverage.map((/** @type {any} */ c) => ({ name: c.name, percentage: c.percentage, uncoveredLines: c.uncoveredLines }))
      : undefined
  };
}

/**
 * @param {any} summary
 * @param {string} org
 */
export function formatTests(summary, org) {
  const parts = [`${summary.testsRan} ran`, `${summary.passing} passed`, `${summary.failing} failed`];
  if (summary.skipped) parts.push(`${summary.skipped} skipped`);
  const runId = summary.testRunId ? ` (${summary.testRunId})` : "";
  const lines = [`Tests ${summary.outcome} on ${org}: ${parts.join(", ")} in ${summary.testExecutionTimeInMs} ms${runId}`];
  if (summary.testRunCoverage) lines.push(`Coverage: run ${summary.testRunCoverage}, org-wide ${summary.orgWideCoverage}`);
  for (const s of summary.setupFailures) lines.push(`  ✖ setup ${s.name}: ${s.message}`);
  for (const f of summary.failures) {
    lines.push(`  ✖ ${f.name}: ${f.message}`);
    if (f.stackTrace) lines.push(`    ${f.stackTrace.replace(/\n/g, "\n    ")}`);
  }
  for (const c of summary.coverage ?? []) {
    lines.push(`  ${c.percentage.padStart(4)} ${c.name}${c.uncoveredLines.length ? ` uncovered: ${c.uncoveredLines.join(",")}` : ""}`);
  }
  if (summary.logNotice) lines.push(summary.logNotice);
  if (summary.logs?.length) {
    lines.push("Logs:");
    for (const log of summary.logs) {
      lines.push(`  ${log.id}`);
      if (log.body !== undefined) lines.push(...formatLog(log).split("\n").map(line => `    ${line}`));
    }
  }
  return lines.join("\n");
}

// Normalize both SDR file responses and STL change/status rows at the boundary.
/**
 * @param {any[]} changes
 * @param {string} projectDir
 * @param {string} [state]
 * @returns {any[]}
 */
export function summarizeChanges(changes, projectDir, state) {
  const files = changes.flatMap(c => (c.filenames?.length ? c.filenames : [c.filePath]).map((/** @type {string | undefined} */ path) => ({
    state: state ?? c.state ?? (c.deleted ? "Deleted" : c.modified ? "Changed" : "Add"),
    type: c.type, fullName: c.fullName ?? c.name,
    path: path ? relative(projectDir, resolve(projectDir, path)) : undefined,
    // SDR file responses carry a failure's message in `error`.
    ...(c.problem ?? c.error ? { problem: c.problem ?? c.error } : {})
  })));
  return [...new Map(files.map(f => [JSON.stringify([f.state, f.type, f.fullName, f.path, f.problem]), f])).values()];
}

const RETRIEVE_NOT_FOUND = /^Entity of type '([^']+)' named '([^']+)' cannot be found/;

/**
 * @param {any} result
 * @param {string} projectDir
 * @param {{ changesOnly?: boolean }} [options]
 */
export function summarizeRetrieve(result, projectDir, { changesOnly = false } = {}) {
  const response = result.response;
  const warnings = [...asArray(response.messages)];
  // Source tracking can list types the Metadata API cannot retrieve, such as the DebugLevel sfd creates for
  // trace flags. The server answers with an anonymous "Failed" entry that repeats a package.xml warning; sf
  // still reports success, so keep it as a warning only and not as a failed component.
  const files = summarizeChanges(result.getFileResponses(), projectDir)
    .filter(f => {
      if (!f.type && !f.fullName && /^Entity type '[^']+' is not available in this api version/.test(f.problem ?? "")) return false;
      if (!changesOnly || f.state !== "Failed") return true;
      const missing = RETRIEVE_NOT_FOUND.exec(f.problem ?? "");
      if (!missing || missing[1] !== f.type || missing[2] !== f.fullName) return true;
      // SDR normally builds this failed row from a warning already in response.messages.
      if (!warnings.some(w => (typeof w === "string" ? w : w?.problem) === f.problem)) {
        warnings.push({ fileName: f.path ?? "", problem: f.problem });
      }
      return false;
    });
  return {
    success: Boolean(response.success) && !files.some(f => f.state === "Failed" || f.problem),
    status: response.status, id: response.id, files,
    warnings, conflicts: /** @type {any[]} */ ([]), errorMessage: response.errorMessage
  };
}

/**
 * @param {any[]} files
 * @param {boolean} [conflict]
 */
function componentLines(files, conflict = false) {
  // Collapse only a source file's companion XML; retain bundle files and all failures.
  const paths = new Set(files.filter(f => !f.problem).map(f => `${f.type}:${f.fullName}:${f.path}`));
  return files.filter(f => f.problem || !f.path?.endsWith("-meta.xml") ||
    !paths.has(`${f.type}:${f.fullName}:${f.path.slice(0, -9)}`)).map(f => {
    const state = String(f.state).toLowerCase();
    const mark = conflict ? "! conflict" : f.problem || state === "failed" ? "✖" :
      ["add", "added", "created"].includes(state) ? "+" : ["delete", "deleted"].includes(state) ? "-" : "~";
    return `  ${mark} ${f.type} ${f.fullName}${f.path ? ` ${f.path}` : ""}${f.problem ? `: ${f.problem}` : ""}`;
  });
}

/**
 * @param {any} summary
 * @param {string} org
 * @param {string} id
 */
function retrieveFailureHead(summary, org, id) {
  const failed = summary.files.filter((/** @type {any} */ f) => f.problem || String(f.state).toLowerCase() === "failed").length;
  const retrieved = summary.files.length - failed;
  // The server can report Succeeded while individual components fail; say so instead of "FAILED (Succeeded)".
  if (failed && retrieved) return `PARTIAL: retrieved ${retrieved} files from ${org}${id}; ${failed} failed`;
  const status = summary.status && summary.status !== "Succeeded" ? ` (${summary.status})` : "";
  return `FAILED${status} ${org}${id}`;
}

/**
 * @param {any} summary
 * @param {string} org
 */
export function formatRetrieve(summary, org) {
  const count = new Set(summary.conflicts.map((/** @type {any} */ c) => `${c.type}:${c.fullName}`)).size;
  const id = summary.id ? ` (${summary.id})` : "";
  const head = count
    ? `CONFLICTS: ${count} component${count === 1 ? "" : "s"} changed both locally and in ${org}; rerun with --ignore-conflicts to overwrite`
    : summary.message ?? (summary.success
      ? `Retrieved ${summary.files.length} files from ${org}${id}`
      : retrieveFailureHead(summary, org, id));
  const lines = [head, ...componentLines(summary.files), ...componentLines(summary.conflicts, true)];
  for (const warning of summary.warnings) lines.push(`  ! ${typeof warning === "string" ? warning : warning.problem ?? JSON.stringify(warning)}`);
  if (summary.errorMessage) lines.push(`  ✖ ${summary.errorMessage}`);
  return lines.join("\n");
}

/** @param {any} summary */
export function formatTracking(summary) {
  /** @type {string[]} */
  const lines = [];
  for (const section of ["local", "remote", "conflicts"]) {
    if (summary[section].length) lines.push(section, ...componentLines(summary[section], section === "conflicts"));
  }
  return lines.join("\n") || "No changes.";
}

/** @param {{ orgs: any[], hiddenExpired?: number }} list */
export function formatOrgList({ orgs, hiddenExpired = 0 }) {
  const aliasWidth = Math.max(1, ...orgs.map(org => (org.alias ?? "-").length));
  const userWidth = Math.max(1, ...orgs.map(org => org.username.length));
  const lines = orgs.map(org => {
    const marker = `${org.isDefault ? "*" : " "}${org.isDefaultDevHub ? "H" : " "}`;
    const expiry = org.type === "Scratch" ? org.expired ? " EXPIRED" : org.expirationDate ? ` expires ${org.expirationDate.slice(0, 10)}` : "" : "";
    return `${marker} ${(org.alias ?? "-").padEnd(aliasWidth)} ${org.username.padEnd(userWidth)} ${org.type}${expiry}${org.status ? ` ${org.status}` : ""}`;
  });
  if (hiddenExpired) lines.push(`(${hiddenExpired} expired scratch org(s) hidden; use --all)`);
  if (!lines.length) lines.push("No authenticated orgs. Run: sf org login web -a <alias>");
  return lines.join("\n");
}

/** @param {{ types: any[], apiVersion: string }} result */
export function formatMetadataTypes({ types, apiVersion }) {
  return [`${types.length} metadata types (API v${apiVersion})`, ...types.map(type => {
    const children = type.children.slice(0, 6);
    if (type.children.length > 6) children.push(`…+${type.children.length - 6}`);
    return `${type.name}${type.inFolder ? " (folder)" : ""}${children.length ? ` [${children.join(", ")}]` : ""}`;
  })].join("\n");
}

/**
 * @param {{ groups: any[] }} result
 * @param {{ details?: boolean }} [options]
 */
export function formatMetadataList({ groups }, { details = false } = {}) {
  return groups.map(group => {
    const header = group.folders
      ? `${group.folderType} (${group.members.length}): use --folder <name> to list members`
      : groups.length > 1 ? `${group.type} (${group.members.length}):` : "";
    const lines = group.members.map((/** @type {any} */ member) => details ? [member.fullName, member.lastModifiedDate?.slice(0, 10),
      member.lastModifiedByName, member.namespacePrefix ? `ns:${member.namespacePrefix}` : "", member.manageableState].filter(Boolean).join("  ") : member.fullName);
    if (!lines.length) lines.push("(none)");
    return header ? [header, ...lines.map((/** @type {string} */ line) => `  ${line}`)].join("\n") : lines.join("\n");
  }).join("\n");
}

/** @param {{ successes: { name: string, value: string }[], failures: { name: string, message: string }[] }} result */
export function formatAssignments({ successes, failures }) {
  return [
    ...successes.map(s => `assigned ${s.value} to ${s.name}`),
    ...failures.map(f => `failed for ${f.name}: ${f.message}`)
  ].join("\n");
}

/** @param {string} raw A scorer's JSON response. */
function scorerOutcome(raw) {
  try { return JSON.parse(raw); } catch { return {}; }
}

/**
 * The checks of one test case, for either runner's result shape.
 * @param {any} testCase
 * @returns {{ name: string, pass: boolean, expected?: string, actual?: string, reason?: string }[]}
 */
function testChecks(testCase) {
  if (testCase.testScorerResults) {
    return testCase.testScorerResults.map((/** @type {any} */ scorer) => {
      const outcome = scorerOutcome(scorer.scorerResponse);
      return { name: scorer.scorerName, pass: String(outcome.status).toUpperCase() === "PASS", expected: outcome.expectedValue, actual: outcome.actualValue, reason: outcome.reasoning };
    });
  }
  return (testCase.testResults ?? []).map((/** @type {any} */ r) => ({
    // Latency is a measurement, which sf never counts as a failure.
    name: r.name, pass: r.result === "PASS" || r.name === "output_latency_milliseconds",
    expected: r.expectedValue, actual: r.status === "ERROR" ? r.errorMessage : r.actualValue, reason: r.metricExplainability
  }));
}

/**
 * Agent test results, compact: one line per case, with its failed checks.
 * @param {any} response
 * @param {boolean} [verbose] List every check.
 */
export function formatAgentTest(response, verbose) {
  let passed = 0;
  const lines = [`status: ${response.status}`];
  for (const testCase of response.testCases) {
    const checks = testChecks(testCase);
    // A case that could not run has not passed, whatever its checks say.
    const errored = testCase.status === "ERROR";
    const pass = !errored && checks.length > 0 && checks.every(c => c.pass);
    if (pass) passed++;
    const utterance = testCase.inputs?.utterance;
    lines.push(`#${testCase.testNumber} ${errored ? "ERROR" : pass ? "PASS" : "FAIL"}${utterance ? ` ${utterance}` : ""}`);
    for (const check of checks) {
      if (check.pass && !verbose) continue;
      lines.push(`  ${check.pass ? "pass" : "FAIL"} ${check.name}: expected ${check.expected ?? "-"}, got ${check.actual ?? "-"}${verbose && check.reason ? ` (${check.reason})` : ""}`);
    }
  }
  lines.push(`passed ${passed}/${response.testCases.length}`);
  return lines.join("\n");
}

/**
 * A double-quoted YAML scalar. A JSON string is one, once the characters that
 * JSON leaves raw and YAML rejects or reads as line breaks are escaped.
 * @param {unknown} value
 */
const yamlString = value => JSON.stringify(String(value)).replace(/[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
  c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * A TAP test point description: one line, with no "#" to start a TODO or SKIP
 * directive and no closing "{" to open a subtest. TAP 13 parsers do not all
 * read backslash escapes, so the characters are swapped instead.
 * @param {string} value
 */
const tapDescription = value => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
  .replaceAll("#", "\uff03").replace(/\{(?=\s*$)/, "(");

/**
 * Escaped XML text. Code points XML 1.0 forbids cannot be written even as
 * character references, so they become U+FFFD.
 * @param {unknown} value
 */
const xmlString = value => String(value).replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "\ufffd")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * JUnit or TAP for Agentforce Studio results, which `@salesforce/agents` converts
 * only for Testing Center runs.
 * @param {any} response
 * @param {string} format "junit" or "tap".
 */
export function formatStudioReport(response, format) {
  const cases = response.testCases.map((/** @type {any} */ c) => ({ number: c.testNumber, checks: testChecks(c) }));
  if (format === "tap") {
    let count = 0;
    const lines = cases.flatMap((/** @type {any} */ c) => {
      // A case that no scorer ran on has not passed.
      if (!c.checks.length) return [`not ok ${++count} ${c.number}`, "  ---", "  message: No scorer results", "  ..."];
      return c.checks.flatMap((/** @type {any} */ check) => {
        const line = `${check.pass ? "ok" : "not ok"} ${++count} ${c.number}.${tapDescription(check.name)}`;
        return check.pass ? [line] : [line, "  ---", `  message: ${yamlString(check.reason ?? "Unknown error")}`, `  scorer: ${yamlString(check.name)}`,
          `  actual: ${yamlString(check.actual ?? "")}`, `  expected: ${yamlString(check.expected ?? "")}`, "  ..."];
      });
    });
    return `TAP version 13\n1..${count}\n${lines.join("\n")}`;
  }
  // sf puts <failure> straight under <testsuite>, which CI readers count as no
  // tests at all, so each agent test case is a <testcase> here. One <failure>
  // per failed case keeps readers that count elements in step with the totals.
  const name = "AgentforceStudioTest";
  let failed = 0;
  const testcases = cases.flatMap((/** @type {any} */ c) => {
    const bad = c.checks.filter((/** @type {any} */ check) => !check.pass);
    const open = `    <testcase classname="${name}" name="${xmlString(c.number)}" assertions="${c.checks.length}"`;
    // A case that no scorer ran on has not passed.
    if (c.checks.length && !bad.length) return [`${open}/>`];
    failed++;
    const message = bad.map((/** @type {any} */ check) => `${check.name}: ${check.reason ?? "Unknown error"}`).join("; ") || "No scorer results";
    const type = bad.map((/** @type {any} */ check) => check.name).join(",");
    return [`${open}>`, `      <failure message="${xmlString(message)}"${type ? ` type="${xmlString(type)}"` : ""}/>`, "    </testcase>"];
  });
  const counts = `tests="${cases.length}" failures="${failed}"`;
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${name}" ${counts}>`,
    `  <testsuite name="${name}" ${counts}>`,
    "    <properties>",
    `      <property name="status" value="${xmlString(response.status)}"/>`,
    "    </properties>",
    ...testcases, "  </testsuite>", "</testsuites>"].join("\n");
}

/**
 * sf's exit code for a bulk assignment: 68 when only part of it succeeded.
 * @param {{ successes: unknown[], failures: unknown[] }} result
 */
export const assignmentStatus = ({ successes, failures }) => failures.length ? successes.length ? 68 : 1 : 0;

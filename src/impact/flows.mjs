import { soqlString } from "../sf-util.mjs";
import { dependencyIds, idKey, item, LISTED_ONLY } from "./automation.mjs";
import { FLOW_PHASE, flowEvidence, flowOps } from "./flow.mjs";
import { SAVE_OPS } from "./phases.mjs";
import { processInfo } from "./process.mjs";
import { ENTITY_FIELDS, finish, partial } from "./source.mjs";
import { sameName } from "./target.mjs";

/** @typedef {import("./source.mjs").Source} Source */
/** @typedef {import("./source.mjs").Report} Report */
/** @typedef {import("./source.mjs").Row} Row */
/** @typedef {import("./model.js").Target} Target */
/** @typedef {import("./model.js").Finding} Finding */
/** @typedef {import("./model.js").Evidence} Evidence */
/** @typedef {{row: Row, metadata?: Row}} Flow */

const FLOW_FIELDS = "ApiName, Label, ProcessType, TriggerType, RecordTriggerType, TriggerObjectOrEventId, TriggerObjectOrEventLabel, TriggerOrder, HasAsyncAfterCommitPath, ActiveVersionId, LatestVersionId, IsActive, NamespacePrefix, ManageableState";
const VERSION = /^301[0-9a-z]{12}(?:[0-9a-z]{3})?$/i;
const MANAGED = new Set(["installed", "installedEditable"]);
const versionOf = (/** @type {Row} */ row) => row.IsActive ? row.ActiveVersionId : row.LatestVersionId;

/** @param {Source} source @param {Report} report @param {Row} row @returns {Promise<Flow>} */
async function version(source, report, row) {
  const id = versionOf(row);
  const label = `${row.ProcessType === "Workflow" ? "Process" : "Flow"} ${row.ApiName}`;
  if (!VERSION.test(id) || MANAGED.has(row.ManageableState)) {
    report.notes.push(`${label}: version metadata hidden or unavailable`);
    return { row };
  }
  const result = await partial(report, label, () => source.query(`SELECT Id, Metadata FROM Flow WHERE Id = ${soqlString(id)}`));
  const metadata = result?.records?.[0]?.Metadata;
  if (result && !metadata) (row.NamespacePrefix ? report.notes : report.warnings).push(`${label}: version metadata unavailable`);
  return { row, metadata };
}

/** @param {Source} source @param {boolean} inactive */
export async function readProcesses(source, inactive) {
  /** @type {Report} */
  const report = { warnings: [], notes: [] };
  const activeFilter = inactive ? "" : " AND IsActive = true";
  const rows = await partial(report, "Process Builder list", () => source.list(
    `SELECT ${FLOW_FIELDS} FROM FlowDefinitionView WHERE ProcessType = 'Workflow'${activeFilter}`, false));
  const flows = await finish((rows ?? []).filter(row => inactive || row.IsActive).map(row => version(source, report, row)));
  return { report, flows: flows.map(flow => ({ ...flow, info: flow.metadata && processInfo(flow.metadata) })) };
}

/** @param {Target} target @param {Report} report @param {Awaited<ReturnType<typeof readProcesses>>} processes @returns {Finding[]} */
export function processFindings(target, report, processes) {
  report.warnings.push(...processes.report.warnings);
  report.notes.push(...processes.report.notes);
  return processes.flows.flatMap(({ row, metadata, info }) => {
    if (info?.object && !sameName(info.object, target.object)) return [];
    const ops = info?.ops ?? SAVE_OPS;
    if (info?.object && !info.known) report.warnings.push(`Process ${row.ApiName}: unknown TriggerType ${info.trigger ?? "(missing)"}; showing for inserts and updates`);
    if (metadata && !info?.object) report.warnings.push(`Process ${row.ApiName}: ObjectType unavailable`);
    const entries = metadata && info?.object && target.field
      ? flowEvidence(metadata, target, info.object, { ...info, process: true }).filter(entry => !entry.post).map(entry => entry.evidence)
      : [info?.object ? { ...LISTED_ONLY, confidence: /** @type {const} */ ("confirmed"), via: ["process-metadata"] }
        : { ...LISTED_ONLY, detail: "trigger object unverified" }];
    return entries.map(evidence => ({ phase: "processes", ops, metadataId: versionOf(row),
      item: { ...item("Process", row.ApiName, Boolean(row.IsActive), row.NamespacePrefix, evidence), label: row.Label } }));
  });
}

/** @param {Source} source @param {Report} report @param {Set<string>} ids */
async function candidateDefinitions(source, report, ids) {
  const versions = [...ids];
  /** @type {Promise<Row[] | undefined>[]} */
  const reads = [];
  for (let i = 0; i < versions.length; i += 100) {
    const batch = versions.slice(i, i + 100).map(soqlString).join(", ");
    for (const field of ["ActiveVersionId", "LatestVersionId"]) {
      reads.push(partial(report, "Flow dependency definitions", () => source.list(
        `SELECT DurableId, ${FLOW_FIELDS} FROM FlowDefinitionView WHERE ${field} IN (${batch})`, false)));
    }
  }
  const rows = (await finish(reads)).flatMap(rows => rows ?? []);
  return [...new Map(rows.map(row => [row.DurableId ?? JSON.stringify([row.NamespacePrefix ?? null, row.ApiName]), row])).values()];
}

/**
 * A delete flow on a master-detail child can write the parent's field without
 * a dependency row. Resolve this narrow set through the cached parent describe.
 * @param {Source} source @param {Report} report @param {Row[]} relationships
 */
async function childDeleteDefinitions(source, report, relationships) {
  const children = [...new Set(relationships.filter(row => row.cascadeDelete && row.childSObject?.endsWith("__c")
    && !row.deprecatedAndHidden).map(row => row.childSObject))];
  if (!children.length) return [];
  const entities = await finish(children.map(child => partial(report, `EntityDefinition ${child}`, () => source.list(
    `SELECT ${ENTITY_FIELDS} FROM EntityDefinition WHERE QualifiedApiName = ${soqlString(child)}`))));
  const ids = entities.flatMap(rows => (rows ?? []).map(row => soqlString(row.DurableId)));
  if (!ids.length) return [];
  return (await partial(report, "Related child before-delete flows", () => source.list(
    `SELECT DurableId, ${FLOW_FIELDS} FROM FlowDefinitionView WHERE TriggerObjectOrEventId IN (${ids.join(", ")}) AND TriggerType = 'RecordBeforeDelete'`, false))) ?? [];
}

/** @param {Source} source @param {Report} report @param {Target} target @param {Row} entity @param {boolean} inactive @param {Promise<Row[]>} dependencies @param {Promise<Row[]>} children */
export async function recordFlows(source, report, target, entity, inactive, dependencies, children) {
  const local = partial(report, `FlowDefinitionView ${target.object}`, () => source.list(
    `SELECT DurableId, ${FLOW_FIELDS} FROM FlowDefinitionView WHERE TriggerObjectOrEventId = ${soqlString(entity.DurableId)}`, false));
  const related = target.custom ? children.then(relationships => childDeleteDefinitions(source, report, relationships)) : Promise.resolve([]);
  const selected = await Promise.allSettled([local, dependencies, related]);
  const [localResult, dependencyResult, relatedResult] = selected;
  if (localResult.status === "rejected") throw localResult.reason;
  if (dependencyResult.status === "rejected") throw dependencyResult.reason;
  if (relatedResult.status === "rejected") throw relatedResult.reason;

  const rows = localResult.value ?? [];
  const ids = dependencyIds(dependencyResult.value, "Flow");
  const localVersions = new Set(rows.flatMap(row => [idKey(row.ActiveVersionId), idKey(row.LatestVersionId)]));
  const unmatched = new Set(dependencyResult.value.filter(row => row.MetadataComponentType === "Flow" && !localVersions.has(idKey(row.MetadataComponentId)))
    .map(row => row.MetadataComponentId).filter(id => VERSION.test(id)));
  const candidates = unmatched.size ? await candidateDefinitions(source, report, unmatched) : [];
  /** @type {{name: string, namespace: string | null, id?: string}[]} */
  const agentforceFlows = [];
  // Non-record-triggered flows can still be field dependencies and action targets.
  for (const row of [...rows, ...candidates]) {
    if (!FLOW_PHASE.has(row.TriggerType) && row.ProcessType !== "Workflow" && (inactive || row.IsActive) && ids.has(idKey(versionOf(row)))) {
      agentforceFlows.push({ name: row.ApiName, namespace: row.NamespacePrefix ?? null, id: row.DurableId });
    }
  }
  const eligible = new Map([...rows, ...relatedResult.value, ...candidates].filter(row =>
    FLOW_PHASE.has(row.TriggerType) && (inactive || row.IsActive) &&
    (rows.includes(row) || relatedResult.value.includes(row) || ids.has(idKey(versionOf(row)))))
    .map(row => [idKey(versionOf(row)) ?? row.ApiName, row]));
  /** @type {Map<string, string>} */
  const sourceObjects = new Map();
  for (const row of rows) sourceObjects.set(row.TriggerObjectOrEventId ?? entity.DurableId, target.object);

  const versions = await finish([...eligible.values()].map(row => version(source, report, row)));
  /** @type {Finding[]} */
  const findings = versions.flatMap(({ row, metadata }) => {
    const phase = FLOW_PHASE.get(row.TriggerType);
    const ops = flowOps(row.RecordTriggerType, row.TriggerType);
    const sourceObject = metadata?.start?.object ?? sourceObjects.get(row.TriggerObjectOrEventId) ??
      (row.TriggerObjectOrEventId === entity.DurableId ? target.object : undefined);
    const local = sameName(sourceObject, target.object);
    /** @type {{evidence: Evidence, post: boolean}[]} */
    const findings = metadata && sourceObject ? flowEvidence(metadata, target, sourceObject) : [];
    if (!metadata || !sourceObject) {
      if (metadata) report.warnings.push(`Flow ${row.ApiName}: trigger object unavailable`);
      findings.push({ evidence: { ...LISTED_ONLY, detail: "version metadata or trigger object unavailable" }, post: false });
    } else if (!target.field && local) {
      findings.push({ evidence: { access: "reference", confidence: "confirmed", via: ["flow-definition"] }, post: false });
    } else if (!findings.length && ids.has(idKey(versionOf(row)))) {
      findings.push({ evidence: { access: "reference", confidence: "confirmed", via: ["dependency-api"] }, post: false });
    }

    if (findings.length) agentforceFlows.push({ name: row.ApiName, namespace: row.NamespacePrefix ?? null, id: row.DurableId });
    if (findings.length && row.HasAsyncAfterCommitPath && !findings.some(entry => entry.post)) {
      findings.push({ evidence: { access: "reference", confidence: findings[0].evidence.confidence,
        via: findings[0].evidence.via.includes("listed-only") ? ["listed-only"] : ["flow-definition"], detail: "async path; field access unverified" }, post: true });
    }
    return findings.map(({ evidence, post }) => {
      const order = row.TriggerOrder ?? metadata?.triggerOrder;
      const detail = [!local && sourceObject ? `trigger object ${sourceObject}` : "",
        post && row.HasAsyncAfterCommitPath ? "async or scheduled path" : "", evidence.detail].filter(Boolean).join("; ");
      return {
        phase: post ? "post-commit" : phase, ops, metadataId: versionOf(row),
        item: { ...item("Flow", row.ApiName, Boolean(row.IsActive), row.NamespacePrefix, { ...evidence, detail }), label: row.Label,
          order: order == null ? undefined : Number(order) }
      };
    });
  });
  return { findings, agentforceFlows };
}

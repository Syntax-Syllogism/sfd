import { asArray } from "../format.mjs";
import { formulaTokens } from "./formula.mjs";
import { sameName } from "./target.mjs";

/** @typedef {import("./model.js").Dml} Dml */
/** @typedef {import("./model.js").Target} Target */
/** @typedef {import("./model.js").Evidence} Evidence */
/** @typedef {Record<string, any>} Metadata Raw Salesforce Flow metadata. */

export const FLOW_PHASE = new Map([
  ["RecordBeforeSave", "before-save-flows"],
  ["RecordAfterSave", "after-save-flows"],
  ["RecordBeforeDelete", "before-delete-flows"]
]);

/** @param {string} name @param {string} [trigger] @returns {Dml[]} */
export function flowOps(name, trigger) {
  if (trigger === "RecordBeforeDelete" || name === "Delete") return ["delete"];
  if (name === "Create") return ["insert"];
  if (name === "Update") return ["update"];
  return ["insert", "update"];
}

/** @param {Metadata} node */
function destinations(node) {
  return [node.connector, node.defaultConnector, node.faultConnector, node.nextValueConnector,
    node.noMoreValuesConnector, ...asArray(node.rules).map(rule => rule.connector)]
    .map(connector => connector?.targetReference).filter(Boolean);
}

/** @param {Map<string, Metadata>} nodes @param {string[]} roots */
function reachable(nodes, roots) {
  const seen = new Set();
  while (roots.length) {
    const name = roots.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const node = nodes.get(name);
    if (node) roots.push(...destinations(node));
  }
  return seen;
}

/**
 * @param {Metadata} metadata
 * @param {Target} target
 * @param {string} sourceObject
 * @param {{current: string, prior: string, process?: boolean}} [variables]
 */
export function flowEvidence(metadata, target, sourceObject, variables = { current: "$Record", prior: "$Record__Prior" }) {
  const { current, prior, process } = variables;
  const field = target.field;
  const local = sameName(target.object, sourceObject);
  const isRecord = (/** @type {string} */ token) => sameName(token, `${current}.${field}`) || sameName(token, `${prior}.${field}`);
  // Formula tokens omit the leading '$'. Formula, decision and filter values
  // can also contain a merge reference surrounded by {! … }.
  const readsFormula = (/** @type {string} */ expression) => local && field && formulaTokens(expression)
    .some(token => isRecord(token) || isRecord(`$${token}`));
  const via = process ? "process-metadata" : "flow-metadata";
  const readsText = (/** @type {unknown} */ value) => readsFormula(JSON.stringify(value).replaceAll('"', ' '));
  /** @type {{evidence: Evidence, post: boolean}[]} */
  const findings = [];
  /** @param {Evidence["access"]} access @param {string} detail @param {boolean} post @param {Evidence["confidence"]} [confidence] */
  function add(access, detail, post, confidence = "confirmed") {
    const existing = findings.find(row => row.post === post && row.evidence.access === access);
    const evidence = { access, detail, confidence, via: [via] };
    if (!existing) findings.push({ evidence, post });
    else if (existing.evidence.confidence === "possible" && confidence === "confirmed") existing.evidence = evidence;
  }

  const elements = Object.entries(metadata).flatMap(([kind, value]) => {
    if (["start", "processMetadataValues", "variables"].includes(kind) || (process && kind === "actionCalls")) return [];
    return asArray(value).filter(node => node?.name && typeof node === "object").map(node => ({ kind, node }));
  });
  const nodes = new Map(elements.map(({ node }) => [node.name, node]));
  // Actions can connect an async path to a field operation without themselves
  // contributing Process Builder evidence.
  for (const node of asArray(metadata.actionCalls)) if (node.name) nodes.set(node.name, node);
  const start = metadata.start ?? {};
  const paths = asArray(start.scheduledPaths);
  if (local && field && (asArray(start.filters).some(filter => sameName(filter.field, field)) || readsFormula(start.filterFormula ?? ""))) {
    add("read", "entry condition", false);
  }
  const sync = reachable(nodes, [...destinations(start), ...asArray(metadata.startElementReference)]);
  const scheduled = reachable(nodes, paths.flatMap(destinations));
  if (!field) {
    if (local && paths.length) add("reference", "scheduled or async path", true);
    return findings;
  }

  for (const { kind, node } of elements) {
    /** @type {boolean[]} */
    const locations = scheduled.has(node.name) ? (sync.has(node.name) ? [false, true] : [true]) : [false];
    if (kind === "formulas") {
      // Formula resources do not have connectors. Use the location of nodes
      // that reference the resource, falling back to the flow itself.
      const users = elements.filter(entry => entry.kind !== "formulas" && JSON.stringify(entry.node).includes(JSON.stringify(node.name)));
      if (users.length && users.every(entry => scheduled.has(entry.node.name) && !sync.has(entry.node.name))) locations.splice(0, 1, true);
      else if (users.some(entry => scheduled.has(entry.node.name))) locations.push(true);
    }
    for (const post of locations) {
      if (local && field && kind === "assignments") {
        const assignments = asArray(node.assignmentItems);
        if (assignments.some(item => sameName(item.assignToReference, `${current}.${field}`))) add("write", `assignment ${current}.${field}`, post);
        if (assignments.some(item => isRecord(item.value?.elementReference))) add("read", `assignment value ${node.name}`, post);
        else if (assignments.some(({ assignToReference, ...input }) => readsText(input))) add("read", `text match in ${node.name}`, post, "possible");
        continue;
      }
      if (kind === "recordUpdates" || kind === "recordCreates") {
        const object = node.object ?? (sameName(node.inputReference, current) ? sourceObject : undefined);
        const filters = asArray(node.filters);
        const direct = sameName(node.inputReference, current) ||
          Boolean(process && local && sameName(object, sourceObject) && filters.some(filter =>
            sameName(filter.field, "Id") && sameName(filter.operator, "EqualTo") && sameName(filter.value?.elementReference, `${current}.Id`)));
        for (const assignment of asArray(node.inputAssignments)) {
          if (sameName(object, target.object) && (!field || sameName(assignment.field, field))) {
            const destination = direct ? "triggering record" : local ? "other records" : `${object}.${assignment.field}`;
            add("write", `write (${destination})`, post);
          }
          if (local && field && isRecord(assignment.value?.elementReference)) add("read", `input value ${node.name}`, post);
        }
        if (field && filters.some(filter => (sameName(object, target.object) && sameName(filter.field, field)) ||
          (local && isRecord(filter.value?.elementReference)))) add("read", `record filter ${node.name}`, post);
        if (readsText(node)) add("read", `text match in ${node.name}`, post, "possible");
        continue;
      }
      if (!local || !field) continue;
      if (kind === "decisions" && asArray(node.rules).some(rule => asArray(rule.conditions)
        .some(condition => isRecord(condition.leftValueReference) || isRecord(condition.rightValue?.elementReference)))) {
        add("read", `decision ${node.label ?? node.name}`, post);
      } else if (kind === "formulas" && readsFormula(node.expression ?? "")) {
        add("read", `formula ${node.name}`, post);
      } else if (kind !== "formulas" && readsText(node)) {
        add("read", `text match in ${node.name}`, post, "possible");
      }
    }
  }
  if (local && field && readsText(start) && !findings.some(row => !row.post && row.evidence.access === "read")) {
    add("read", "start metadata text match", false, "possible");
  }
  return findings;
}

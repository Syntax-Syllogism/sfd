import { idKey } from "./automation.mjs";
import { to18 } from "./target.mjs";

/** @typedef {import("./source.mjs").Row} Row */
/** @typedef {import("./model.js").GraphComponent} Component */
/** @typedef {import("./model.js").GraphFormat} GraphFormat */
/** @typedef {import("./model.js").ImpactGraph} ImpactGraph */
/** @typedef {import("./model.js").Finding} Finding */

/** @param {unknown} value @returns {value is GraphFormat} */
export function isGraphFormat(value) {
  return value === "mermaid" || value === "dot";
}

/** @param {string | undefined} id */
function salesforceId(id) {
  return id && /^[0-9a-z]{15}(?:[0-9a-z]{3})?$/i.test(id) ? to18(idKey(id)) : undefined;
}

/** @param {Row} row @param {"" | "Ref"} [prefix] @returns {Component} */
export function dependencyComponent(row, prefix = "") {
  return {
    metadataId: row[`${prefix}MetadataComponentId`],
    type: row[`${prefix}MetadataComponentType`],
    name: row[`${prefix}MetadataComponentName`],
    namespace: row[`${prefix}MetadataComponentNamespace`] || null
  };
}

/** @param {Finding} finding @returns {Component} */
function findingComponent({ item, metadataId }) {
  return { type: item.type, name: item.name, namespace: item.namespace, metadataId };
}

/** @param {Finding[]} findings @param {Row[]} rows */
export function graphSeeds(findings, rows) {
  const ids = [...findings.map(finding => finding.metadataId), ...rows.map(row => dependencyComponent(row).metadataId)]
    .map(salesforceId);
  return { ids: [...new Set(ids.filter(id => id !== undefined))].sort(), missingIds: ids.includes(undefined) };
}

/** @param {Component} component */
function componentKey({ metadataId, type, namespace, name }) {
  return salesforceId(metadataId) ?? JSON.stringify([type, namespace || "", name]);
}

/** @param {[string, unknown]} left @param {[string, unknown]} right */
const byKey = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {import("./model.js").Target} target
 * @param {string | undefined} targetId
 * @param {Finding[]} findings
 * @param {{ rows: Row[], coverage: string }} direct
 * @param {{ rows: Row[], truncated: boolean, unavailable: boolean, missingIds: boolean }} second
 * @param {import("./model.js").Dml | "all"} op
 * @returns {ImpactGraph}
 */
export function buildGraph(target, targetId, findings, direct, second, op) {
  const targetKey = salesforceId(targetId);
  const targetLabel = target.field ? `${target.object}.${target.field}` : target.object;
  /** @type {Map<string, {id: string, label: string, priority: number, metadataId?: string}>} */
  const nodes = new Map();
  /** @type {Map<string, ImpactGraph["edges"][number]>} */
  const edges = new Map();
  /** @type {Map<string, string>} */
  const seeds = new Map();

  /** @param {Component} component @param {number} priority */
  function addNode(component, priority) {
    const key = componentKey(component);
    if (key === targetKey) return "target";
    const existing = nodes.get(key);
    const name = component.name || component.metadataId;
    const label = `${component.type}: ${component.namespace ? `${component.namespace}.` : ""}${name}`;
    if (existing && (existing.priority > priority || (existing.priority === priority && existing.label <= label))) return existing.id;
    const metadataId = salesforceId(component.metadataId);
    const id = metadataId ? `n_${metadataId}` : `name_${Buffer.from(key).toString("hex")}`;
    nodes.set(key, { id, label, priority, metadataId });
    return id;
  }

  /** @param {string} from @param {string} to @param {string} label */
  function addEdge(from, to, label) {
    edges.set(JSON.stringify([from, to, label]), { from, to, label });
  }

  /** @param {Component} component @param {number} priority */
  function addSeed(component, priority) {
    const id = addNode(component, priority);
    seeds.set(componentKey(component), id);
    return id;
  }

  for (const row of direct.rows) {
    const evidence = target.custom ? "Dependency API" : "Dependency API (possible, object-level)";
    addEdge(addSeed(dependencyComponent(row), 1), "target", evidence);
  }
  const secondHopReferences = new Set(second.rows.map(row => componentKey(dependencyComponent(row, "Ref"))));
  for (const finding of findings) {
    const component = findingComponent(finding);
    const includePhase = op === "all" || finding.ops.includes(op);
    if (!includePhase && !secondHopReferences.has(componentKey(component))) continue;
    const id = addSeed(component, 2);
    if (includePhase) {
      const { confidence, via, access } = finding.item;
      addEdge(id, "target", `${finding.phase} (${access}, ${confidence}; ${[...via].sort().join(", ")})`);
    }
  }
  for (const row of second.rows) {
    const referenced = seeds.get(componentKey(dependencyComponent(row, "Ref")));
    if (referenced) addEdge(addNode(dependencyComponent(row), 0), referenced, "Dependency API");
  }

  const labelCounts = new Map();
  for (const { label } of nodes.values()) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  const graphNodes = [...nodes.entries()].sort(byKey).map(([, { id, label, metadataId }]) => ({
    id, label: labelCounts.get(label) > 1 && metadataId ? `${label} [${metadataId}]` : label
  }));
  const hopTwo = [
    second.truncated && "truncated",
    second.unavailable && "one or more queries unavailable",
    second.missingIds && "some components have no queryable ID"
  ].filter(Boolean);
  return {
    nodes: [{ id: "target", label: targetLabel }, ...graphNodes],
    edges: [...edges.entries()].sort(byKey).map(([, edge]) => edge),
    coverage: [`Dependency API hop 1: ${direct.coverage}`,
      `Dependency API hop 2: ${hopTwo.join(", ") || "within query limits"}`,
      "Coverage is partial (see sfd help impact)"]
  };
}

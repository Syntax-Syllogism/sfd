import { soqlString } from "../sf-util.mjs";
import { idKey } from "./automation.mjs";
import { finish, partial } from "./source.mjs";

/** @typedef {import("./source.mjs").Source} Source */
/** @typedef {import("./source.mjs").Report} Report */
/** @typedef {import("./source.mjs").Row} Row */
/** @typedef {import("./model.js").AgentforceAction} Action */
/** @typedef {import("./model.js").Collection["coverage"]["agentforce"]} Coverage */
/** @typedef {{name: string, namespace: string | null, id?: string}} Component */

const FUNCTIONS = "GenAiFunctionDefinition";
const TARGET_TYPES = "('apex', 'flow')";
const ACTION_LIMIT = 2000;
const BATCH_SIZE = 200;

/** @param {unknown} error */
function unsupported(error) {
  if (!error || typeof error !== "object") return false;
  const { errorCode, name } = /** @type {{errorCode?: string, name?: string}} */ (error);
  return ["INVALID_TYPE", "NOT_FOUND"].includes(errorCode ?? name ?? "");
}

/** @param {Source} source @param {Report} report @param {string} type @param {string} fields @param {string} key @param {string[]} ids */
async function byIds(source, report, type, fields, key, ids) {
  const unique = [...new Map(ids.map(id => [idKey(id), id])).values()];
  const reads = [];
  for (let offset = 0; offset < unique.length; offset += BATCH_SIZE) {
    const batch = unique.slice(offset, offset + BATCH_SIZE).map(soqlString).join(", ");
    reads.push(partial(report, type, () => source.list(`SELECT ${fields} FROM ${type} WHERE ${key} IN (${batch})`)));
  }
  return (await finish(reads)).flatMap(rows => rows ?? []);
}

/** @param {Action["targetType"]} type @param {Component} component */
function componentKey(type, { name, namespace }) {
  const prefix = namespace?.toLowerCase() ?? "";
  const normalized = name.toLowerCase();
  const bare = type === "flow" && prefix && normalized.startsWith(`${prefix}__`) ? normalized.slice(prefix.length + 2) : normalized;
  return JSON.stringify([prefix, bare]);
}

/** @param {string} name @param {string | null | undefined} namespace */
function qualified(name, namespace) {
  return namespace && !name.toLowerCase().startsWith(`${namespace.toLowerCase()}__`) ? `${namespace}.${name}` : name;
}

/** @param {Source} source @param {Report} report @param {Action["targetType"]} type @param {Row[]} actions @param {Component[]} components */
async function matchTargets(source, report, type, actions, components) {
  if (!components.length) return [];
  const candidates = actions.filter(row => row.InvocationTargetType === type);
  const names = new Set(components.map(component => componentKey(type, component)));
  const ids = new Set(components.flatMap(({ id }) => id ? [idKey(id)] : []));
  const [object, nameField] = type === "apex" ? ["ApexClass", "Name"] : ["FlowDefinition", "DeveloperName"];
  const targets = await byIds(source, report, object, `Id, ${nameField}, NamespacePrefix`, "Id",
    candidates.map(row => row.InvocationTarget).filter(Boolean));
  const resolved = new Map(targets.map(row => [idKey(row.Id), row]));
  const missing = new Set(candidates.map(row => idKey(row.InvocationTarget)).filter(id => ids.has(id) && !resolved.has(id)));
  if (missing.size) report.warnings.push(`Agentforce ${object} targets unavailable: ${missing.size}`);
  return candidates.flatMap(row => {
    const target = resolved.get(idKey(row.InvocationTarget));
    if (!target || !names.has(componentKey(type, { name: target[nameField], namespace: target.NamespacePrefix }))) return [];
    /** @type {Action} */
    const action = {
      action: row.DeveloperName, label: row.MasterLabel ?? row.DeveloperName, namespace: row.NamespacePrefix ?? null,
      targetType: type, target: qualified(target[nameField], target.NamespacePrefix), topics: [], via: ["genai-function-definition"]
    };
    return [{ id: /** @type {string} */ (row.Id), action }];
  });
}

/** @param {Source} source @param {Report} report @param {{id: string, action: Action}[]} matches */
async function addTopics(source, report, matches) {
  const links = await byIds(source, report, "GenAiPluginFunctionDef", "PluginId, Function", "Function", matches.map(match => match.id));
  const topics = await byIds(source, report, "GenAiPluginDefinition", "Id, DeveloperName, MasterLabel, PluginType, NamespacePrefix",
    "Id", links.map(row => row.PluginId).filter(Boolean));
  const topicNames = new Map(topics.map(row => [idKey(row.Id), qualified(row.DeveloperName, row.NamespacePrefix)]));
  const actions = new Map(matches.map(match => [idKey(match.id), match.action]));
  const missing = new Set();
  for (const link of links) {
    const action = actions.get(idKey(link.Function));
    const topic = topicNames.get(idKey(link.PluginId));
    if (!topic) missing.add(link.PluginId);
    if (action && topic && !action.topics.includes(topic)) action.topics.push(topic);
  }
  if (missing.size) report.warnings.push(`Agentforce topic names unavailable: ${missing.size}`);
  for (const { action } of matches) {
    if (!action.topics.length) continue;
    action.topics.sort((a, b) => a.localeCompare(b));
    action.via.push("genai-plugin-function-def");
  }
}

/** @param {Source} source @param {Report} report @param {Component[]} apex @param {Component[]} flows @returns {Promise<{actions: Action[], coverage: Coverage}>} */
export async function agentforceActions(source, report, apex, flows) {
  if (!apex.length && !flows.length) return { actions: [], coverage: "skipped" };
  const warnings = report.warnings.length;
  const page = await partial(report, FUNCTIONS, async () => {
    try {
      return await source.query(`SELECT Id, DeveloperName, MasterLabel, NamespacePrefix, InvocationTargetType, InvocationTarget, ManageableState FROM ${FUNCTIONS} WHERE InvocationTargetType IN ${TARGET_TYPES} LIMIT ${ACTION_LIMIT}`);
    } catch (error) {
      if (unsupported(error)) return null;
      throw error;
    }
  });
  if (page === null) return { actions: [], coverage: "unavailable" };
  if (!page) return { actions: [], coverage: "partial" };

  const rows = page.records ?? [];
  const truncated = rows.length >= ACTION_LIMIT || page.done === false || Boolean(page.nextRecordsUrl);
  const matches = (await finish([
    matchTargets(source, report, "apex", rows, apex),
    matchTargets(source, report, "flow", rows, flows)
  ])).flat();
  await addTopics(source, report, matches);
  const excluded = await partial(report, "Agentforce action type count", () => source.query(
    `SELECT COUNT(Id) total FROM ${FUNCTIONS} WHERE InvocationTargetType NOT IN ${TARGET_TYPES}`));
  const count = excluded?.records?.[0]?.total ?? 0;
  if (count) report.notes.push(`Agentforce actions with invocation types outside Apex and Flow: ${count}`);

  const actions = matches.map(({ action }) => action).sort((a, b) =>
    a.action.localeCompare(b.action) || (a.namespace ?? "").localeCompare(b.namespace ?? ""));
  return { actions, coverage: truncated ? "truncated" : report.warnings.length > warnings ? "partial" : "ok" };
}

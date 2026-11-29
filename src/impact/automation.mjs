import { asArray } from "../format.mjs";
import { soqlString } from "../sf-util.mjs";
import { formulaReferences, triggerAccess } from "./formula.mjs";
import { ALL_OPS, SAVE_OPS } from "./phases.mjs";
import { finish, partial } from "./source.mjs";
import { sameName, to18 } from "./target.mjs";

/** @typedef {import("./source.mjs").Source} Source */
/** @typedef {import("./source.mjs").Report} Report */
/** @typedef {import("./source.mjs").Row} Row */
/** @typedef {import("./model.js").Target} Target */
/** @typedef {import("./model.js").Finding} Finding */
/** @typedef {import("./model.js").Item} Item */
/** @typedef {import("./model.js").Evidence} Evidence */
/** @typedef {import("./model.js").Dml} Dml */

export const LISTED_ONLY = /** @type {Evidence} */ ({ access: "reference", confidence: "possible", via: ["listed-only"] });

/** @param {string} type @param {string} name @param {boolean} active @param {string | null} namespace @param {Evidence} evidence @returns {Item} */
export const item = (type, name, active, namespace, evidence) => ({ type, name, active, namespace: namespace ?? null, ...evidence });

/** @param {string} name @param {string | null} namespace */
function qualified(name, namespace) {
  return namespace && !name.startsWith(`${namespace}__`) ? `${namespace}__${name}` : name;
}

/** @param {string} id */
export function idKey(id) {
  // Tooling surfaces can return either length, with the same case in the first 15.
  return id?.slice(0, 15);
}

const COMPONENT_FIELDS = "MetadataComponentId, MetadataComponentName, MetadataComponentType, MetadataComponentNamespace";
const REFERENCED_FIELDS = COMPONENT_FIELDS.split(", ").map(field => `Ref${field}`).join(", ");
const BUNDLE_TYPES = ["LightningComponentBundle", "AuraDefinitionBundle"];
const GRAPH_TYPES = ["ApexClass", "ApexTrigger", "Flow", ...BUNDLE_TYPES];

/** @param {Source} source @param {Report} report @param {string} where @param {boolean} [includeReferenced] */
async function dependencyPage(source, report, where, includeReferenced = false) {
  const fields = includeReferenced ? `${COMPONENT_FIELDS}, ${REFERENCED_FIELDS}` : COMPONENT_FIELDS;
  const result = await partial(report, "MetadataComponentDependency", () => source.query(
    `SELECT ${fields} FROM MetadataComponentDependency WHERE ${where}`));
  if (!result) return { rows: [], truncated: false, unavailable: true };
  const rows = result.records ?? [];
  const truncated = rows.length >= 2000 || result.done === false || Boolean(result.nextRecordsUrl);
  return { rows, truncated, unavailable: false };
}

/** @param {Source} source @param {Report} report @param {Target} target @param {Row} entity @param {string} [fieldId] */
export async function dependencies(source, report, target, entity, fieldId) {
  if (!target.field) return { rows: [], truncated: false, coverage: "object target", apexUnavailable: false };
  const id = fieldId ? to18(fieldId) : entity.DurableId;
  const where = `RefMetadataComponentId = ${soqlString(id)}`;
  const reads = [dependencyPage(source, report, where)];
  if (fieldId) {
    // Salesforce can omit LWC rows unless the query filters by component type.
    const types = BUNDLE_TYPES.map(soqlString).join(", ");
    reads.push(dependencyPage(source, report, `${where} AND MetadataComponentType IN (${types})`));
  }
  const pages = await finish(reads);
  const [general] = pages;
  const truncated = pages.some(page => page.truncated);
  const coverageNotes = [];
  if (pages.every(page => page.unavailable)) coverageNotes.push("unavailable");
  else if (pages.some(page => page.unavailable)) coverageNotes.push("partial (one query unavailable)");
  else if (!fieldId) coverageNotes.push("object-level (standard field)");
  if (truncated) coverageNotes.push("truncated");
  const components = new Map();
  for (const row of pages.flatMap(page => page.rows)) {
    if (!fieldId && row.MetadataComponentType !== "ApexClass") continue;
    const key = idKey(row.MetadataComponentId) ?? row;
    if (!components.has(key)) components.set(key, row);
  }
  return { rows: [...components.values()], truncated, coverage: coverageNotes.join("; ") || "ok", apexUnavailable: general.unavailable };
}

/** @param {Source} source @param {Report} report @param {string[]} ids Sorted, unique Salesforce IDs. */
export async function secondHopDependencies(source, report, ids) {
  const chunkSize = 200;
  const maxIds = 5 * chunkSize;
  const types = GRAPH_TYPES.map(soqlString).join(", ");
  const reads = [];
  for (let offset = 0; offset < Math.min(ids.length, maxIds); offset += chunkSize) {
    const chunk = ids.slice(offset, offset + chunkSize).map(soqlString).join(", ");
    reads.push(dependencyPage(source, report,
      `RefMetadataComponentId IN (${chunk}) AND MetadataComponentType IN (${types})`, true));
  }
  const pages = await finish(reads);
  return {
    rows: pages.flatMap(page => page.rows),
    truncated: ids.length > maxIds || pages.some(page => page.truncated),
    unavailable: pages.some(page => page.unavailable)
  };
}

/** @param {Row[]} rows @param {string} type */
export function dependencyIds(rows, type) {
  return new Set(rows.filter(row => row.MetadataComponentType === type).map(row => idKey(row.MetadataComponentId)));
}

const TRIGGER_PHASES = [
  { phase: "before-triggers", usage: [["insert", "UsageBeforeInsert"], ["update", "UsageBeforeUpdate"]] },
  { phase: "after-triggers", usage: [["insert", "UsageAfterInsert"], ["update", "UsageAfterUpdate"]] },
  { phase: "before-delete-triggers", usage: [["delete", "UsageBeforeDelete"]] },
  { phase: "after-delete-triggers", usage: [["delete", "UsageAfterDelete"]] }
];

/** @param {Source} source @param {Report} report @param {Target} target @param {boolean} inactive @param {Promise<Row[]>} dependencies @returns {Promise<Finding[]>} */
export async function triggers(source, report, target, inactive, dependencies) {
  const rows = await partial(report, `ApexTrigger ${target.object}`, () => source.list(
    `SELECT Id, Name, Status, NamespacePrefix, ManageableState, UsageBeforeInsert, UsageAfterInsert, UsageBeforeUpdate, UsageAfterUpdate, UsageBeforeDelete, UsageAfterDelete, UsageAfterUndelete, LengthWithoutComments, Body FROM ApexTrigger WHERE TableEnumOrId = ${soqlString(target.object)}`));
  const ids = dependencyIds(await dependencies, "ApexTrigger");
  return (rows ?? []).flatMap(row => {
    const active = row.Status === "Active";
    if (!inactive && !active) return [];
    const hidden = row.Body === "(hidden)" || row.LengthWithoutComments === -1 || (row.NamespacePrefix && !row.Body);
    /** @type {Evidence} */
    let evidence = { access: "reference", confidence: "confirmed", via: ["trigger-usage"] };
    if (target.field) {
      if (ids.has(idKey(row.Id))) evidence = { ...evidence, via: ["dependency-api"] };
      else if (hidden) evidence = { access: "reference", confidence: "possible", via: ["managed-no-body"], detail: "body hidden" };
      else {
        const access = triggerAccess(row.Body ?? "", target.field);
        if (!access) return [];
        evidence = { access, confidence: "possible", via: ["trigger-body-match"], detail: "body match" };
      }
    }
    if (hidden) report.notes.push(`ApexTrigger ${row.Name}: body hidden`);
    return TRIGGER_PHASES.flatMap(({ phase, usage }) => {
      const ops = /** @type {Dml[]} */ (usage.filter(([, flag]) => row[flag]).map(([op]) => op));
      return ops.length ? [{ phase, ops, metadataId: row.Id, item: item("ApexTrigger", row.Name, active, row.NamespacePrefix, evidence) }] : [];
    });
  });
}

/** @param {Source} source @param {Report} report @param {Target} target @param {boolean} inactive @returns {Promise<Finding[]>} */
export async function rules(source, report, target, inactive) {
  const rows = (await partial(report, `ValidationRule ${target.object}`, () => source.list(
    `SELECT Id, ValidationName, Active, ErrorMessage, ErrorDisplayField, Description, NamespacePrefix FROM ValidationRule WHERE EntityDefinition.QualifiedApiName = ${soqlString(target.object)}`)) ?? [])
    .filter(row => inactive || row.Active);
  const names = rows.map(row => `${target.object}.${qualified(row.ValidationName, row.NamespacePrefix)}`);
  const metadata = target.field ? await source.metadata("ValidationRule", names, report) : new Map();
  return rows.flatMap((row, index) => {
    const formula = metadata.get(names[index].toLowerCase())?.errorConditionFormula;
    /** @type {Evidence} */
    let evidence = { access: target.field ? "read" : "reference", confidence: "confirmed", via: [target.field ? "vr-formula" : "validation-rule-list"] };
    if (target.field && !formula) {
      const message = `ValidationRule ${names[index]}: formula unavailable`;
      (row.NamespacePrefix ? report.notes : report.warnings).push(message);
      evidence = LISTED_ONLY;
    } else if (target.field && !formulaReferences(formula, target.field)) return [];
    const message = row.ErrorMessage?.slice(0, 120);
    return [{ phase: "validation", ops: SAVE_OPS, metadataId: row.Id, item: item("ValidationRule", row.ValidationName, Boolean(row.Active), row.NamespacePrefix,
      { ...evidence, detail: [evidence === LISTED_ONLY ? "formula unavailable" : "", message ? JSON.stringify(message) : ""].filter(Boolean).join("; ") }) }];
  });
}

/** @param {Row[]} rows @param {Row[]} described */
function parentsOf(rows, described) {
  /** @type {Map<string, Set<string>>} */
  const parents = new Map();
  for (const row of rows) {
    const master = row.DataType?.startsWith("Master-Detail(");
    const standard = row.DataType?.startsWith("Lookup(") && !row.QualifiedApiName.endsWith("__c") &&
      described.some(field => sameName(field.name, row.QualifiedApiName) && field.relationshipOrder != null);
    if (!master && !standard) continue;
    const parent = row.ReferenceTo?.referenceTo?.[0];
    if (!parent) continue;
    if (!parents.has(parent)) parents.set(parent, new Set());
    parents.get(parent).add(row.QualifiedApiName);
  }
  return parents;
}

/** @param {Source} source @param {Report} report @param {Target} target @param {Row[]} rows @param {Row[]} described @returns {Promise<Finding[]>} */
export async function rollups(source, report, target, rows, described) {
  const parents = parentsOf(rows, described);
  const results = await finish([...parents].map(async ([parent, keys]) => {
    const fields = await partial(report, `FieldDefinition ${parent}`, () => source.fields(parent));
    const summaries = (fields ?? []).filter(row => row.DataType?.startsWith("Roll-Up Summary"));
    const names = summaries.map(row => `${parent}.${row.QualifiedApiName}`);
    const metadata = await source.metadata("CustomField", names, report);
    return summaries.flatMap((row, index) => {
      const name = names[index];
      const summary = metadata.get(name.toLowerCase());
      if (!summary) {
        report.warnings.push(`CustomField ${name}: roll-up metadata unavailable`);
        return [{ phase: "parent-rollups", ops: ALL_OPS, metadataId: row.DurableId?.split(".").at(-1), item: item("CustomField", name, true, row.NamespacePrefix,
          { ...LISTED_ONLY, detail: "source relationship unverified" }) }];
      }
      if (![...keys].some(key => sameName(summary.summaryForeignKey, `${target.object}.${key}`))) return [];
      const field = `${target.object}.${target.field}`;
      const summarized = sameName(summary.summarizedField, field);
      const filtered = asArray(summary.summaryFilterItems).some(filter => sameName(filter.field, field));
      if (target.field && !summarized && !filtered) return [];
      const detail = [summary.summaryOperation?.toUpperCase(), filtered ? "filter reference" : "", `Parent ${parent} runs its own save (sfd impact ${parent})`]
        .filter(Boolean).join("; ");
      return [{ phase: "parent-rollups", ops: ALL_OPS, metadataId: row.DurableId?.split(".").at(-1), item: item("CustomField", name, true, row.NamespacePrefix,
        { access: target.field ? "read" : "reference", confidence: "confirmed", via: ["rollup-metadata"], detail }) }];
    });
  }));
  return results.flat();
}

/** @param {Source} source @param {Report} report @param {Target} target @param {Row[]} fields @param {Promise<Row[]>} dependencies @returns {Promise<Finding[]>} */
export async function formulas(source, report, target, fields, dependencies) {
  const local = fields.filter(row => row.DataType?.startsWith("Formula (") && row.DurableId?.split(".").at(-1)?.startsWith("00N"))
    .map(row => ({ name: `${target.object}.${row.QualifiedApiName}`, namespace: row.NamespacePrefix, metadataId: row.DurableId.split(".").at(-1) }));
  const localMetadata = target.field ? source.metadata("CustomField", local.map(row => row.name), report) : Promise.resolve(new Map());
  const crossNames = (async () => {
    const rows = await dependencies;
    const localIds = new Set(fields.map(row => idKey(row.DurableId?.split(".").at(-1))));
    const candidates = rows.filter(row => row.MetadataComponentType === "CustomField" && !localIds.has(idKey(row.MetadataComponentId)));
    const unique = new Map(candidates.map(row => [row.MetadataComponentId, row]));
    return (await finish([...unique.values()].map(async row => {
      const result = await partial(report, `CustomField ${row.MetadataComponentName}`, () => source.query(
        `SELECT Id, FullName FROM CustomField WHERE Id = ${soqlString(row.MetadataComponentId)}`));
      const name = result?.records?.[0]?.FullName;
      if (result && !name) report.warnings.push(`CustomField ${row.MetadataComponentName}: full name unavailable`);
      return { name: name ?? `[${row.MetadataComponentId}] ${row.MetadataComponentName}`, namespace: row.MetadataComponentNamespace,
        metadataId: row.MetadataComponentId, resolved: Boolean(name) };
    })));
  })();
  const [localResult, crossResult] = await Promise.allSettled([localMetadata, crossNames]);
  if (localResult.status === "rejected") throw localResult.reason;
  if (crossResult.status === "rejected") throw crossResult.reason;
  const cross = crossResult.value;
  const crossMetadata = await source.metadata("CustomField", cross.filter(row => row.resolved).map(row => row.name), report);
  /** @type {Map<string, Promise<Row[] | undefined>>} */
  const children = new Map();
  return (await finish([...local, ...cross].map(async ({ name, namespace, metadataId }) => {
    const child = name.split(".")[0];
    const isLocal = sameName(child, target.object);
    const metadata = (isLocal ? localResult.value : crossMetadata).get(name.toLowerCase());
    if (metadata && !metadata.formula && !isLocal) return undefined; // A dependency can also be a roll-up.
    /** @type {Evidence} */
    let evidence = { access: target.field ? "read" : "reference", confidence: "confirmed", via: ["field-formula"] };
    if (target.field) {
      if (!metadata?.formula) {
        report.warnings.push(`CustomField ${name}: formula metadata unavailable`);
        evidence = LISTED_ONLY;
      } else if (isLocal) {
        if (!formulaReferences(metadata.formula, target.field)) return undefined;
      } else {
        if (!children.has(child)) children.set(child, partial(report, `FieldDefinition ${child}`, () => source.fields(child)));
        const descriptions = await children.get(child);
        if (!descriptions) evidence = LISTED_ONLY;
        else {
          const relationships = descriptions.filter(row => asArray(row.ReferenceTo?.referenceTo).some(parent => sameName(parent, target.object)))
            .map(row => row.RelationshipName).filter(Boolean);
          if (!relationships.some(relationship => formulaReferences(metadata.formula, `${relationship}.${target.field}`))) return undefined;
        }
      }
    }
    return { phase: "on-read", ops: SAVE_OPS, metadataId,
      item: item("CustomField", isLocal ? name.slice(child.length + 1) : name, true, namespace, evidence) };
  }))).filter(Boolean);
}

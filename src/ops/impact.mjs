import { EFFECTS } from "./effects.mjs";
import { agentforceActions } from "../impact/agentforce.mjs";
import { dependencies, formulas, rollups, rules, secondHopDependencies, triggers } from "../impact/automation.mjs";
import { processFindings, readProcesses, recordFlows } from "../impact/flows.mjs";
import { buildGraph, graphSeeds, isGraphFormat } from "../impact/graph.mjs";
import { NOT_INSPECTED, phasesFor } from "../impact/phases.mjs";
import { isDml, parseTarget, sameName } from "../impact/target.mjs";
import { ENTITY_FIELDS, finish, impactSource, partial } from "../impact/source.mjs";
import { metadataSuggestion, soqlString } from "../sf-util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @typedef {import("../types.js").OpContext} Context */
/** @typedef {import("../impact/source.mjs").Source} Source */
/** @typedef {import("../impact/source.mjs").Row} Row */
/** @typedef {import("../impact/model.js").Collection} Collection */

/** @param {string} kind @param {string} name @param {string[]} choices */
function unknown(kind, name, choices) {
  const suggestion = metadataSuggestion(name, choices);
  return new UsageError(`Unknown ${kind}: ${name}.${suggestion ? ` Did you mean ${suggestion}?` : ""}`);
}

/** @param {Context} ctx @param {Source} source @param {string | undefined} alias @param {ReturnType<typeof parseTarget>} input */
async function resolveTarget({ session, conn }, source, alias, input) {
  const rows = await source.list(`SELECT ${ENTITY_FIELDS} FROM EntityDefinition WHERE QualifiedApiName = ${soqlString(input.object)}`);
  const entity = rows.find(row => sameName(row.QualifiedApiName, input.object));
  if (!entity) {
    // A missing suggestion must not hide the actual usage error.
    /** @type {import("../impact/source.mjs").Report} */
    const report = { warnings: [], notes: [] };
    const global = await partial(report, "Global describe", () => source.call(() => session.describeGlobal(alias, conn)));
    throw unknown("object", input.object, global?.sobjects.map(row => row.name) ?? []);
  }
  const object = entity.QualifiedApiName;
  const fields = await source.fields(object);
  const definition = input.field && fields.find(row => sameName(row.QualifiedApiName, input.field));
  /** @type {() => Promise<Row>} */
  const describe = () => source.call(() => session.describeSObject(alias, conn, object));
  const described = input.field && !definition ? await describe() : undefined;
  const field = definition && definition.QualifiedApiName || described?.fields?.find((/** @type {Row} */ row) => sameName(row.name, input.field))?.name;
  if (input.field && !field) throw unknown("field", `${object}.${input.field}`,
    [...new Set([...fields.map(row => row.QualifiedApiName), ...(described?.fields ?? []).map((/** @type {Row} */ row) => row.name)])]
      .map(name => `${object}.${name}`));
  const suffix = definition && definition.DurableId?.split(".").at(-1);
  const fieldId = suffix?.startsWith("00N") ? suffix : undefined;
  const target = field ? { object, field, custom: Boolean(fieldId) } : { object };
  return { target, entity, fieldId, fields, describe };
}

/** @typedef {Collection & { direct: Awaited<ReturnType<typeof dependencies>>, targetId?: string, transient?: boolean }} ImpactCollection */

/** @param {Context} ctx @param {string | undefined} alias @param {string} api @param {ReturnType<typeof parseTarget>} input @param {boolean} inactive @returns {Promise<ImpactCollection>} */
async function collect(ctx, alias, api, input, inactive) {
  const source = impactSource(ctx.conn);
  const { target, entity, fieldId, fields, describe } = await resolveTarget(ctx, source, alias, input);
  /** @type {import("../impact/source.mjs").Report} */
  const report = { warnings: [], notes: [] };
  const related = target.custom || fields.some(row => row.DataType?.startsWith("Lookup(") && !row.QualifiedApiName.endsWith("__c"))
    ? partial(report, `Describe ${target.object}`, describe) : Promise.resolve(undefined);
  const dependency = dependencies(source, report, target, entity, fieldId);
  const rows = dependency.then(result => result.rows);
  const processKey = JSON.stringify([api, "processes", inactive]);
  const processes = ctx.session.cachedImpact(alias, processKey, () => readProcesses(source, inactive), value => !value.report.transient)
    .then(({ value }) => {
      report.transient ||= value.report.transient;
      return processFindings(target, report, value);
    });
  const flows = recordFlows(source, report, target, entity, inactive, rows,
    target.custom ? related.then(described => described?.childRelationships ?? []) : Promise.resolve([]));
  const findings = (await finish([
    triggers(source, report, target, inactive, rows),
    flows.then(result => result.findings),
    processes,
    rules(source, report, target, inactive),
    formulas(source, report, target, fields, rows),
    related.then(described => rollups(source, report, target, fields, described?.fields ?? []))
  ])).flat();

  const result = await dependency;
  /** @type {Collection["apex"]} */
  const apex = [];
  /** @type {Record<string, string[]>} */
  const other = Object.create(null);
  for (const row of result.rows) {
    const type = row.MetadataComponentType;
    const name = row.MetadataComponentName;
    const namespace = row.MetadataComponentNamespace ?? null;
    if (type === "ApexClass") {
      if (!apex.some(entry => entry.name === name && entry.namespace === namespace)) {
        apex.push({ name, namespace, access: "reference", confidence: fieldId ? "confirmed" : "possible", via: ["dependency-api"] });
      }
    } else if (type && !["ApexTrigger", "Flow", "ValidationRule", "CustomField"].includes(type)) {
      const names = other[type] ??= [];
      const qualified = namespace ? `${namespace}.${name}` : name;
      if (!names.includes(qualified)) names.push(qualified);
    }
  }
  apex.sort((a, b) => a.name.localeCompare(b.name) || (a.namespace ?? "").localeCompare(b.namespace ?? ""));
  for (const names of Object.values(other)) names.sort((a, b) => a.localeCompare(b));
  const apexCoverage = result.apexUnavailable ? "unavailable" :
    !target.field ? "object target" : fieldId ? "ok" : "object-level for standard fields";
  const agentforceApex = result.rows.filter(row => row.MetadataComponentType === "ApexClass").map(row => ({
    name: row.MetadataComponentName, namespace: row.MetadataComponentNamespace ?? null, id: row.MetadataComponentId
  }));
  const agentforce = await agentforceActions(source, report, agentforceApex, (await flows).agentforceFlows);
  return {
    target, findings, apex, agentforce: agentforce.actions, other, warnings: [...new Set(report.warnings)].sort(), direct: result,
    transient: report.transient,
    targetId: target.field ? fieldId : entity.DurableId,
    coverage: {
      dependencyApi: result.coverage, apexReferences: apexCoverage, agentforce: agentforce.coverage, truncated: result.truncated,
      rollups: "metadata", flowsListedOnly: 0, crossObject: "partial (dependency candidates and related child before-delete flows)",
      notInspected: NOT_INSPECTED.filter(id => id !== "agentforce" || agentforce.coverage !== "ok"),
      notes: [...new Set(report.notes)].sort()
    }
  };
}

/** @type {import("../types.js").BuiltinOp<import("../types.js").ImpactArgs>} */
export default {
  name: "impact", effects: EFFECTS.impact, retry: "safe", policy: true, project: false,
  backoff: false, // impactSource backs off each API call.
  async run(ctx, { target, org, dml, inactive = false, fresh = false, graph }) {
    const input = parseTarget(target);
    if (dml !== undefined && !isDml(dml)) throw new UsageError("--op must be insert, update or delete.");
    if (graph !== undefined && !isGraphFormat(graph)) throw new UsageError("--graph must be mermaid or dot.");
    const api = ctx.conn.getApiVersion();
    if (fresh) ctx.session.clearImpact(org);
    const key = [api, input.object.toLowerCase(), input.field?.toLowerCase(), inactive];
    const { value, cached, fetchedAt } = await ctx.session.cachedImpact(org, JSON.stringify(key),
      () => collect(ctx, org, api, input, inactive), collected => !collected.transient);
    const { findings, coverage, direct, targetId, transient, ...data } = value;
    const op = dml ?? "all";
    const phases = phasesFor(findings, op);
    const flowsListedOnly = new Set(phases.flatMap(phase => phase.items)
      .filter(item => ["Flow", "Process"].includes(item.type) && item.via.includes("listed-only"))
      .map(item => `${item.type}:${item.namespace ?? ""}:${item.name}`)).size;
    /** @type {import("../impact/model.js").ImpactResult} */
    const result = { ...data, op, phases, coverage: { ...coverage, flowsListedOnly }, cached, fetchedAt };
    if (graph) {
      const readGraph = async () => {
        /** @type {import("../impact/source.mjs").Report} */
        const report = { warnings: [], notes: [] };
        const { ids, missingIds } = graphSeeds(findings, direct.rows);
        const page = await secondHopDependencies(impactSource(ctx.conn), report, ids);
        return { ...page, missingIds, warnings: report.warnings, transient: report.transient };
      };
      const second = transient ? await readGraph() : (await ctx.session.cachedImpact(org,
        JSON.stringify([...key, fetchedAt, "graph"]), readGraph, page => !page.transient)).value;
      result.graph = buildGraph(data.target, targetId, findings, direct, second, op);
      result.warnings = [...new Set([...result.warnings, ...second.warnings])].sort();
      result.coverage.truncated ||= second.truncated;
    }
    return result;
  }
};

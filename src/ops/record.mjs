import { EFFECTS } from "./effects.mjs";
import { LIMIT_ERRORS } from "../limit.mjs";
import { stripAttributes } from "../format.mjs";
import { UsageError } from "../usage-error.mjs";

/** @typedef {import("../types.js").OpContext} OpContext */
/** @typedef {import("../types.js").GlobalDescribe} GlobalDescribe */
/** @typedef {import("../record.js").RecordHistory} RecordHistory */

// Salesforce describes, relationship projections and REST records are dynamic.
const ID = /^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/;
const AUTOMATION_USERS = new Set(["AutomatedProcess", "CloudIntegrationUser"]);

/**
 * Let the session handle transient errors before falling back on optional data.
 * @template T
 * @param {() => Promise<T>} load
 * @param {string[]} warnings
 * @param {string} message
 */
async function optional(load, warnings, message) {
  try { return await load(); }
  catch (error) {
    const code = error.errorCode ?? error.name;
    if (code === "INVALID_SESSION_ID" || code === "INVALID_AUTH_HEADER" || LIMIT_ERRORS.has(code)) throw error;
    warnings.push(`${message} ${error.message}`);
    return undefined;
  }
}

/** @param {OpContext} ctx @param {GlobalDescribe} global @param {string} id @param {string[]} warnings */
async function fetchRecord({ conn }, global, id, warnings) {
  const prefix = id.slice(0, 3);
  const candidates = global.byPrefix.get(prefix);
  if (!candidates) throw new UsageError(`No sObject with key prefix '${prefix}' in this org.`);
  const queryable = candidates.filter(entry => entry.queryable);
  if (!queryable.length) throw new UsageError(`No queryable sObject with key prefix '${prefix}' in this org.`);

  let notFound;
  for (const { name } of queryable) {
    try {
      const data = await conn.request(`/services/data/v${conn.getApiVersion()}/sobjects/${encodeURIComponent(name)}/${id}`);
      const others = candidates.filter(entry => entry.name !== name).map(entry => entry.name);
      if (others.length) warnings.push(`Key prefix '${prefix}' is also used by ${others.join(", ")}. The record was found on ${name}.`);
      return { sobject: name, data };
    } catch (error) {
      const code = error.errorCode ?? error.name;
      if (code === "MALFORMED_ID") throw new UsageError(error.message);
      if (code !== "NOT_FOUND") throw error;
      notFound = error.message;
    }
  }
  throw Object.assign(new Error(`Record ${id} doesn't exist or was deleted. ${notFound}`), { errorCode: "NOT_FOUND" });
}

/** @param {any} describe Raw Salesforce describe. */
function nameField(describe) {
  return describe.fields.find((/** @type {any} */ field) => field.nameField)?.name;
}

/**
 * @param {OpContext} ctx
 * @param {string | undefined} org
 * @param {string} sobject
 * @param {string} id
 * @param {any} data Raw Salesforce record.
 * @param {any[]} fields Raw Salesforce describe fields.
 * @param {GlobalDescribe} global
 * @param {string[]} warnings
 */
async function resolveLookups({ conn, session }, org, sobject, id, data, fields, global, warnings) {
  const lookups = fields.filter(field => field.type === "reference" && field.relationshipName && data[field.name] != null);
  /** @type {Map<string, Promise<string | undefined>>} */
  const nameFields = new Map();
  const columns = await Promise.all(lookups.map(async field => {
    const targets = field.referenceTo ?? [];
    const polymorphic = field.polymorphicForeignKey || targets.length > 1;
    const target = targets[0];
    if (!polymorphic && !target) return undefined;
    const relationship = field.relationshipName;
    // These audit relationships on record objects expose User fields directly.
    const modifier = field.name === "LastModifiedById" && !polymorphic && target === "User";
    let column = "Name";
    if (!polymorphic && target !== "User") {
      if (!nameFields.has(target)) {
        nameFields.set(target, optional(async () => nameField(await session.describeSObject(org, conn, target)), warnings,
          `Could not describe lookup target ${target}.`));
      }
      column = await nameFields.get(target);
    }
    return column && { field, targets, relationship, column, modifier };
  }));
  const projections = new Set(columns.filter(Boolean).flatMap(item => {
    const { relationship, column, modifier } = item;
    return modifier ? [`${relationship}.${column}`, `${relationship}.UserType`, `${relationship}.Profile.Name`, `${relationship}.IsActive`]
      : [`${relationship}.${column}`];
  }));
  /** @type {Map<string, { sobject: string; name: string }>} */
  const refs = new Map();
  if (!projections.size) return { refs, related: undefined };

  const where = ` FROM ${sobject} WHERE Id = '${id}'`;
  const result = await optional(() => conn.query(`SELECT ${[...projections].join(", ")}${where}`), warnings,
    "Could not resolve lookup names.");
  if (!result) {
    const auditIds = ["LastModifiedById", "CreatedById"].filter(key => data[key] != null);
    const fallback = await optional(() => conn.query(`SELECT ${["Id", ...auditIds].join(", ")}${where}`), warnings,
      "Could not query the record without relationships.");
    return { refs, related: fallback?.records[0] };
  }

  const related = result.records[0];
  for (const item of columns) {
    if (!item) continue;
    const { field, targets, relationship, column } = item;
    const value = related?.[relationship];
    if (value?.[column] == null) continue;
    const type = value.attributes?.type;
    const matches = global.byPrefix.get(data[field.name].slice(0, 3)) ?? [];
    const actual = targets.length === 1 ? targets[0]
      : targets.includes(type) ? type
      : matches.find(entry => targets.includes(entry.name))?.name ?? type ?? "Name";
    refs.set(field.name, { sobject: actual, name: String(value[column]) });
  }
  return { refs, related };
}

/** @param {OpContext["conn"]} conn @param {string} sobject */
async function fieldDefinitions(conn, sobject) {
  let page = await conn.tooling.query("SELECT QualifiedApiName, IsFieldHistoryTracked, EntityDefinition.IsFieldHistoryTracked "
    + `FROM FieldDefinition WHERE EntityDefinition.QualifiedApiName = '${sobject}'`);
  const fields = [...page.records];
  while (page.nextRecordsUrl) {
    page = await conn.tooling.queryMore(page.nextRecordsUrl);
    fields.push(...page.records);
  }
  return fields;
}

/** @param {string | null} id @param {any} user Raw Salesforce User projection. */
function author(id, user) {
  const name = user?.Name ?? null;
  const userType = user?.UserType ?? null;
  const profile = user?.Profile?.Name ?? null;
  /** @type {import("../record.js").RecordAuthor["kind"]} */
  const kind = AUTOMATION_USERS.has(userType) || /integration/i.test(profile ?? "") ? "automation"
    : userType === "Standard" ? "person" : "unknown";
  return { id, name, userType, profile, kind };
}

/**
 * @param {OpContext["conn"]} conn
 * @param {any} describe Raw Salesforce describe.
 * @param {any[] | undefined} definitions Raw Tooling FieldDefinition rows.
 * @param {string} id
 * @param {number} limit
 * @param {string[]} warnings
 * @returns {Promise<{ history: RecordHistory; rows: any[] }>}
 */
async function fetchHistory(conn, describe, definitions, id, limit, warnings) {
  /** @type {RecordHistory} */
  const history = { status: "skipped", limit, trackedFields: [], rows: [], sameSecondChanges: 0 };
  if (!limit) return { history, rows: [] };
  const relationship = describe.childRelationships.find((/** @type {any} */ row) => row.relationshipName === "Histories");
  const objectTracking = definitions?.find(row => typeof row.EntityDefinition?.IsFieldHistoryTracked === "boolean")
    ?.EntityDefinition.IsFieldHistoryTracked;
  history.trackedFields = definitions?.filter(row => row.IsFieldHistoryTracked === true).map(row => row.QualifiedApiName) ?? [];
  if (relationship) history.object = relationship.childSObject;
  if (!relationship || objectTracking === false || (objectTracking === true && !history.trackedFields.length)) {
    history.status = "not-tracked";
    if (relationship && objectTracking === true) history.reason = "no-tracked-fields";
    return { history, rows: [] };
  }
  const result = await optional(() => conn.query("SELECT Field, OldValue, NewValue, DataType, CreatedDate, CreatedById, CreatedBy.Name "
    + `FROM ${relationship.childSObject} WHERE ${relationship.field} = '${id}' ORDER BY CreatedDate DESC, Id DESC LIMIT ${limit}`),
  warnings, "Could not read field history.");
  if (!result) {
    history.reason = "unavailable";
    return { history, rows: [] };
  }
  history.status = result.records.length ? "ok" : "empty";
  return { history, rows: result.records };
}

/** @type {import("../types.js").BuiltinOp<import("../types.js").RecordArgs>} */
export default {
  name: "record", effects: EFFECTS.record, retry: "safe", project: false, policy: true,
  run: async (ctx, { org, id, history: requestedHistory = 10, fresh }) => {
    if (typeof id !== "string" || !ID.test(id)) throw new UsageError("record needs a 15- or 18-character Salesforce Id.");
    if (!Number.isSafeInteger(requestedHistory) || requestedHistory < 0) throw new UsageError("--history must be a nonnegative integer.");
    const { conn, session } = ctx;
    if (fresh) session.clearDescribes(org, ctx.org.getUsername());
    /** @type {string[]} */
    const warnings = [];
    const global = await session.describeGlobal(org, conn);
    const { sobject, data } = await fetchRecord(ctx, global, id, warnings);
    const describe = await session.describeSObject(org, conn, sobject);
    const recordId = ID.test(data.Id) ? data.Id : id;
    const definitions = await optional(() => fieldDefinitions(conn, sobject), warnings, "Could not check field access or history tracking.");
    const { refs, related } = await resolveLookups(ctx, org, sobject, recordId, data, describe.fields, global, warnings);
    const { history, rows } = await fetchHistory(conn, describe, definitions, recordId, Math.min(requestedHistory, 200), warnings);
    const modifierId = related?.LastModifiedById ?? data.LastModifiedById ?? null;
    const creatorId = related?.CreatedById ?? data.CreatedById ?? null;
    const userIds = new Set(rows.map(row => row.CreatedById));
    if (!related?.LastModifiedBy?.UserType) userIds.add(modifierId);
    if (!related?.CreatedBy?.Name) userIds.add(creatorId);
    const quotedIds = [...userIds].filter(value => typeof value === "string" && ID.test(value) && value.startsWith("005"))
      .map(value => `'${value}'`);
    const users = quotedIds.length ? await optional(() => conn.query(
      `SELECT Id, Name, UserType, Profile.Name FROM User WHERE Id IN (${quotedIds.join(", ")})`), warnings, "Could not read author details.") : undefined;
    const byId = new Map(users?.records.map(user => [user.Id, user]));
    const labels = new Map(describe.fields.map((/** @type {any} */ field) => [field.name, field.label]));
    history.rows = rows.map(row => ({
      field: row.Field,
      label: row.Field === "created" ? "Record created" : labels.get(row.Field) ?? row.Field,
      oldValue: stripAttributes(row.OldValue ?? null),
      newValue: stripAttributes(row.NewValue ?? null),
      dataType: row.DataType,
      date: row.CreatedDate,
      by: author(row.CreatedById ?? null, { ...byId.get(row.CreatedById), Name: row.CreatedBy?.Name ?? byId.get(row.CreatedById)?.Name })
    }));
    const newestSecond = history.rows[0]?.date.slice(0, 19);
    history.sameSecondChanges = history.rows.filter(row => row.date.slice(0, 19) === newestSecond).length;

    /** @type {import("../record.js").RecordField[]} */
    const fields = describe.fields.filter((/** @type {any} */ field) => field.type !== "address" && field.type !== "location")
      .map((/** @type {any} */ { name, label, type }) => {
        const ref = refs.get(name);
        return { name, label, type, value: stripAttributes(data[name] ?? null), ...(ref ? { ref } : {}) };
      });

    /** @type {import("../record.js").RecordResult} */
    const result = {
      sobject, id: recordId, name: data[nameField(describe)] ?? null,
      modified: { date: data.LastModifiedDate ?? null, by: author(modifierId, { ...byId.get(modifierId), ...related?.LastModifiedBy }) },
      created: { date: data.CreatedDate ?? null, by: { id: creatorId, name: related?.CreatedBy?.Name ?? byId.get(creatorId)?.Name ?? null } },
      fields,
      hidden: {
        null: fields.filter(field => field.value == null).length,
        noAccess: definitions?.filter(row => row.QualifiedApiName.endsWith("__c") && !labels.has(row.QualifiedApiName)).length ?? null
      },
      history,
      warnings
    };
    return result;
  }
};

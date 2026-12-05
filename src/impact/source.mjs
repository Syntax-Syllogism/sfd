import { asArray } from "../format.mjs";
import { limiter, LIMIT_ERRORS, withBackoff } from "../limit.mjs";
import { isSessionError, soqlString } from "../sf-util.mjs";

export const ENTITY_FIELDS = "QualifiedApiName, DurableId, KeyPrefix, IsFieldHistoryTracked";
const FIELD_FIELDS = "QualifiedApiName, DurableId, DataType, IsCalculated, IsFieldHistoryTracked, ReferenceTo, RelationshipName, NamespacePrefix";

/** @typedef {Record<string, any>} Row Raw Tooling, REST or Metadata API row. */
/** @typedef {{ warnings: string[], notes: string[], transient?: boolean }} Report */

const TRANSIENT_CODES = new Set([
  "Timeout", "TimeoutError", "Aborted", "AbortError", "ABORT_ERR",
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT"
]);

/** @template T @param {Report} report @param {string} label @param {() => Promise<T>} read */
export async function partial(report, label, read) {
  try { return await read(); }
  catch (error) {
    if (isSessionError(error)) throw error;
    const message = error?.message ?? String(error);
    const code = error?.errorCode ?? error?.code ?? error?.name;
    if (LIMIT_ERRORS.has(code) || TRANSIENT_CODES.has(code) || TRANSIENT_CODES.has(error?.cause?.code) ||
        /\b(?:fetch failed|timed?\s*out|timeout|operation aborted)\b/i.test(message)) report.transient = true;
    report.warnings.push(`${label}: ${message}`);
    return undefined;
  }
}

/** Wait for sibling reads before withConn retries an expired session.
 * @template T @param {Promise<T>[]} reads
 */
export async function finish(reads) {
  const results = await Promise.allSettled(reads);
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/** @param {import("../types.js").SfConnection} conn */
export function impactSource(conn) {
  const limit = limiter(4);
  /** @template T @param {() => Promise<T>} read */
  const call = read => limit(() => withBackoff(read));
  /** @param {string} soql @param {boolean} [tooling] */
  const query = (soql, tooling = true) => call(() => (tooling ? conn.tooling : conn).query(soql));
  /** @param {string} soql @param {boolean} [tooling] */
  async function list(soql, tooling = true) {
    const api = tooling ? conn.tooling : conn;
    let page = await query(soql, tooling);
    const rows = [...(page.records ?? [])];
    while (page.nextRecordsUrl) {
      const url = page.nextRecordsUrl;
      page = await call(() => api.queryMore(url));
      rows.push(...(page.records ?? []));
    }
    return rows;
  }

  /**
   * @param {string} type
   * @param {string[]} names
   * @param {Report} report
   * @returns {Promise<Map<string, Row>>}
   */
  async function metadata(type, names, report) {
    /** @type {Promise<Row[]>[]} */
    const reads = [];
    const unique = [...new Set(names)];
    for (let i = 0; i < unique.length; i += 10) {
      const batch = unique.slice(i, i + 10);
      reads.push(partial(report, `${type} ${batch.join(", ")}`, async () =>
        asArray(await call(() => conn.metadata.read(type, batch)))).then(rows => rows ?? []));
    }
    return new Map((await finish(reads)).flat().filter(row => row?.fullName)
      .map(row => [row.fullName.toLowerCase(), row]));
  }
  return { call, query, list, metadata,
    fields: (/** @type {string} */ object) => list(`SELECT ${FIELD_FIELDS} FROM FieldDefinition WHERE EntityDefinition.QualifiedApiName = ${soqlString(object)}`)
  };
}

/** @typedef {ReturnType<typeof impactSource>} Source */

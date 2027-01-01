// `agent preview start` context variables, parsed as plugin-agent parses them.
import { UsageError } from "../usage-error.mjs";

/** @type {Record<string, (value: unknown) => boolean>} */
const TYPES = {
  Text: v => typeof v === "string", Date: v => typeof v === "string", DateTime: v => typeof v === "string",
  Money: v => typeof v === "string", Ref: v => typeof v === "string",
  Boolean: v => typeof v === "boolean", Number: v => typeof v === "number",
  Object: Array.isArray, List: Array.isArray,
  Json: v => typeof v === "object" && !Array.isArray(v)
};

/** @param {string[]} entries `Name=Value`, each possibly a comma-separated list. */
function fromPairs(entries) {
  return entries.flatMap(entry => entry.split(/(?<!\\),/)).map(raw => {
    const pair = raw.replaceAll("\\,", ",");
    const at = pair.indexOf("=");
    if (at < 0) throw new UsageError(`Invalid --context-variables: ${pair}. Expected Name=Value.`);
    const name = pair.slice(0, at).trim();
    if (!name) throw new UsageError(`Invalid --context-variables: ${pair}. Name cannot be empty.`);
    return { name, type: "Text", value: pair.slice(at + 1) };
  });
}

/** @param {string} text */
function fromJson(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch (e) { throw new UsageError(`Invalid --context-variables-json: ${e.message}`); }
  if (!Array.isArray(parsed)) throw new UsageError("Invalid --context-variables-json: expected a JSON array.");
  return parsed.map(entry => {
    const { name, type, value } = entry ?? {};
    if (typeof name !== "string" || !name.trim()) throw new UsageError("Invalid --context-variables-json: every entry needs a name.");
    if (!Object.hasOwn(TYPES, type)) throw new UsageError(`Invalid --context-variables-json: ${name} needs a type of ${Object.keys(TYPES).join(", ")}.`);
    if (value !== undefined && value !== null && !TYPES[type]?.(value)) throw new UsageError(`Invalid --context-variables-json: the value of ${name} does not match type ${type}.`);
    return { name, type, ...(value === undefined ? {} : { value }) };
  });
}

/**
 * Both sources merged by name; the JSON entries win.
 * @param {string[] | undefined} pairs
 * @param {string | undefined} json
 */
export function contextVariables(pairs, json) {
  const merged = new Map();
  for (const variable of [...fromPairs(pairs ?? []), ...(json === undefined ? [] : fromJson(json))]) merged.set(variable.name, variable);
  return [...merged.values()];
}

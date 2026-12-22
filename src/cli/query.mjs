import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { DEFAULT_QUERY_LIMIT } from "./constants.mjs";
import { toCsv } from "../format.mjs";
import { queryLimit, readStdin } from "./util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "query",
  op: "query",
  sf: { command: "data query", flags: [SF_FLAG.org, SF_FLAG.json, SF_FLAG.tooling, ["q query", "", true], ["all-rows", "--all", false], SF_FLAG.format], required: "q" },
  options: {
    "sf-json": sharedOptions["sf-json"],
    tooling: sharedOptions.tooling,
    all: sharedOptions.all,
    raw: sharedOptions.raw,
    csv: { type: "boolean" },
    limit: sharedOptions.limit,
    "no-limit": { type: "boolean" }
  },
  args: "<soql>",
  summary: `Run SOQL (first ${DEFAULT_QUERY_LIMIT.toLocaleString("en-US")} rows by default). --no-limit for all rows; --limit <n>, --tooling, --all, --csv. --sf-json for sf-compatible JSON`,
  agentTip: "\"<soql>\" --csv --limit 200: SOQL; --tooling, --all",
  docs: [{ file: "query.md" }],
  request({ values, rest, org }) {
    const q = rest.join(" ") || readStdin().trim();
    if (!q) throw new UsageError("query needs a SOQL string.");
    if (values.limit !== undefined && values["no-limit"]) throw new UsageError("Use either --limit or --no-limit.");
    const limit = values["no-limit"] || values["sf-json"] ? undefined : queryLimit(values.limit) ?? DEFAULT_QUERY_LIMIT;
    return { org: org(), q, tooling: values.tooling, all: values.all, raw: values.raw || values["sf-json"], limit };
  },
  render(result, { values }) {
    return values.csv ? toCsv(result.records) : result;
  },
  shouldPrint(output, { values }) {
    return !values.csv || Boolean(output);
  },
  after(result, { values }) {
    if (!result.truncated) return;
    const { totalSize, records } = result;
    const hint = values.limit === undefined ? "use --no-limit for all rows, or narrow the query" : "raise --limit or narrow the query";
    const trailer = `… ${(totalSize - records.length).toLocaleString("en-US")} more rows not shown (totalSize ${totalSize.toLocaleString("en-US")}); ${hint}\n`;
    (values.csv ? process.stderr : process.stdout).write(trailer);
  }
};

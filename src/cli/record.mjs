import { sharedOptions } from "./shared-options.mjs";
import { formatRecord } from "../format.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "record",
  op: "record",
  options: {
    "all-fields": { type: "boolean" },
    history: { type: "string" },
    "no-history": { type: "boolean" },
    fresh: sharedOptions.fresh
  },
  args: "<id>",
  summary: "Show a record's fields, lookup names, recent field history and last modifier. --all-fields, --history <n>, --no-history, --fresh",
  agentTip: "<id>: all fields, lookup names, field history, last modifier",
  docs: [{ file: "record.md" }],
  agentGroup: "describe",
  request({ values, rest, org }) {
    if (rest.length !== 1) throw new UsageError(rest.length ? "record needs exactly one record Id." : "record needs a record Id.");
    const historyFlag = values["no-history"] ? "0" : values.history ?? "10";
    const history = Number(historyFlag);
    if (!/^[0-9]+$/.test(historyFlag) || !Number.isSafeInteger(history)) throw new UsageError("--history must be a nonnegative integer.");
    return { org: org(), id: rest[0], allFields: values["all-fields"], history: Math.min(history, 200), fresh: values.fresh };
  },
  render: (result, { values }) => formatRecord(result, { allFields: values["all-fields"] })
};

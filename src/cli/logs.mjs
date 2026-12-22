import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { formatLogList } from "../format.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "logs",
  op: "logs",
  sf: { command: "apex list log", flags: [SF_FLAG.org, SF_FLAG.json] },
  options: {
    count: { type: "string" },
    limit: sharedOptions.limit,
    user: { type: "string" },
    "no-trace": sharedOptions["no-trace"]
  },
  args: "",
  summary: "List recent debug logs. --count/--limit <10>, --user <username>, --no-trace",
  agentTip: "[--count 10]: recent debug logs",
  docs: [{ file: "debug-logs.md" }],
  agentGroup: "logs",
  request({ values, rest, org }) {
    if (rest.length) throw new UsageError("logs accepts only get <id|latest>.");
    const count = Number(values.count ?? values.limit ?? 10);
    if (!Number.isSafeInteger(count) || count < 1) throw new UsageError("Log count must be a positive integer.");
    return { org: org(), count, user: values.user, noTrace: values["no-trace"] };
  },
  render: result => formatLogList(result.records)
};

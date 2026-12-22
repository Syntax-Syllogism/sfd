import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { formatLog } from "../format.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "logs get",
  op: "logGet",
  sf: { command: "apex get log", flags: [SF_FLAG.org, SF_FLAG.json, ["i log-id", "", true], ["n number", "", true]] },
  options: {
    full: { type: "boolean" },
    "no-trace": sharedOptions["no-trace"]
  },
  args: "<id|latest>",
  summary: "Print a filtered log. --full for raw text, --no-trace",
  agentTip: "latest: filtered debug log; --full for raw text",
  docs: [{ file: "debug-logs.md" }],
  agentGroup: "logs",
  request({ values, rest, org }) {
    if (rest.length !== 1) throw new UsageError("logs get needs an ID or latest.");
    return { org: org(), id: rest[0], noTrace: values["no-trace"] };
  },
  render: (result, { values }) => values.full ? result.body : formatLog(result)
};

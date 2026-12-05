import { formatTracking } from "../format.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "tracking",
  op: "tracking",
  options: {
    local: { type: "boolean" },
    remote: { type: "boolean" },
    conflicts: { type: "boolean" }
  },
  args: "",
  summary: "Show source-tracked changes. --local | --remote, --conflicts (conflicts only)",
  agentTip: "[--local | --remote] [--conflicts]: source changes",
  docs: [{ file: "source-tracking.md" }],
  request({ values, org, projectDir }) {
    if (values.local && values.remote) throw new UsageError("tracking accepts only one of --local or --remote.");
    return { org: org(), projectDir: projectDir(), local: values.local, remote: values.remote, conflicts: values.conflicts };
  },
  render: formatTracking
};

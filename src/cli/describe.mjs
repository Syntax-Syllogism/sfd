import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "describe",
  op: "describe",
  sf: { command: "sobject describe", flags: [SF_FLAG.org, SF_FLAG.json, SF_FLAG.tooling, ["s sobject", "", true]], required: "s" },
  options: {
    tooling: sharedOptions.tooling,
    raw: sharedOptions.raw,
    fresh: sharedOptions.fresh,
    "sf-json": sharedOptions["sf-json"]
  },
  args: "<sobject>",
  summary: "Compact describe. --tooling, --raw for the full describe, --fresh to refresh cached describes. --sf-json for sf-compatible JSON",
  agentTip: "<sobject>: compact describe; --tooling, --raw",
  agentGroup: "describe",
  request({ values, rest, org }) {
    if (!rest[0]) throw new UsageError("describe needs an sObject name.");
    return { org: org(), sobject: rest[0], tooling: values.tooling, fresh: values.fresh, raw: values.raw || values["sf-json"] };
  }
};

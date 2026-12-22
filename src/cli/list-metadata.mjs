import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { formatMetadataList } from "../format.mjs";
import { split } from "./util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "list-metadata",
  op: "listMetadata",
  sf: { command: "org list metadata", flags: [SF_FLAG.org, SF_FLAG.json, ["m metadata-type", "-m", true], ["folder", "--folder", true]] },
  options: {
    metadata: sharedOptions.metadata,
    folder: { type: "string" },
    details: { type: "boolean" }
  },
  args: "-m <Type>[,<Type>…]",
  summary: "List metadata names. -m repeatable, --folder <name>, --details for audit fields",
  agentTip: "-m <Type>: metadata names; --folder <name>, --details",
  docs: [{ file: "metadata-list.md" }],
  agentGroup: "describe",
  request({ values, org }) {
    const types = [...new Set(split(values.metadata) ?? [])];
    if (!types.length) throw new UsageError("list-metadata needs -m <Type>.");
    if (values.folder !== undefined && types.length > 1) throw new UsageError("--folder requires exactly one metadata type.");
    return { org: org(), types, folder: values.folder };
  },
  render: (result, { values }) => formatMetadataList(result, { details: values.details })
};

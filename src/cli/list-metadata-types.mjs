import { formatMetadataTypes } from "../format.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "list-metadata-types",
  op: "listMetadataTypes",
  args: "",
  summary: "List supported metadata types (cached per org and API version)",
  agentTip: ": supported metadata types (cached)",
  docs: [{ file: "metadata-list.md" }],
  agentGroup: "describe",
  request({ org }) {
    return { org: org() };
  },
  render: formatMetadataTypes
};

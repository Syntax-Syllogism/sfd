import { formatMetadataTypes } from "../format.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "list-metadata-types",
  op: "listMetadataTypes",
  sf: { command: "org list metadata-types", flags: [SF_FLAG.org, SF_FLAG.json] },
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

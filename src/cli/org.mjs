import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
/** @type {import("../types.js").CliCommand} */
export default {
  name: "org",
  op: "org",
  sf: { command: "org display", flags: [SF_FLAG.org, SF_FLAG.json] },
  options: {
    "sf-json": sharedOptions["sf-json"]
  },
  args: "",
  summary: "Show the resolved org (username, id, instance, API version). --sf-json for sf-compatible JSON",
  agentTip: ": resolved org details",
  docs: [{ file: "org-list.md" }],
  agentGroup: "orgs",
  noArgs: true,
  request: ({ org, values }) => ({ org: org(), raw: values["sf-json"] })
};

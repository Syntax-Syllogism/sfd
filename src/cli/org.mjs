import { sharedOptions } from "./shared-options.mjs";
/** @type {import("../types.js").CliCommand} */
export default {
  name: "org",
  op: "org",
  options: {
    "sf-json": sharedOptions["sf-json"]
  },
  args: "",
  summary: "Show the resolved org (username, id, instance, API version). --sf-json for sf-compatible JSON",
  agentTip: ": resolved org details",
  docs: [{ file: "org-list.md" }],
  agentGroup: "orgs",
  request: ({ org, values }) => ({ org: org(), raw: values["sf-json"] })
};

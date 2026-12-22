import { sharedOptions } from "./shared-options.mjs";
import { formatOrgList } from "../format.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "org list",
  op: "orgList",
  sf: { command: "org list", flags: [["all", "--all", false], ["skip-connection-status", "", false], ["json", "--json", false]] },
  options: {
    "sf-json": sharedOptions["sf-json"],
    all: sharedOptions.all,
    status: { type: "boolean" },
    "skip-connection-status": { type: "boolean" }
  },
  args: "[--all] [--status]",
  summary: "List authenticated orgs (local; --status pings). --sf-json for sf-compatible JSON",
  agentTip: "[--all] [--status]: list local orgs; optional live checks",
  docs: [{ file: "org-list.md" }],
  agentGroup: "orgs",
  targetOrg: false,
  request({ values, rest }) {
    if (rest.length || values["target-org"] !== undefined) throw new UsageError("org list accepts no target org or additional arguments.");
    return { all: values.all, status: values.status || (values["sf-json"] && !values["skip-connection-status"]), raw: values["sf-json"] };
  },
  render: formatOrgList,
  jsonResult: result => ({ orgs: result.orgs })
};

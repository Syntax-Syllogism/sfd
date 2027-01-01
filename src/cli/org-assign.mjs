// org assign permset and org assign permsetlicense.
import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { assignmentStatus, formatAssignments } from "../format.mjs";
import { UsageError } from "../usage-error.mjs";

/**
 * @param {{ name: string, op: string, noun: string, agentTip: string }} spec
 * @returns {import("../types.js").CliCommand}
 */
const assignment = ({ name, op, noun, agentTip }) => ({
  name,
  op,
  sf: {
    command: name,
    flags: [SF_FLAG.org, SF_FLAG.json, ["n name", "-n", true, true], ["b on-behalf-of", "-b", true, true]],
    requiredFlags: ["name"]
  },
  options: {
    "sf-json": sharedOptions["sf-json"],
    name: { type: "string", short: "n", multiple: true },
    "on-behalf-of": { type: "string", short: "b", multiple: true }
  },
  args: "-n <name> [-b <user>]",
  summary: `Assign ${noun}. -n <name> (repeatable),\n-b/--on-behalf-of <username|alias> (repeatable); default: the target org user.\nExit 68 when only some assignments succeed. --sf-json for sf-compatible JSON`,
  agentTip,
  docs: [{ file: "safety.md" }],
  agentGroup: "orgs",
  confirm: true,
  noArgs: true,
  request({ values, org }) {
    if (!values.name?.length) throw new UsageError(`${name} needs -n <name>.`);
    return { names: values.name, onBehalfOf: values["on-behalf-of"], org: org() };
  },
  render: result => {
    for (const warning of result.warnings ?? []) process.stderr.write(`warning: ${warning}\n`);
    return formatAssignments(result);
  },
  okStatus: assignmentStatus
});

export const permset = assignment({ name: "org assign permset", op: "orgAssignPermset", noun: "permission sets to users", agentTip: "-n <name>: assign permset" });
export const permsetLicense = assignment({ name: "org assign permsetlicense", op: "orgAssignPermsetLicense", noun: "permission set licenses to users", agentTip: "-n <name>: assign PSL" });

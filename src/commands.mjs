import { cliCommands, commandsByName } from "./cli/index.mjs";

export { DEFAULT_QUERY_LIMIT, DISCOVER_ARGS } from "./cli/constants.mjs";

/** @type {import("node:util").ParseArgsOptionsConfig} */
const commonOptions = {
  "target-org": { type: "string", short: "o" },
  json: { type: "boolean" },
  confirm: { type: "string" },
  quiet: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" }
};

export const COMMON_FLAGS = Object.keys(commonOptions);

// A shared parser preserves the distinction between an unknown flag and a known
// flag that the selected command does not accept.
export const SHARED_OPTIONS = Object.assign({}, commonOptions, ...cliCommands.map(command => command.options));
export const COMMANDS = cliCommands.filter(command => !command.hidden).map(({
  name, args, summary, agentTip, docs, agentGroup, targetOrg, json, options
}) => ({
  name, ...(options ? { flags: Object.keys(options) } : {}), args, summary,
  ...(agentTip === undefined ? {} : { agentTip }),
  ...(docs === undefined ? {} : { docs }),
  ...(agentGroup === undefined ? {} : { agentGroup }),
  ...(targetOrg === undefined ? {} : { targetOrg }),
  ...(json === undefined ? {} : { json })
}));

export function commandHelp() {
  /** @type {{name: string, args: string, summary: string}[]} */
  const commands = COMMANDS.filter(command => command.agentGroup !== "lifecycle");
  const lifecycle = COMMANDS.filter(command => command.agentGroup === "lifecycle");
  commands.push({
    name: lifecycle.map(command => command.name).join(" | "),
    args: "",
    summary: "Manage the daemon. reload drops cached orgs and auth state"
  });
  return commands.map(({ name, args, summary }) => {
    const syntax = [name, args].filter(Boolean).join(" ");
    const description = summary.replaceAll("\n", "\n                        ");
    return syntax.length >= 22
      ? `  ${syntax}\n                        ${description}`
      : `  ${syntax.padEnd(22)}${description}`;
  }).join("\n");
}

/** @param {string} name */
export function commandUsage(name) {
  const command = commandsByName.get(name);
  if (!command || command.hidden) return undefined;
  const syntax = [command.name, command.args].filter(Boolean).join(" ");
  const commonOptions = [
    ...(command.targetOrg === false ? [] : ["  -o, --target-org <alias>  Select the target org"]),
    ...(command.json === false ? [] : ["  --json                    Print the raw JSON response"]),
    ...(command.confirm ? ["  --confirm <hash>          Confirm a policy approval (single use, 10 min)"] : []),
    "  -h, --help                Show this help"
  ];
  return [
    `Usage: sfd ${syntax} [options]`,
    "",
    command.summary,
    "",
    "Common options:",
    ...commonOptions,
    ...(command.helpOptions ?? []),
    "",
    "Run 'sfd help <command|guide>' for full documentation."
  ].join("\n");
}

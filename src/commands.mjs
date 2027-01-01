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
// flag that the selected command does not accept. Common flags win here, so
// `--version` stays a switch unless the selected command redefines it.
export const SHARED_OPTIONS = Object.assign({}, ...cliCommands.map(command => command.options), commonOptions);

/**
 * The shared options with the selected command's definitions on top. A short
 * flag means what that command says it means (`-n` is not everywhere the same).
 * @param {import("./cli/types.js").CliCommand | undefined} command
 * @returns {import("node:util").ParseArgsOptionsConfig}
 */
export function parserOptions(command) {
  const own = command?.options ?? {};
  const claimed = new Set(Object.values(own).map(option => option.short).filter(Boolean));
  const shared = Object.entries(SHARED_OPTIONS).map(([name, { short, ...option }]) =>
    [name, short && !claimed.has(short) ? { ...option, short } : option]);
  return { ...Object.fromEntries(shared), ...own };
}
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

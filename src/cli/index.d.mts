// The plugin typecheck consumes the registry without pulling in the CLI execution graph.
import type { CliCommand } from "./types.js";

export const cliCommands: readonly CliCommand[];
export const commandsByName: ReadonlyMap<string, CliCommand>;
export const commandPrefixes: ReadonlySet<string>;
export const SF_JSON_COMMANDS: ReadonlySet<string>;
export function matchBuiltin(positionals: string[]): CliCommand | undefined;
export function subcommandError(command: string): string | undefined;

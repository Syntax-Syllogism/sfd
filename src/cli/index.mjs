import help from "./help.mjs";
import query from "./query.mjs";
import apex from "./apex.mjs";
import rest from "./rest.mjs";
import describe from "./describe.mjs";
import impact from "./impact.mjs";
import record from "./record.mjs";
import listMetadataTypes from "./list-metadata-types.mjs";
import listMetadata from "./list-metadata.mjs";
import deploy from "./deploy.mjs";
import retrieve from "./retrieve.mjs";
import tracking from "./tracking.mjs";
import apexTest from "./test.mjs";
import logs from "./logs.mjs";
import logsGet from "./logs-get.mjs";
import org from "./org.mjs";
import orgList from "./org-list.mjs";
import hook from "./hook.mjs";
import agentsSnippet from "./agents-snippet.mjs";
import agentsInstall from "./agents-install.mjs";
import discover from "./discover.mjs";
import op from "./op.mjs";
import pluginList from "./plugin-list.mjs";
import jobStatus from "./job-status.mjs";
import jobWait from "./job-wait.mjs";
import jobCancel from "./job-cancel.mjs";
import jobList from "./job-list.mjs";
import start from "./start.mjs";
import stop from "./stop.mjs";
import status from "./status.mjs";
import reload from "./reload.mjs";
import pluginInit from "./plugin-init.mjs";
import pluginCheck from "./plugin-check.mjs";
import pluginParity from "./plugin-parity.mjs";

// Keep this import graph synchronous and free of the client for hook consumers.
export const cliCommands = Object.freeze([
  help, query, apex, rest, describe, impact, record, listMetadataTypes, listMetadata,
  deploy, retrieve, tracking, apexTest, logs, logsGet, org, orgList, hook, agentsSnippet,
  agentsInstall, discover, op, pluginList, jobStatus, jobWait, jobCancel, jobList, start, stop, status, reload, pluginInit, pluginCheck, pluginParity
]);

export const commandsByName = new Map(cliCommands.map(command => [command.name, command]));
export const commandPrefixes = new Set(cliCommands.map(({ name }) => name.split(" ")[0]));
export const SF_JSON_COMMANDS = new Set(cliCommands.filter(command => command.options?.["sf-json"]).map(command => command.name));

/** @param {string[]} positionals */
export function matchBuiltin([command, subcommand]) {
  return commandsByName.get(`${command} ${subcommand}`) ?? commandsByName.get(command);
}

/** @param {string} command */
export function subcommandError(command) {
  return cliCommands.find(entry => entry.subcommandError && entry.name.startsWith(`${command} `))?.subcommandError;
}

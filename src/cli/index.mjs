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
import * as orgAssign from "./org-assign.mjs";
import * as agentLifecycle from "./agent-lifecycle.mjs";
import * as agentTest from "./agent-test.mjs";
import * as agentPreview from "./agent-preview.mjs";

// Keep this import graph synchronous and free of the client for hook consumers.
export const cliCommands = Object.freeze([
  help, query, apex, rest, describe, impact, record, listMetadataTypes, listMetadata,
  deploy, retrieve, tracking, apexTest, logs, logsGet, org, orgList,
  orgAssign.permset, orgAssign.permsetLicense,
  agentLifecycle.activate, agentLifecycle.deactivate, agentLifecycle.create, agentLifecycle.validate, agentLifecycle.publish,
  agentTest.list, agentTest.run, agentTest.results, agentTest.resume, agentTest.create,
  agentPreview.start, agentPreview.send, agentPreview.end, agentPreview.sessions, hook, agentsSnippet,
  agentsInstall, discover, op, pluginList, jobStatus, jobWait, jobCancel, jobList, start, stop, status, reload, pluginInit, pluginCheck, pluginParity
]);

export const commandsByName = new Map(cliCommands.map(command => [command.name, command]));
export const commandPrefixes = new Set(cliCommands.map(({ name }) => name.split(" ")[0]));
export const SF_JSON_COMMANDS = new Set(cliCommands.filter(command => command.options?.["sf-json"]).map(command => command.name));

const MAX_WORDS = Math.max(...cliCommands.map(({ name }) => name.split(" ").length));

/**
 * The command with the longest name the arguments start with.
 * @param {string[]} positionals
 */
export function matchBuiltin(positionals) {
  const words = [];
  for (const word of positionals.slice(0, MAX_WORDS)) {
    if (word.startsWith("-") || word.includes(" ")) break;
    words.push(word);
  }
  for (; words.length; words.pop()) {
    const command = commandsByName.get(words.join(" "));
    if (command) return command;
  }
  return undefined;
}

/** @param {string} command */
export function subcommandError(command) {
  return cliCommands.find(entry => entry.subcommandError && entry.name.startsWith(`${command} `))?.subcommandError;
}

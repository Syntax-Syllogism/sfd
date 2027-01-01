import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { assignmentStatus } from "./format.mjs";
export { SF_JSON_COMMANDS } from "./cli/index.mjs";

export const REDACTED_TOKEN = "[REDACTED] Use 'sf org auth show-access-token' to view";
export const orgWarnings = (/** @type {string} */ command) => [`Secrets are now hidden from 'sf ${command}' command output. Use the 'sf org auth' commands instead. As a temporary workaround, you can set SF_TEMP_SHOW_SECRETS=true to render these secrets. This workaround will be removed in an upcoming release.`];
/**
 * @param {Record<string, any>} source
 * @param {string} fields
 */
export function pick(source, fields) {
  return Object.fromEntries(fields.split(' ').filter(key => source[key] !== undefined).map(key => [key, source[key]]));
}
const displayFields = 'id devHubId apiVersion instanceUrl username clientId status connectedStatus expirationDate createdBy edition namespace orgName createdDate signupUsername alias';
const listFields = 'alias clientId connectedStatus defaultMarker instanceApiVersion instanceApiVersionLastRetrieved instanceName instanceUrl isDefaultDevHubUsername isDefaultUsername isDevHub isSandbox isScratch lastUsed loginUrl name namespacePrefix orgEdition orgId tracksSource trailExpirationDate username attributes created createdBy createdDate createdOrgInstance devHubId devHubOrgId devHubUsername edition expirationDate isExpired namespace orgName signupUsername status';
/** @type {(raw: Record<string, any>) => Record<string, any>} */
export const orgEntry = raw => ({ ...pick(raw, listFields), accessToken: REDACTED_TOKEN });
const assignments = (/** @type {any} */ { successes, failures }) => ({ successes, failures });
// The agent operations already return sf's result shapes under `data`.
const data = (/** @type {any} */ raw) => raw.data;
// The raw values are daemon results whose shape depends on the command.
/** @type {Record<string, (raw: any) => any>} */
export const sfJson = {
  query(raw) { const result = { ...raw }; if (result.done) delete result.nextRecordsUrl; return result; },
  describe: raw => raw,
  apex(raw) {
    return { success: raw.success, compiled: raw.compiled, compileProblem: raw.compileProblem ?? '', exceptionMessage: raw.exceptionMessage ?? '', exceptionStackTrace: raw.exceptionStackTrace ?? '', line: raw.line ?? -1, column: raw.column ?? -1, logs: raw.logs ?? '' };
  },
  org: raw => ({ ...pick(raw, displayFields), accessToken: REDACTED_TOKEN }),
  orgList(raw) {
    /** @type {Record<string, Record<string, any>[]>} */
    const result = { other: [], sandboxes: [], nonScratchOrgs: [], devHubs: [], scratchOrgs: [] };
    for (const data of raw.orgs) {
      const entry = orgEntry(data);
      if (entry.isScratch) result.scratchOrgs.push(entry);
      else {
        result.nonScratchOrgs.push(entry);
        if (entry.isDevHub) result.devHubs.push(entry);
        if (entry.isSandbox) result.sandboxes.push(entry);
        if (!entry.isDevHub && !entry.isSandbox) result.other.push(entry);
      }
    }
    return result;
  },
  orgAssignPermset: assignments,
  orgAssignPermsetLicense: assignments,
  agentActivate: data, agentDeactivate: data, agentCreate: data,
  agentValidateBundle: data, agentPublishBundle: data,
  agentTestList: data, agentTestRun: data, agentTestResults: data, agentTestResume: data, agentTestCreate: data,
  agentPreviewStart: data, agentPreviewSend: data, agentPreviewEnd: data, agentPreviewSessions: data
};
/** @type {Record<string, string>} */
const contexts = { query: 'DataSoqlQueryCommand', describe: 'Describe', apex: 'Run', org: 'OrgDisplayCommand', orgList: 'OrgListCommand',
  orgAssignPermset: 'AssignPermSetCommand', orgAssignPermsetLicense: 'AssignPermSetLicenseCommand',
  agentActivate: 'AgentActivate', agentDeactivate: 'AgentDeactivate', agentCreate: 'AgentCreate',
  agentValidateBundle: 'AgentValidateAuthoringBundle', agentPublishBundle: 'AgentPublishAuthoringBundle',
  agentTestList: 'AgentTestList', agentTestRun: 'AgentTestRun', agentTestResults: 'AgentTestResults', agentTestResume: 'AgentTestResume',
  agentTestCreate: 'AgentTestCreate', agentPreviewStart: 'AgentPreviewStart', agentPreviewSend: 'AgentPreviewSend',
  agentPreviewEnd: 'AgentPreviewEnd', agentPreviewSessions: 'AgentPreviewSessions' };
// The exit codes `@salesforce/plugin-agent` gives its failures, which differ
// from sfd's own. Only --sf-json uses them; text mode exits 1.
const AGENT_EXIT_CODES = /** @type {Record<string, number>} */ ({
  AgentNotFound: 2, TestNotFound: 2, JobNotFound: 2, SpecFileNotFound: 2, PreviewSessionNotFound: 2, PreviewSessionInvalid: 2,
  ActivationFailed: 4, DeactivationFailed: 4, ListRetrievalFailed: 4, TestStartFailed: 4, TestPollFailed: 4, ResultsRetrievalFailed: 4,
  DeploymentFailed: 4, PreviewStartFailed: 4, PreviewSendFailed: 4, PreviewEndFailed: 4,
  PreviewSessionAmbiguous: 5
});
/**
 * @param {string} command
 * @param {any} error
 * @param {number} [exitCode]
 */
export function sfError(command, error, exitCode = 1) {
  // Exit 4 is sfd's approval gate, or an agent command's failed call; both go by name.
  const name = exitCode === 4 ? error.name : error.errorCode ?? error.name ?? 'Error';
  const context = contexts[command] ?? command;
  return { name, message: error.message, exitCode, context, ...(error.data ? { data: error.data } : error.errorCode ? { data: { message: error.message, errorCode: error.errorCode } } : {}), ...(error.actions ? { actions: error.actions } : {}), warnings: /** @type {string[]} */ ([]), code: error.errorCode ? '1' : name, status: exitCode, commandName: context };
}
/**
 * The flags sf refuses to run without under --json. oclif's own checks (`oclif`,
 * `oneOf`) report `Error` and exit 2, all at once. plugin-agent's (`plugin`)
 * report MissingRequiredFlagsError and exit 1, one at a time.
 * @type {Record<string, { plugin?: string[], says?: string, oclif?: string[], oneOf?: string[] }>}
 */
const SF_REQUIRED_FLAGS = {
  orgAssignPermset: { oclif: ['name'] },
  orgAssignPermsetLicense: { oclif: ['name'] },
  agentActivate: { plugin: ['api-name'] },
  agentDeactivate: { plugin: ['api-name'] },
  agentCreate: { plugin: ['name', 'spec'] },
  agentValidateBundle: { plugin: ['api-name'], says: 'Required flag(s) missing' },
  agentPublishBundle: { plugin: ['api-name'], says: 'Required flag(s) missing' },
  agentTestRun: { plugin: ['api-name'], says: 'When using --json, you must also specify the required flag(s)' },
  agentTestCreate: { plugin: ['api-name', 'spec'] },
  agentTestResults: { oclif: ['job-id'] },
  agentTestResume: { oneOf: ['job-id', 'use-most-recent'] },
  agentPreviewStart: { oneOf: ['api-name', 'authoring-bundle'] },
  agentPreviewSend: { oneOf: ['api-name', 'authoring-bundle'], oclif: ['utterance'] },
  agentPreviewEnd: { oneOf: ['api-name', 'authoring-bundle'] }
};
/**
 * sf's envelope for a call that lacks a required flag, if this one does.
 * @param {string} command
 * @param {Record<string, unknown>} values
 */
export function sfMissingFlags(command, values) {
  const { plugin = [], says = 'Missing required flags', oclif = [], oneOf } = SF_REQUIRED_FLAGS[command] ?? {};
  const absent = (/** @type {string} */ flag) => !values[flag];
  const first = plugin.find(absent);
  if (first) return sfError(command, { name: 'MissingRequiredFlagsError', message: `${says}: ${first}.` });
  const choice = oneOf?.every(absent) ? `Exactly one of the following must be provided: ${oneOf.map(flag => `--${flag}`).join(', ')}` : undefined;
  // `preview end` checks its pair itself, and --all needs neither.
  if (command === 'agentPreviewEnd') return choice && !values.all ? sfError(command, { name: 'ExactlyOneRequired', message: choice }, 2) : undefined;
  const problems = [...(choice ? [choice] : []), ...oclif.filter(absent).map(flag => `Missing required flag ${flag}`)];
  if (!problems.length) return undefined;
  const message = `The following ${problems.length > 1 ? 'errors' : 'error'} occurred:\n  ${problems.join('\n  ')}\nSee more help with --help`;
  return sfFlagError(command, message);
}
/** oclif's own refusal of a command line. @param {string} command @param {string} message */
const sfFlagError = (command, message) => ({ ...sfError(command, { name: 'Error', message }, 2), code: '2' });
/**
 * Integer flags oclif parses before any command check.
 * @type {Record<string, string[]>}
 */
const SF_INTEGER_FLAGS = { agentActivate: ['version'] };
/**
 * sf's envelope for an integer flag whose value its parser refuses.
 * @param {string} command
 * @param {Record<string, unknown>} values
 */
export function sfInvalidInteger(command, values) {
  for (const flag of SF_INTEGER_FLAGS[command] ?? []) {
    const value = values[flag];
    if (typeof value === 'string' && !/^-?\d+$/.test(value)) {
      return sfFlagError(command, `Parsing --${flag} \n\tExpected an integer but received: ${value}\nSee more help with --help`);
    }
  }
  return undefined;
}
/**
 * The files sf checks while it parses its flags, so before it misses any flag.
 * @type {Record<string, { flag: string, says: string }>}
 */
const SF_EXISTING_FILES = {
  agentCreate: { flag: 'spec', says: 'Please enter an existing agent spec (yaml) file' },
  agentTestCreate: { flag: 'spec', says: 'Enter an existing test spec YAML file' }
};
/**
 * sf's envelope for a call that names a file it needs and cannot find.
 * @param {string} command
 * @param {Record<string, unknown>} values
 * @param {string} cwd
 */
export function sfMissingFile(command, values, cwd) {
  const { flag, says } = SF_EXISTING_FILES[command] ?? {};
  const file = /** @type {string | undefined} */ (values[flag]);
  if (!file || existsSync(resolve(cwd, file))) return undefined;
  return sfFlagError(command, `Parsing --${flag} \n\t${says}\nSee more help with --help`);
}
/**
 * @param {string} command
 * @param {any} response
 */
export function sfEnvelope(command, response) {
  if (response.status !== 0) {
    const failed = command.startsWith('agent') ? AGENT_EXIT_CODES[response.name] ?? 1 : 1;
    return sfError(command, response, response.exitCode === 4 ? 4 : response.name === 'UsageError' || response.name === 'NamedOrgNotFoundError' ? 2 : failed);
  }
  const { error, exitCode, warnings = [] } = response.result ?? {};
  // An operation that failed after doing work reports it in its result.
  if (command.startsWith('agent') && error) return { ...sfError(command, error, exitCode ?? 1), warnings };
  const result = sfJson[command](response.result);
  // sf's `test results` succeeds whatever its cases say; only `run` and `resume` set its exit code.
  if (command.startsWith('agent')) return { status: command === 'agentTestResults' ? 0 : exitCode ?? 0, result, warnings };
  if (command.startsWith('orgAssign')) return { status: assignmentStatus(result), result, warnings };
  if (command === 'apex' && (!result.compiled || !result.success)) {
    result.line = String(result.line); result.column = String(result.column);
    const name = result.compiled ? 'executeRuntimeFailure' : 'executeCompileFailure';
    const message = result.compiled ? `Execution failed at this code:\n\n${result.exceptionMessage}` : `Compilation failed at Line ${result.line} column ${result.column} with the error:\n\n${result.compileProblem}`;
    return sfError(command, { name, message, data: result });
  }
  return { status: 0, result, warnings: command === 'org' || command === 'orgList' ? orgWarnings(command === 'org' ? 'org display' : 'org list') : [] };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sfEnvelope, sfMissingFlags, orgEntry } from '../src/sf-json.mjs';
const directory = new URL('./fixtures/sf-json/', import.meta.url);
const fixture = name => JSON.parse(readFileSync(new URL(`${name}.json`, directory), 'utf8'));
for (const name of ['query', 'query-tooling', 'query-relationship', 'describe', 'apex-success', 'org-display-nonscratch', 'org-display-scratch', 'org-list', 'org-list-all', 'org-list-regular']) test(`sf contract: ${name}`, () => {
  const expected = fixture(name);
  const command = name.startsWith('org-list') ? 'orgList' : name.startsWith('org-display') ? 'org' : name.startsWith('apex') ? 'apex' : name.startsWith('query') ? 'query' : name;
  const raw = command === 'orgList' ? { orgs: [...expected.result.nonScratchOrgs, ...expected.result.scratchOrgs].map(row => ({ ...row, accessToken: 'secret', refreshToken: 'refresh', clientSecret: 'client' })) } : { ...expected.result, ...(command === 'org' ? { accessToken: 'secret', refreshToken: 'refresh' } : {}) };
  assert.deepEqual(sfEnvelope(command, { status: 0, result: raw }), expected);
});
for (const name of ['apex-compile-error', 'apex-exception', 'query-error', 'org-display-bad-alias']) test(`sf failure capture: ${name}`, () => {
  const { stack, cause, ...expected } = fixture(name);
  const command = name.startsWith('apex') ? 'apex' : name.startsWith('query') ? 'query' : 'org';
  const response = command === 'apex' ? { status: 0, result: expected.data } : { ...expected, errorCode: expected.data?.errorCode };
  assert.deepEqual(sfEnvelope(command, response), expected);
});
test('group sandbox and dev hub entries and reject unknown auth fields', () => {
  const entry = orgEntry({ username: 'safe', isSandbox: true, isDevHub: true, accessToken: 'secret', refreshToken: 'refresh', clientSecret: 'client', sfdxAuthUrl: 'force://secret' });
  const result = sfEnvelope('orgList', { status: 0, result: { orgs: [entry] } });
  assert.equal(result.result.sandboxes.length, 1);
  assert.equal(result.result.devHubs.length, 1);
  assert.equal(result.result.nonScratchOrgs.length, 1);
  assert.deepEqual(result.result.other, []);
  assert.doesNotMatch(JSON.stringify(result), /"secret"|"refresh"|clientSecret|force:\/\//);
});
test('captures contain no token patterns or auth URLs', () => {
  for (const name of readdirSync(directory).filter(name => name.endsWith('.json'))) assert.doesNotMatch(readFileSync(new URL(name, directory), 'utf8'), /00D[A-Za-z0-9]+!|force:\/\//);
});
for (const [name, command] of [
  ['org-assign-permset', 'orgAssignPermset'], ['org-assign-permset-partial', 'orgAssignPermset'],
  ['org-assign-permsetlicense-duplicate', 'orgAssignPermsetLicense'], ['agent-activate', 'agentActivate'], ['agent-preview-send', 'agentPreviewSend']
]) test(`sf success shape: ${name}`, () => {
  const expected = fixture(name);
  const result = command.startsWith('agent') ? { data: expected.result, warnings: expected.warnings, agent: 'Fixture_Agent' } : { ...expected.result, warnings: expected.warnings };
  assert.deepEqual(sfEnvelope(command, { status: 0, result }), expected);
});
test('sf failure shape: agent-activate-not-found', () => {
  const expected = fixture('agent-activate-not-found');
  assert.deepEqual(sfEnvelope('agentActivate', { status: 1, name: 'AgentNotFound', message: expected.message }), expected);
});
test('a bulk assignment in which everything failed exits 1', () => {
  assert.equal(sfEnvelope('orgAssignPermset', { status: 0, result: { successes: [], failures: [{ name: 'u', message: 'no' }] } }).status, 1);
});
// A missing flag or file reads as sf reports it: name, code, message and exit status.
for (const [name, args] of [
  ['org-assign-permset-usage', ['org', 'assign', 'permset']],
  ['org-assign-permsetlicense-usage', ['org', 'assign', 'permsetlicense']],
  ['agent-activate-usage', ['agent', 'activate']],
  ['agent-activate-bad-version-usage', ['agent', 'activate', '-n', 'Demo', '--version', 'abc']],
  ['agent-deactivate-usage', ['agent', 'deactivate']],
  ['agent-create-usage', ['agent', 'create']],
  ['agent-create-spec-usage', ['agent', 'create', '--name', 'A']],
  ['agent-create-bad-spec-usage', ['agent', 'create', '--name', 'A', '--api-name', 'Tx', '--spec', 'missing.yaml']],
  // sf checks the file before it misses a flag.
  ['agent-create-bad-spec-usage', ['agent', 'create', '--spec', 'missing.yaml']],
  ['agent-create-bad-spec-usage', ['agent', 'create', '--preview', '--spec', 'missing.yaml']],
  ['agent-validate-usage', ['agent', 'validate', 'authoring-bundle']],
  ['agent-publish-usage', ['agent', 'publish', 'authoring-bundle']],
  ['agent-test-run-usage', ['agent', 'test', 'run']],
  ['agent-test-create-usage', ['agent', 'test', 'create']],
  ['agent-test-create-spec-usage', ['agent', 'test', 'create', '--api-name', 'Tx']],
  ['agent-test-create-bad-spec-usage', ['agent', 'test', 'create', '--api-name', 'Tx', '--spec', 'missing.yaml']],
  // sf checks the file before it misses a flag.
  ['agent-test-create-bad-spec-usage', ['agent', 'test', 'create', '--spec', 'missing.yaml']],
  ['agent-test-results-usage', ['agent', 'test', 'results']],
  ['agent-test-resume-usage', ['agent', 'test', 'resume']],
  ['agent-preview-start-usage', ['agent', 'preview', 'start']],
  ['agent-preview-send-usage', ['agent', 'preview', 'send', '--api-name', 'A']],
  ['agent-preview-send-agent-usage', ['agent', 'preview', 'send', '-u', 'hi']],
  ['agent-preview-send-bare-usage', ['agent', 'preview', 'send']],
  ['agent-preview-end-usage', ['agent', 'preview', 'end']]
]) test(`sf usage contract: ${args.join(' ')}`, () => {
  const project = mkdtempSync(join(tmpdir(), 'sfd-usage-'));
  writeFileSync(join(project, 'sfdx-project.json'), '{}');
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/sfd.mjs', import.meta.url)), ...args, '-o', 'x', '--sf-json'],
    { cwd: project, env: { ...process.env, SFD_RUNTIME_DIR: join(project, 'runtime') }, encoding: 'utf8' });
  const expected = fixture(name);
  assert.deepEqual(JSON.parse(run.stdout), expected, run.stderr);
  assert.equal(run.status, expected.exitCode, run.stderr);
});
test('a call with its required flags is not refused as missing one', () => {
  for (const [command, values] of [
    ['agentTestResume', { 'use-most-recent': true }], ['agentPreviewEnd', { all: true }],
    ['agentPreviewSend', { utterance: 'hi', 'authoring-bundle': 'B' }], ['orgAssignPermset', { name: ['A'] }], ['query', {}]
  ]) assert.equal(sfMissingFlags(command, values), undefined, command);
});

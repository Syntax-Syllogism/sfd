# sf `--json` contract fixtures

Recorded from `@salesforce/cli/2.147.7` (node v24.14.0) on 2026-10-22 against a
Developer Edition scratch org and a Dev Hub, then anonymized: usernames, org and
record IDs, instance hosts and local paths are replaced with placeholders, and
`describe.json` is trimmed to 4 fields and 2 child relationships. Tokens were
never captured: sf 2.147 already prints the placeholder
`[REDACTED] Use 'sf org auth show-access-token' to view` for `accessToken` in
`org display` and `org list`, which is kept as recorded.

| File | Command |
| --- | --- |
| `query.json` | `sf data query -q "SELECT Id, Name FROM Account ORDER BY Name LIMIT 2" --json` |
| `query-relationship.json` | same with `Owner.Name` |
| `query-tooling.json` | `sf data query -q "SELECT Id, Name FROM ApexClass ..." --use-tooling-api --json` |
| `query-error.json` | `sf data query -q "SELECT Bogus__c FROM Account" --json` (exit 1) |
| `describe.json` | `sf sobject describe -s Account --json` (trimmed) |
| `apex-success.json` | `sf apex run -f ok.apex --json` with `System.debug(1);` |
| `apex-compile-error.json` | `Integer x = ;` (exit 1) |
| `apex-exception.json` | `Integer x = 1/0;` (exit 1) |
| `org-display-scratch.json` | `sf org display -o <scratch> --json` |
| `org-display-nonscratch.json` | `sf org display -o <devhub> --json` |
| `org-display-bad-alias.json` | `sf org display -o nope-not-an-org --json` (exit 2) |
| `org-list.json`, `org-list-all.json` | `sf org list [--all] --json` (identical here: no expired orgs) |

Error envelopes keep sf's `stack`, `cause` and `data` as recorded; sfd's
converters are not expected to reproduce `stack` or `cause`.

`org-list-regular.json` is a synthetic contract fixture derived from the
non-scratch entry in `org-list.json`, with `isDevHub` and default-hub fields
set to false. It covers an org that is neither scratch, sandbox nor Dev Hub,
which the captured environment did not contain. Its membership in both `other`
and `nonScratchOrgs` follows the installed sf 2.147.7
`@salesforce/plugin-org/lib/shared/orgListUtil.js` grouping filters. It is not
a new live-org capture.

## Assignment and Agentforce captures

The `org-assign-*.json` and `agent-*.json` files were recorded from
`@salesforce/cli/2.162.7` (`@salesforce/plugin-user` 6.1.3,
`@salesforce/plugin-agent` 2.5.1) on 2027-01-01 against a scratch org with
Agentforce enabled, with `--json` added to each command. Usernames, record,
session and run IDs, and local paths are replaced with placeholders; `stack` and
`cause` are dropped; the generated definition in `agent-create-preview.json` is
trimmed to one utterance, topic and action. No `agent-create.json` capture of a
saved agent succeeded: the org answered with `isSuccess: false`, which is kept.

`test/ops-agent.test.mjs` runs each sfd operation against stand-in libraries
that return what these runs show, and compares the whole envelope.
`test/sf-json.test.mjs` runs the command line for the `*-usage.json` files, which
are refusals of a missing flag or file, and compares the whole envelope and exit
status. Those not taken from the scratch org were recorded from the same versions
on 2027-01-01 with `-o <devhub>`; sf refuses them before it calls the org.
`agent-test-create-bad-spec-usage.json` is `sf agent test create --spec
missing.yaml`, which sf refuses alike with or without `--api-name`.
`agent-create-bad-spec-usage.json` is `sf agent create --spec missing.yaml`,
which sf refuses alike with or without `--name`, `--api-name` and `--preview`.
`agent-activate-bad-version-usage.json` is `sf agent activate -n Demo --version
abc --json`, which sf refuses at flag parse time.

sfd's output differs from sf's in these ways:

| Case | sf | sfd |
| --- | --- | --- |
| Command hints in messages and `actions` | `sf agent ...` | `sfd agent ...` |
| "No record found" for an unknown `--on-behalf-of` user | sf's query text | sfd's query text |
| Usage errors other than missing flags, missing spec files and `--version` integer parse errors (bad value, conflicting flags) | varies by command | `UsageError`, exit 2 |
| Failures | `stack`, `cause` | omitted |

---
name: sfd
description: Use sfd for compact Salesforce queries, metadata deploys, Apex tests, and debug logs. Also covers permission set assignment and Agentforce agent commands. Applies when choosing a Salesforce org, investigating a record or failed test, or checking a source change before deployment.
---

# Salesforce workflows with sfd

Use `sfd --help` for the installed command list and `sfd help <command>` for
options and examples. Run project operations from a Salesforce project.

## Choose the org

Run `sfd org list` to see authenticated orgs and `sfd org -o qa-sandbox` to
verify the target. An explicit `-o <alias>` takes precedence over
`SF_TARGET_ORG`, the nearest local `.sf/config.json`, and the global Salesforce
CLI config. Use an explicit alias when validating or deploying a change.

## Read data and metadata

```bash
sfd query "SELECT Id, Name FROM Account ORDER BY Name" --csv --limit 200 -o qa-sandbox
sfd query "SELECT Id, Name FROM ApexClass WHERE Name = 'AccountService'" --tooling -o qa-sandbox
sfd describe Account -o qa-sandbox
sfd list-metadata -m ApexClass -o qa-sandbox
```

Use `--all` on queries to include deleted and archived records. Use
`--no-limit` when you need every matching row. Check the truncation message
before drawing conclusions from a limited result. `--json` returns the sfd
result. On supported commands, `--sf-json` provides the Salesforce CLI envelope.

## Validate source and investigate failures

```bash
sfd deploy -m ApexClass:AccountService -m ApexClass:AccountServiceTest --check-only -l RunSpecifiedTests -t AccountServiceTest -o qa-sandbox
sfd test -t AccountServiceTest.createsAccount --logs -o qa-sandbox
sfd logs --count 10 -o qa-sandbox
sfd logs get latest -o qa-sandbox
```

Use `-d <path>` for source files or directories and `-m <Type:Name>` for specific
metadata. Use `--check-only` for validation. A deployment that applies changes
is subject to the org's write policy. Run a whole test class with
`sfd test -n AccountServiceTest`. Use `--async` on `deploy`, `test` or plugin
operations to return a job ID, then check it with `sfd job status <id>`,
`sfd job wait <id> [--timeout <min>]`, `sfd job cancel <id>`, or `sfd job list`.
Canceling a running deploy job is an org write: on a production or unknown org it
exits 4 and needs the user's approval, like the deploy itself.
Use a log ID from `sfd logs` to select a
specific transaction and `--full` on `logs get` when you need the raw log.

## Assign access and work with Agentforce agents

```bash
sfd org assign permset -n Sales_Agent -b qa.user@example.com -o qa-sandbox
sfd agent validate authoring-bundle -n Service_Bot -o qa-sandbox
sfd agent preview start --authoring-bundle Service_Bot --simulate-actions -o qa-sandbox
sfd agent preview send --authoring-bundle Service_Bot -u "Where is my order?" -o qa-sandbox
sfd agent test run -n Service_Bot_Tests -w 10 -o qa-sandbox
```

Assignment, activation, publishing, test runs and preview messages are org
writes. Bulk assignment exits 68 when only some succeed; read which ones failed
before retrying. `sfd agent ...` manages Salesforce Agentforce agents; `sfd
agents ...` installs instructions for coding agents.

## Handle exit statuses

- **0** means success.
- **1** means the operation failed. Read the Salesforce error or test failure.
- **2** means invalid usage. Check `sfd <command> --help`.
- **3** means a daemon error. Inspect `sfd status` and the log path from stderr.
- **4** means approval is required or policy denied the operation. Read the
  decision and follow the approval instructions before retrying.
- **68** means partial success: some assignments or preview sessions succeeded
  and others failed. Read which ones failed (with `--sf-json`) before retrying.

Use `sfd help safety` for the effects policy and approval flow. If an operation
is unsupported, use `sf … --json` and select the fields you need.

The optional hook is useful when an agent already emits `sf` commands and you
want supported invocations rewritten automatically. Run `sfd help agent-hooks`
for supported agents, shell modes and rewrite rules.

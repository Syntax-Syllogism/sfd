---
name: sfd
description: Use sfd for compact Salesforce queries, metadata deploys, Apex tests, and debug logs. Applies when choosing a Salesforce org, investigating a record or failed test, or checking a source change before deployment.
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

## Handle exit statuses

- **0** means success.
- **1** means the operation failed. Read the Salesforce error or test failure.
- **2** means invalid usage. Check `sfd <command> --help`.
- **3** means a daemon error. Inspect `sfd status` and the log path from stderr.
- **4** means approval is required or policy denied the operation. Read the
  decision and follow the approval instructions before retrying.

Use `sfd help safety` for the effects policy and approval flow. If an operation
is unsupported, use `sf … --json` and select the fields you need.

The optional hook is useful when an agent already emits `sf` commands and you
want supported invocations rewritten automatically. Run `sfd help agent-hooks`
for supported agents, shell modes and rewrite rules.

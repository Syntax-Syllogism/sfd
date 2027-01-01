---
title: Agentforce agents
description: "Create, validate, publish, activate, test and preview Agentforce agents with sfd agent, including exit codes, cached run and session ids, and the project files they write."
---

`sfd agent` covers the Agentforce agent lifecycle: create an agent from a spec, compile and publish its authoring bundle, activate it, run its tests, and chat with it in a preview session. Each subcommand maps to an operation that `@salesforce/agents` runs through the warm daemon. The library is loaded lazily through `ctx.agents()` in `src/handlers.mjs`, so other commands do not pay for it. If the installed `sf` has no agents library, only the agent operations fail; the rest of sfd keeps working.

## Commands

| Command | What it does | Gated by policy |
| --- | --- | --- |
| `agent activate -n <api-name> [--version <n>]` | Activate a version. Without `--version`, picks the latest version that is not Active and warns. | Yes (`confirm`) |
| `agent deactivate -n <api-name>` | Deactivate the agent's active version. | Yes (`confirm`) |
| `agent create --name <label> --spec <yaml> [--api-name <name>] [--preview]` | Build an agent from a spec. `--preview` writes the generated definition to a JSON file and saves nothing. | Yes (`confirm`) |
| `agent validate authoring-bundle -n <api-name>` | Compile an authoring bundle in the project. Does not publish. | No (read) |
| `agent publish authoring-bundle -n <api-name> [--skip-retrieve] [-v \| --concise]` | Compile, then publish the bundle. `-v` lists the components; `--concise` prints a short summary. `-v` and `--concise` cannot be combined. | Yes (`confirm`) |
| `agent test list` | List the org's agent tests. Shows whether each test uses Testing Center or Agentforce Studio. | No (read) |
| `agent test create -n <api-name> --spec <yaml> [--preview] [--force-overwrite]` | Write a test definition under the project and deploy it. `--preview` writes the XML only. Refuses to replace an existing definition without `--force-overwrite`. | Yes (`confirm`) |
| `agent test run -n <api-name> [-w <minutes>]` | Start a test run. Without `-w`, it returns at once with a run id (status `NEW`). | Yes (`confirm`) |
| `agent test resume -i <job-id>` or `-r` | Wait for a started run. `-r` uses the most recent run from the cache. `-w` defaults to 5 minutes. | No (read) |
| `agent test results -i <job-id>` | Read a run's results without waiting. | No (read) |
| `agent preview start` | Start a preview session. Needs `-n <api-name>` or `--authoring-bundle` (with `--use-live-actions` or `--simulate-actions`). | Yes (`confirm`) |
| `agent preview send -u <utterance>` | Send a message. Needs `-n` or `--authoring-bundle`, and `--session-id` when the agent has several sessions. | Yes (`confirm`) |
| `agent preview end` | End a session by `--session-id`, or every session of an agent with `-n`. `--all -p` ends every cached session. | Yes (`confirm`) |
| `agent preview sessions` | List the project's cached preview sessions. Reads local files and needs no org. | No (local read) |

Every `agent` command takes `--sf-json` for sf-compatible output (see below). Run `sfd help agent <command>` for the full option list. The entries in the command registry are in `src/cli/agent-*.mjs`.

## Lifecycle

A typical run goes create, validate, publish, activate:

```bash
sfd agent create --name "Order Helper" --spec agent-spec.yaml
sfd agent validate authoring-bundle -n Order_Helper
sfd agent publish authoring-bundle -n Order_Helper
sfd agent activate -n Order_Helper
```

- `create` reads a YAML spec. Required keys are `agentType` (`customer` or `internal`), `role`, `companyName`, `companyDescription` and `topics`. `tone` is `formal`, `casual` or `neutral`. `companyWebsite`, `agentUser` (looked up by Username) and `enrichLogs` are optional. `--api-name` must start with a letter, use only letters, digits and underscores, end with a letter or digit, and be at most 80 characters. Without `--api-name`, sfd generates one from `--name` with the same rule sf uses. `sf` asks for it instead, even with `--json`, so the rewriter leaves `sf agent create` without `--api-name` to `sf`.
- `create --preview` writes `<ApiName>_Preview_<ISO-time>.json` into the current directory and saves nothing to the org.
- `validate` and `publish` compile the bundle first. A compile error comes back as a `CompileAgentScriptError` with exit 1, and `publish` stops before it deploys anything.
- `publish` waits up to 33 minutes by default, and counts the components retrieved and deployed from the library's lifecycle events.
- `activate` without `--version` picks the latest available version. If the agent has only one version, that one is used. Otherwise it picks the latest version that is not Active. Either way it prints a warning. `Copilot_for_Salesforce` is refused because it is a default agent. `sf` asks which version to activate unless `--json` is given, so the rewriter leaves `sf agent activate` with neither `--version` nor `--json` to `sf`.

## Tests

`agent test run` starts a run and returns a run id. Without `-w`, the command returns straight away with status `NEW` and the message to read it with `sfd agent test resume -i <id>`. With `-w <minutes>`, it polls until the run completes or the wait expires. An expired wait returns status `IN_PROGRESS`, and the run stays cached so you can resume it.

Run ids are cached in `agent-test-cache.json` in the sf global state folder, with a 7-day TTL. sf reads the same file. `resume -r` takes the most recent cached run. For a cached run, the result format and output directory saved by `run` win over `--result-format` and `-d` on `resume`, as they do in sf. The saved output directory is resolved against the directory you ran the command from. A run leaves the cache only after its results have been formatted and written, so if writing fails, fix the directory and resume it.

Results print as `json`, `human`, `junit` or `tap` (`--result-format`). When a completed `run` or `resume` prints the report, stdout holds only the report and the run id goes to stderr. With `-d <dir>`, sfd writes `test-result-<runId>.<txt|json|xml>` into that directory. Testing Center and Agentforce Studio tests report in different shapes, and `--test-runner testing-center|agentforce-studio` selects the parser. The JUnit report for an Agentforce Studio run has one `testcase` per test case, with at most one `failure` that lists the failed scorers. `sf` puts its `failure` elements directly under `testsuite`, which JUnit readers can reject or count as no tests. So that a scorer name or value cannot corrupt a Studio report, TAP test point descriptions show control characters and line breaks as spaces, `#` as `＃` and a trailing `{` as `(`, and JUnit shows characters that XML 1.0 forbids as `U+FFFD`.

The exit code for `test run`, `resume` and `results` is 1 when any Testing Center test case has status `ERROR`, and the human report marks that case `ERROR`. A test case with a `FAILURE` result still exits 0. Under `--sf-json`, `results` exits 0 with envelope status 0 even then, as `sf agent test results --json` does, so read the case statuses in `result.testCases`. In text mode `results` differs from `sf`, which exits 0; the rewriter therefore leaves text-mode `sf agent test results` calls to `sf`, and rewrites only consumed `--json` calls to `--sf-json`, whose status is 0. The rewriter also leaves `sf agent test` calls with a `--result-format` or `--test-runner` value outside `human|json|junit|tap` or `testing-center|agentforce-studio` to `sf`, so `sf`'s parser error is unchanged. See [Known gaps](#known-gaps).

## Preview sessions

A preview session is a conversation with a draft or published agent, run through the agents library. Start a session, send utterances, then end it:

```bash
sfd agent preview start -n Order_Helper --use-live-actions
sfd agent preview send -n Order_Helper -u "Where is my order?"
sfd agent preview end -n Order_Helper
```

- `start` with `-n` works on a published agent. With `--authoring-bundle <name>`, choose `--use-live-actions` (real actions) or `--simulate-actions` (simulated actions), but not both. For a published agent, sfd warns that real actions are always used.
- `--context-variables Name=Value,Other=Value` sets context variables. A literal comma in a value is written `\,`. `--context-variables-json` takes an array of `{name, type, value}`, where type is one of `Text`, `Date`, `DateTime`, `Money`, `Ref`, `Boolean`, `Number`, `Object`, `List` or `Json`. When the same name appears in both, the JSON value wins. The parser is `src/cli/context-variables.mjs`.
- `send` fails with `PreviewSessionAmbiguous` when the agent has several open sessions and `--session-id` is not given.
- `end --all` requires `-p`/`--no-prompt`, because it ends sessions without asking. Without `-n` it ends every cached session. If some sessions fail to end, the command reports the failed ones as `PreviewEndPartialFailure` and exits 68.
- `sessions` has no org step. It lists the cached sessions from the agents library's local store under `.sfdx/agents` in the project.

The agents library keeps sessions in `.sfdx/agents` in the project, so sf and sfd see the same sessions. When the agent has exactly one cached session, `send` and `end` use it without `--session-id`.

## Exit codes and `--sf-json`

Text mode uses the usual codes: 0 for success, 1 for an operation failure, 2 for usage errors, 3 for daemon errors, and 4 when policy asks for approval. `preview end --all` exits 68 when some sessions end and some fail. Exit 68 is not in the usage footer printed by `sfd --help`; see [Known gaps](#known-gaps).

`--sf-json` prints the sf-compatible envelope. Agent operations put their payload in `result`, and the envelope status is the operation's `exitCode`, or 0 when it has none. The exception is `agent test results`, whose status is 0 whenever the results were read. An operation that fails after doing work reports the failure in its result, and it uses the same error shape as other sf failures. Warnings that the libraries emit while the command runs are listed in `warnings`. The field mapping is in `src/sf-json.mjs`.

Under `--sf-json`, a failed command also exits with the code `sf` gives it, and the envelope carries `sf`'s error name and `actions`:

| Code | Errors |
| --- | --- |
| 2 | `AgentNotFound`, `TestNotFound`, `JobNotFound`, `SpecFileNotFound`, `PreviewSessionNotFound`, `PreviewSessionInvalid` |
| 4 | `ActivationFailed`, `DeactivationFailed`, `ListRetrievalFailed`, `TestStartFailed`, `TestPollFailed`, `ResultsRetrievalFailed`, `DeploymentFailed`, `PreviewStartFailed`, `PreviewSendFailed`, `PreviewEndFailed` |
| 5 | `PreviewSessionAmbiguous` |

Exit 4 therefore means either a failed call or an approval that is required. The error `name` tells them apart: approval is `ApprovalRequired`. In text mode these failures exit 1.

A missing required flag also reads as `sf` reports it under `--sf-json`: `MissingRequiredFlagsError` with exit 1 where plugin-agent checks the flag, `Error` with exit 2 where oclif does, and `ExactlyOneRequired` with exit 2 for `preview end`. Other usage errors, and all usage errors in text mode, are sfd's `UsageError` with exit 2.

`sf agent ...` commands are rewritten to `sfd agent ...` by the rewriter in `src/rewrite.mjs`, which maps `-n` to `--api-name` among other things. See [Agent hooks](agent-hooks.md) for the rewrite table.

## Project files and directory

Several commands read or write project files. `create --preview` writes into the current directory, and `validate`, `publish`, `test create` and the `preview` commands work on the project's `force-app/` or on an authoring bundle. The request carries the caller's working directory. The daemon does not change directory. `inDirectory` in `src/ops/agent-util.mjs` makes `process.cwd()` return the caller's directory to that request's own async calls, because the agents library finds the project's `.sfdx` store from it. Other requests running at the same time still see the daemon's directory. Relative file system paths still resolve against the daemon's directory, so the operations pass absolute ones.

`test create` writes to `force-app/main/default/aiEvaluationDefinitions` for Testing Center, or `force-app/main/default/aiTestingDefinitions` for Agentforce Studio, and then deploys the definition.

## Queue, backoff and defaults

Agent operations that touch the project share the project queue with deploy and retrieve, so only one of them runs at a time per daemon. These are queued: `agent create`, `validate`, `publish`, `test create`, and `preview start`, `send` and `end`. `activate`, `deactivate`, the `test run`, `list`, `results` and `resume` commands, and `preview sessions` are not queued. See [Source tracking](source-tracking.md#serialization).

Read-only operations that hit a request limit back off and retry: `agent validate` and `agent test list`, `results` and `resume`. Writes (activate, create, publish, run and preview) never retry, because a retry could repeat a change. See [Request limits](request-limits.md).

The default wait for each command, used when `-w` is not given:

| Command | Default wait |
| --- | --- |
| `agent create` | 30 minutes |
| `agent validate authoring-bundle` | 10 minutes |
| `agent publish authoring-bundle` | 33 minutes |
| `agent test create` | 33 minutes |
| `agent test resume` | 5 minutes |
| `agent preview start`, `send`, `end` | 10 minutes |

The request deadline is the wait plus one minute, with a floor of two minutes. `SFD_TIMEOUT_SECONDS` overrides it. Without `-w`, `agent test run` returns at once and does not wait.

## Known gaps

These are the behaviors the code has today that differ from what a reader might expect. They are recorded here, not fixed.

- `agent test run`, `resume` and `results` exit 1 only when a test case is `ERROR`. A failing assertion (`FAILURE`) exits 0, as in `sf`, so a gate on assertions has to read the results.
- `agent create` with a refused definition (`isSuccess: false`) exits 1 in text mode, but its `--sf-json` envelope has status 0.
- The usage footer of `sfd --help` lists exit codes 0 to 4 and omits 68.

## Tests

`test/ops-agent.test.mjs` covers the lifecycle, the cached test run and resume paths, the timeout path, test create, the preview session rules and the exit-68 preview end. It also compares each operation's envelope with a recorded `sf` run; `test/fixtures/sf-json/README.md` lists the differences. `test/rewrite.test.mjs` covers the `sf agent` rewrites, and `test/sf-json.test.mjs` covers the envelope mapping and usage errors. `test/cli-registry.test.mjs` checks which commands require confirmation.

## See also

- [Safety policy](safety.md): the effects of each agent operation and the approval gate.
- [Org assignment](org-assign.md): the permission set commands that often go with an agent's user.
- [Auth and cache invalidation](auth-cache.md): the session and agent caches.

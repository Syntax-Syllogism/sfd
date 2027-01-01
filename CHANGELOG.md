# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0/).

## [Unreleased]

## [0.13.0] - 2027-01-01

### Added

- `sfd org assign permset` and `sfd org assign permsetlicense` assign permission sets and licenses. `-n` and `-b` repeat, and exit code 68 means partial success
- `sfd agent` commands for Agentforce: `activate`, `deactivate`, `create`, `validate authoring-bundle`, `publish authoring-bundle`, `test list|run|results|resume|create` and scripted `preview start|send|end|sessions`
- Agent hooks rewrite the matching `sf org assign` and `sf agent` commands, and `--sf-json` returns sf-compatible JSON for them. Org writes need `--confirm` on production and unknown orgs
- `sfd <prefix> --help` lists a plugin's commands and `sfd --help` lists plugin prefixes
- Plugin `cli.json` tables accept optional help fields: `description`, `notes`, `examples` and per-flag `description`, `choices` and `default`

### Changed

- Plugin command manuals are split into sections and show flag choices, defaults and required flags
- Plugin commands report bad choices, unknown options and missing required flags with a help hint, and `--dry-run` points to `--plan`
- `sfd plugin check` fails on examples that do not parse

### Fixed

- An unknown `sfd org assign` command exits 2 instead of running `sfd org`

### Security

- Security reports are now sent to contact@syntax-syllogism.com

## [0.12.4] - 2026-12-30

### Security

- `sfd job cancel` no longer lets an alias spelled like the job's username move the policy check to another org. It now refuses with `org-changed` until the alias is removed

## [0.12.3] - 2026-12-30

### Changed

- `sfd job cancel` of a running deploy now asks for approval for production and unknown orgs before it cancels the deploy
- A version or changed-install restart now waits up to 60 minutes for running jobs, and `job` commands and `sfd status` no longer restart a daemon that has them. A daemon started by an earlier version still restarts at once during the first upgrade

### Fixed

- A request without a valid protocol version no longer restarts the daemon
- `sfd test --logs` keeps the debug TraceFlag active for the whole `--wait` time, so a run that stays queued still writes its log
- A scheduled debug TraceFlag no longer gets moved or overlapped: sfd ends its own window before it and prints a partial-coverage notice
- `sfd test --logs` says when no debug log was captured, in text output and in a `logNotice` JSON field
- Concurrent daemon cold starts on Windows are more reliable

## [0.12.2] - 2026-12-24

### Changed

- Internal maintenance and tooling updates

## [0.12.1] - 2026-12-23

### Fixed

- Corrected the published speed figures: the README, docs and agent instructions now cite the November 5, 2026 benchmark and its conditions

## [0.12.0] - 2026-12-22

### Added

- `sfd plugin check` validates a plugin statically and in an isolated worker against the v0 contract. `--strict` fails on warnings; `--json` prints the report
- `sfd plugin parity <cliId>` compares `sf <cliId> --json` with the sfd plugin result for the same inputs and reports mismatches
- Optional `parityIgnore` field on plugin `cli.json` commands (`packages/sfd-plugin/cli.schema.json`, `index.d.ts`, `validate.mjs`) for `sfd plugin parity`

## [0.11.0] - 2026-12-15

### Changed

- Internal maintenance and tooling updates

## [0.10.3] - 2026-12-10

### Fixed

- Report tracked components the Metadata API cannot find as warnings on changes-only `sfd retrieve`. In JSON, these entries appear in `warnings`

## [0.10.2] - 2026-12-10

### Changed

- Documentation site no longer includes the evidence pages

## [0.10.1] - 2026-12-05

### Added

- Add `--fresh` to `describe` and `record` and expire cached describes after ten minutes
- Check the installed Salesforce CLI's library contract in CI and type-check before npm publishing

### Changed

- Centralize built-in CLI parsing, dispatch and help metadata in per-command adapters

### Fixed

- Reject unsupported command flags before starting the daemon, keep REST requests on the selected org's instance, and verify that queued operations still resolve to the username approved by policy
- Limit Codex approval to fully rewritten command lines and use canonical daemon operation names for hook policy
- Isolate concurrent plugin calls by API version and invalidate describe and impact caches after plugin writes or interrupted deploy polling
- Retry unknown org classifications and avoid caching impact reports with transient failures
- Back off impact API calls once per read and keep Node type declarations on the supported Node 22 major
- List exit code 4 (approval required or policy denied) in the `agents-snippet` footer

## [0.10.0] - 2026-11-29

### Added

- `sfd record <id>` for full single-record inspection
- `sfd impact` to show what a Salesforce save sets off
- Component dependency graphs in `sfd impact` output
- `sfd impact` now reports Agentforce actions that invoke impacted components
- The docs site now publishes `llms.txt`, an index of every page for coding agents, through docs theme 0.5.0

### Fixed

- The docs site sidebar is now flat; pages no longer appear nested under `..` › `docs`

## [0.9.0] - 2026-11-25

### Added

- `sfd discover` ranks unported `sf` commands by loop fit, so the commands best suited to the daemon show up first

### Fixed

- `sfd discover` usage text is now complete
- `sfd discover` loop fit output now explains which commands are excluded from ranking and why

## [0.8.4] - 2026-11-19

### Fixed

- Stopped console windows from appearing for daemon child processes on Windows

## [0.8.3] - 2026-11-17

### Changed

- Internal maintenance and tooling updates

## [0.8.2] - 2026-11-11

### Fixed

- Agent hooks now ask for approval when `org-types.json` exists but cannot be read or parsed, instead of ignoring the cache. Previously a transient `EBUSY`/`EPERM` on Windows (a virus scanner or indexer holding the file) could drop the cached username mapping, let a weaker alias override win, and allow a write to a production org without asking
- A changes-only `sfd retrieve` no longer reports PARTIAL and exits 1 once sfd has set up a trace flag. Source tracking lists the `SFD` DebugLevel, which the Metadata API cannot retrieve. sfd now treats the server's anonymous "Entity type ... is not available in this api version" entry as a warning, as `sf` does
- Retrieve failures now show the server's error message for each failed component

## [0.8.1] - 2026-11-11

### Fixed

- Cached org types are no longer wiped when the daemon notices an auth change (for example after `sfd org list` or any CLI write to `alias.json` or `config.json`). Sandboxes stay `sandbox` instead of falling back to `unknown` and production approval prompts in hooks. Only alias entries whose alias now names a different username are dropped. A restarted daemon also keeps the types saved in `org-types.json`
- A just-issued `--confirm` token is no longer rejected when the file's timestamp is a few milliseconds ahead of the system clock (seen on Windows)

## [0.8.0] - 2026-11-10

### Changed

- Daemon logs now use JSON lines instead of plain text, include request timings, and rotate while the daemon runs. Early startup errors go to `sfd.boot.log`
- Queries now return at most 2,000 rows by default; use `--no-limit` to fetch all pages. `--sf-json` remains uncapped
- Salesforce API fan-out is bounded, and the daemon backs off when Salesforce request limits are reached
- Cached authentication is now invalidated per org in a coordinated way
- The daemon no longer rewrites the org type on every request

### Fixed

- `sfd rest` no longer prints `undefined` when Salesforce returns an empty body (for example a 204 from `PATCH` or `DELETE`). It prints nothing, and `--json` returns `result: null`
- The daemon stops waiting on a request's work when the client disconnects
- Expired Salesforce sessions are retried for read operations only
- The daemon drains in-flight requests when it receives a shutdown signal

### Security

- The daemon's request handling boundary is hardened
- The daemon validates its runtime directory at startup, resetting its mode to 0700 before the check and refusing to run if the check fails

## [0.7.1] - 2026-11-09

### Fixed

- `sfd retrieve` no longer prints a contradictory `FAILED (Succeeded)` header when the server succeeds but some components fail; it prints `PARTIAL: retrieved N files from <org> (<id>); M failed` and still exits 1

## [0.7.0] - 2026-11-09

### Added

- Plugin operations can report partial failures with `ctx.reportFailures?.(count)`; successful envelopes carry positive counts and the CLI exits 1
- Documentation site for sfd, built with Starlight

### Changed

- Installing the Claude hook now confirms deny rules before making changes

### Fixed

- Plain plugin plans print warnings before the policy decision

## [0.6.1] - 2026-11-06

### Added

- Experimental plugin support (v0). sfd finds plugins in the `sf` plugin
  registry and runs their operations in isolated warm worker processes. Workers
  support plan/apply, progress reporting and cancellation, and they are
  restarted when org auth changes. New commands: `sfd op <id>` and
  `sfd plugin list [--json]`.
- Plugins can declare CLI tables, which make their operations available as
  direct `sfd` commands. These commands appear in `sfd help`, in
  `sfd agents-snippet` output and in agent rewrite hooks. Tables are validated
  against a published JSON Schema and cached when `sfd plugin list` runs.
- `sfd plugin init [<plugin-root>] [--ops <id,…>] [--write]` generates a
  plugin's CLI table.
- New `@syntax-syllogism/sfd-plugin` package containing the v0 operation
  contract types, runtime validators (`/validate`) and a test kit (`/testkit`)
  for plugin authors.
- Safety policy based on effects. Built-in commands and plugin operations are
  classified as `read`, `local-write`, `org-write` or `destructive`, and the
  policy decides whether to allow, ask or deny based on the target org type
  (scratch, sandbox, production or unknown). The policy can be customized with
  a file at `SFD_POLICY` (default `~/.config/sfd/policy.json`). See
  `docs/safety.md`.
- Org write confirmations. When the policy decision is "ask", the command
  stops with exit code 4 and prints a confirmation hash. Re-run the command
  with `--confirm <hash>` to proceed. The hash can be used once and expires
  after 10 minutes. With `--json`, the response includes an
  `approvalRequired` object.
- `sfd org --json` now includes a top-level `type`, and `sfd org list --json`
  adds `safetyType`.

### Changed

- **Org writes to production and unknown orgs now need confirmation by
  default.** This covers `deploy` (including `--check-only`), anonymous `apex`,
  and REST `POST`/`PATCH`/`PUT`. REST `DELETE` needs confirmation on sandbox,
  production and unknown orgs. Scripts that make these calls must add
  `--confirm <hash>` or relax the policy.
- The Claude and Codex rewrite hooks ask the harness for permission when a
  rewritten command's policy decision is ask or deny. This includes plugin
  commands, which are checked against the effects they declare.
- npm releases are published with npm trusted publishing (OIDC), so no
  `NPM_TOKEN` is needed.

### Fixed

- The TypeScript declarations for the plugin `/validate` and `/testkit`
  subpaths now match their runtime exports.
- Hook and runtime code paths now guard `process.getuid` on Windows.

## [0.5.4] - 2026-11-05

### Added

- `sfd test` accepts `-y`/`--synchronous` for single-class Apex test runs

### Fixed

- `sfd test --logs` excludes debug logs that existed before the test run
- Agent hooks preserve synchronous test execution and leave invalid synchronous selectors with `sf`
- Test summaries omit the run ID suffix when no run ID is available

## [0.5.3] - 2026-10-29

### Added

- Git-style help manuals and guides for `sfd`
- `--version` flag and per-command `--help` output for `sfd`

### Changed

- Timestamp difference handling is shared across `sfd discover` transcript readers

### Fixed

- Gemini CLI call durations are now measured in `sfd discover`

## [0.5.2] - 2026-10-26

### Fixed

- `sfd discover` now reads Gemini CLI sessions stored as JSONL, so Gemini CLI usage appears in adoption reports

## [0.5.1] - 2026-10-23

### Added

- Windows PowerShell support for rewriting `sf` commands in agent hooks, so hooks running under PowerShell get the same compact JSON output as other shells

## [0.5.0] - 2026-10-23

### Added

- List commands that shell out to `sf` now return JSON output compatible with `sf`'s `--json` format

## [0.4.0] - 2026-10-22

### Added

- `--limit` and `--csv` options for `sfd query`, with CSV output
- `sfd agents-snippet` command that generates a snippet for AGENTS.md and CLAUDE.md
- `sfd org list` command that lists locally authenticated orgs, with optional status checks
- `sfd list-metadata-types` and `sfd list-metadata` commands for browsing org metadata
- `sfd discover` command that reports missed opportunities to use `sfd` in place of `sf`

## [0.3.1] - 2026-10-22

### Changed

- Internal maintenance and tooling updates

## [0.3.0] - 2026-10-22

### Added

- Added `sfd retrieve` for pulling metadata from an org into the local project
- Added tracking commands for inspecting changes between local source and the org
- Added filtered debug log output
- Added automatic TraceFlag creation when debug logs are requested

### Fixed

- Fixed a startup failure on Windows (`process.getuid is not a function`)

## [0.2.0] - 2026-10-22

### Added

- Agent hook that rewrites supported `sf` commands to their faster `sfd` equivalents

## [0.1.0] - 2026-10-22

### Added

- Warm local daemon for fast Salesforce CLI operations, covering queries, anonymous Apex, REST calls, describes, source deploys, and Apex test runs

### Fixed

- Correct UTF-8 handling of Salesforce output
- Fix paging of large result sets
- Fix daemon startup and shutdown lifecycle
- Enforce timeouts on Salesforce operations
- Fix command-line interface behavior


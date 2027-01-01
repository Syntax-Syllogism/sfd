---
title: Repository architecture
description: "Where each part of sfd lives, how to add a built-in command and how type checking is set up."
---

A map of the source tree for people changing sfd. The topic guides it links to
describe behaviour; see the [documentation index](README.md).

## Layout

- `bin/sfd.mjs` — CLI entry (argument parsing, output, exit codes)
- `src/` — client, daemon, socket server, Windows pipe authentication (`pipe-auth.mjs`) (see [daemon](daemon.md)), the daemon's
  JSON-lines logger `log.mjs` (see [logging](logging.md)), handlers, formatting, and
  the agent hook pieces: `hooks.mjs` (adapters, settings install),
  `rewrite.mjs` (`sf` to `sfd` rewriter), `shell.mjs` (shell segment splitter)
  and `sf-json.mjs` (sf-compatible `--sf-json` envelopes). Hook code never starts
  or contacts the daemon. `policy.mjs` holds the effects policy, org-type safety
  and single-use confirmations (see [safety](safety.md)). `src/cli/` holds one
  adapter per built-in (with optional `sf` rewrite metadata sharing flag tuples
  in `src/cli/sf-rewrite.mjs`), the ordered registry in `src/cli/index.mjs`, and
  `src/cli/plugin-direct.mjs` for direct plugin dispatch.
  `src/commands.mjs` derives the help and snippet metadata from that registry.
  `snippet.mjs` builds the `agents-snippet` block and its
  `--write` marker upsert. `snippet-file.mjs` does the file IO shared by
  `agents-snippet --write` and `agents install`. `agents-install.mjs` copies the
  bundled `sfd` skill in-process (see [agents-snippet](agents-snippet.md)).
  `help-topics.mjs` builds the `sfd help` manuals and
  guides from `docs/` (see [help-topics](help-topics.md)). `discover/` holds the
  `sfd discover` transcript readers, aggregate and report, and the loop-fit ranking (see [discover](discover.md)).
  `plugin/` is the plugin host: registry discovery, the supervisor, and isolated
  warm workers that load each plugin's own `@salesforce/core` (see [plugins](plugins.md)).
  `plugin/cli-table.mjs` (direct dispatch, flag parsing, help manuals, formatters),
  `plugin/table-cache.mjs` (the merged `plugin-table.json` read by the hook) and
  `plugin/init.mjs` (`sfd plugin init`), `plugin/check.mjs` and
  `plugin/check-worker.mjs` (`sfd plugin check`), and `plugin/parity.mjs`
  (`sfd plugin parity`) handle static `cli.json` tables and contract checks (see
  [plugin-api](plugin-api.md)). `limit.mjs` holds the concurrency limiter and the
  request-limit backoff helper used for fan-out and read retries (see
  [request-limits](request-limits.md)). `impact/` holds the `sfd impact` modules: target
  parsing, the bounded reads (`source.mjs`), automation, flow and Process
  Builder evidence, the Agentforce action lookup (`agentforce.mjs`), phase
  ordering, the result cache and the component dependency
  graph (`graph.mjs`, `graph-render.mjs`), with the report types in
  `impact/model.d.ts` (see [impact](impact.md)).
- Background jobs: `src/jobs.mjs` is the daemon's in-memory job store, with a
  token-free `jobs.json` snapshot, per-job progress events, cancel hooks and
  24-hour completion expiry. The `job` operations are `src/ops/job-*.mjs`, and
  their adapters are `src/cli/job-*.mjs`. A built-in operation that can run with `--async`
  needs an entry in `ASYNC_OPS` in `src/handlers.mjs`, and its `run` must honour
  the job context's signal, emit and `onCancel`. See [jobs](jobs.md).
- Built-in operations: `src/handlers.mjs` is the composition root. It loads the
  Salesforce libraries from the user's `sf` install, owns the project queue, and
  wraps each descriptor as policy gate → project queue → `session.withConn`.
  `src/org-session.mjs` holds daemon-wide org state (cached orgs, auth
  invalidation, org types, metadata and sObject describes, TraceFlags, API usage).
  `@salesforce/agents` is loaded only when an `agent` operation runs, and an sf
  install without it fails just those. The `agent` operations are
  `src/ops/agent-*.mjs`, grouped by topic; their user guide is
  [agentforce.md](agentforce.md), and the permission commands in
  `src/ops/org-assign-*.mjs` are in [org-assign.md](org-assign.md).
  `src/ops/<name>.mjs` is one descriptor per operation (the `BuiltinOp` type in
  `src/types.d.ts` lists its fields), registered in `src/ops/index.mjs`.
  Effects live in `src/ops/effects.mjs`, which has no imports, because the hook
  reads them through `builtinEffects`. `src/sf-util.mjs` holds the pure helpers
  they share. A new built-in operation needs a descriptor, an `EFFECTS` entry and
  a row in the effects table in [safety](safety.md). `test/ops-registry.test.mjs`
  checks the registry against `EFFECTS` and the policy, but its safety table is a
  hard-coded copy rather than a read of [safety](safety.md), so update that copy too.
- To add a built-in command, register its daemon operation descriptor in
  `src/ops/index.mjs` when it needs a new op. Add a `CliCommand` in
  `src/cli/<name>.mjs` with its parser options, usage text, request and renderer,
  and register it in `src/cli/index.mjs`. The registry order drives help and
  snippet output. Define `confirm` to advertise policy approval in help and
  `defaultWaitMinutes` for operations that need a longer client timeout. The
  `sf-json` option opts into compatibility output and requires an envelope
  formatter in `src/sf-json.mjs`. Keep registry imports synchronous and defer
  daemon-client imports to command execution so the agent hook can read it.
  Cover the CLI path and update `test/cli-registry.test.mjs`. If agents should
  also be able to rewrite the `sf` command to it, add the adapter's `sf` field
  (see [agent hooks](agent-hooks.md#extending-the-rewriter)).
- `src/types.d.ts` — JSDoc types for the daemon envelope: `RequestEnvelope` (what
  the server's shape check guarantees), `Request`, `Response`, `Transport` and
  `Handler`, the per-operation argument types, and `SfConnection`/`SfOrg`
  (see [daemon](daemon.md)).
- Type checking: `npm run typecheck` runs `tsc` on four configs:
  `packages/sfd-plugin`, `src/plugin`, `src` (core `src/**/*.mjs` and
  `bin/**/*.mjs`, `noImplicitAny`), and `src/tsconfig.strict.json`
  (`strictNullChecks` for server, client, paths, pipe-auth and policy). Fix diagnostics
  with JSDoc. Use `any` only where a value is dynamic (plugin results and
  tables, modules loaded through `sfRequire`, raw Salesforce records) and say
  why in a comment; otherwise narrow with the interfaces in `src/types.d.ts`.
  Give new handler parameters a JSDoc type, and declare their per-operation
  `*Args` interface in `src/types.d.ts`. Do not use `@ts-nocheck` or
  `@ts-ignore`. Tests are not type-checked.
- `test/` — `node --test` suites; `org.test.mjs` runs only with `SFD_TEST_ORG`
- `packages/sfd-plugin/` — `@syntax-syllogism/sfd-plugin`, the experimental v0
  plugin operation contract: `index.d.ts` types, `validate.mjs` validators,
  `cli.schema.json` (the `cli.json` JSON Schema), `testkit.mjs` test kit, and its
  own `test/` suites. It ships inside the sfd package; the host in `src/plugin/`
  runs it (see [plugin-api](plugin-api.md)).
- `README.md` — the user documentation; keep it in sync with the CLI
- `docs/` — topic docs for each major area. Every
  `docs/*.md` file is also a `sfd help` guide, and the directory ships in the npm
  package (excluding `docs/evidence`), so keep it public-safe.
- `docs-site/` — the Starlight site built from `docs/`, using
  `@syntax-syllogism/docs-theme` from public npm. It is not in the npm package.
  Its lockfile must resolve from `https://registry.npmjs.org/`, which
  `test/docs-site.test.mjs` checks. `.github/workflows/docs.yml` publishes it,
  and `.github/dependabot.yml` tracks its dependencies.
- `skills/sfd/SKILL.md` — the agent skill that `sfd agents install` copies into a
  project. It ships in the npm package. Keep its commands, flags and exit codes in
  step with the CLI (see [agents-snippet](agents-snippet.md)).

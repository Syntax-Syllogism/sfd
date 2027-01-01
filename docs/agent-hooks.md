---
title: Agent hooks
description: "sfd hook lets coding agents run sf commands through the warm daemon."
---

`sfd hook` lets coding agents run `sf` commands through the warm daemon. Before
an agent runs a shell command, the hook rewrites a supported `sf` invocation to
the equivalent `sfd` command. Anything the rewriter does not recognize runs
unchanged.

Source: `src/hooks.mjs` (adapters, settings install and uninstall, `check`),
`src/rewrite.mjs` (the `sf` to `sfd` rewriter), `src/shell.mjs` (shell
segment splitting) and `src/sf-json.mjs` (sf-compatible JSON envelopes). Tests:
`test/hooks.test.mjs`, `test/rewrite.test.mjs`, `test/shell.test.mjs` and
`test/sf-json.test.mjs`, with captures in `test/fixtures/sf-json/`.
`test/powershell.test.mjs` checks real Windows PowerShell argument passing.

## Install

```bash
sfd hook install --agent claude
sfd hook install --agent codex
sfd hook install --agent gemini
```

Installs go to user scope, under your home directory, by default. Add
`--project` to write the current project's settings instead:

```bash
sfd hook install --agent claude --project
sfd hook uninstall --agent claude [--project]
```

Settings are merged, not replaced. Existing settings and other hooks, including
RTK, are preserved. The first change to an existing file saves a `<file>.bak`;
later changes keep that backup. Malformed settings are never overwritten.

For Claude Code, install also appends three `permissions.deny` rules so an
agent cannot run `sfd … --confirm <hash>` and approve its own plan:
`Bash(sfd * --confirm *)`, `Bash(sfd --confirm *)` and
`Bash(sfd *--confirm=*)`. It prints the rules it added, adds only missing ones
and keeps your other permission entries. Pass `--no-deny-confirm` to skip them;
Codex and Gemini accept the flag and ignore it, and their permission settings
are never written. Uninstall removes the hook and exactly those rules. See
[Agent permissions and hooks](safety.md#agent-permissions-and-hooks) for what
the rules do and do not match.

| Agent | Settings file (user / `--project`) | Event | Tool matched | Response |
| --- | --- | --- | --- | --- |
| Claude Code | `~/.claude/settings.json` / `.claude/settings.json` | `PreToolUse` | `Bash` | Modified input and reason; Claude's normal permission flow is kept |
| Codex CLI | `~/.codex/hooks.json` / `.codex/hooks.json` | `PreToolUse` | `Bash` | Modified input with `permissionDecision: "allow"` when every command is rewritten and policy allows it |
| Gemini CLI | `~/.gemini/settings.json` / `.gemini/settings.json` | `BeforeTool` | `run_shell_command` | Modified input, no allow decision |

Codex requires you to review and trust new or changed hooks with `/hooks`
before they can run. Its
[hook contract](https://learn.chatgpt.com/docs/hooks) requires an allow decision
with modified input; older Codex versions may not support rewriting. See also
[Gemini's hook reference](https://geminicli.com/docs/hooks/reference/).

Codex applies permission decisions to the whole line. The Codex hook leaves
mixed lines, heredocs and shell redirections to the normal approval flow.

## Adapters

`sfd hook claude|codex|gemini` reads hook JSON on stdin. It writes a response
only for a supported rewrite, and otherwise writes nothing. It exits 0 on
malformed or unsupported input. It never starts or contacts the daemon. Adapter
errors must never change whether the original tool call runs, so they are
swallowed on purpose.

Set `SFD_HOOK_DISABLE=1` in the agent's environment to turn rewriting off.

## Preview a rewrite

```bash
sfd hook check 'sf data query -q "SELECT Id FROM Account" -o dev --json'
# → sfd query 'SELECT Id FROM Account' -o 'dev'
```

`check` runs the same rewriter as the adapters. It exits 0 for a rewrite and 1
for a skip, printing the skip reason. It never contacts the daemon.
An invalid `--shell` option exits 2.

## Windows and PowerShell

Gemini CLI uses PowerShell on native Windows, so its adapter selects PowerShell
mode on `win32` and POSIX mode elsewhere. Claude Code's `Bash` tool uses Git
Bash on Windows and keeps POSIX mode; its `PowerShell` tool is not matched.
[Codex supports native PowerShell](https://learn.chatgpt.com/docs/windows/windows-sandbox),
but the hook payload does not identify the configured shell. Its Windows
adapter therefore skips rewriting unless you set `SFD_HOOK_SHELL`.

Set `SFD_HOOK_SHELL=posix` or `SFD_HOOK_SHELL=powershell` in the agent's
environment to override selection for any adapter. An invalid value, including
an empty value, disables rewriting. For Codex running in WSL, the platform is
Linux and the default is POSIX. If you use another shell on native Windows,
choose the matching override; `cmd.exe` is not supported.

PowerShell mode supports one plain `sf` command from the table below. It keeps
backslashes literal and doubles single quotes inside single-quoted output:

```bash
sfd hook check --shell powershell "sf project deploy start -d force-app\\main\\default"
# → sfd deploy -d 'force-app\main\default'
```

Pass the command as one string, quoted for the shell running `check`.
`check` defaults to `SFD_HOOK_SHELL`, or POSIX when unset; it does not infer an
agent or platform. An explicit `--shell` overrides the environment.

This mode deliberately skips lists, pipelines, redirects, comments, variables,
subexpressions, splatting, script blocks and backtick escapes outside verbatim
single quotes. Commas and operators inside quoted values are literal. Double
quotes accept only strings without `$` or backticks. Mixed tokens such as
`--query="SELECT Id"`, smart quotes, stop-parsing `--%`, and multiline commands
are skipped (one final newline is accepted). Use `-q "SELECT Id"` instead of
joining a flag to a quoted value.

Empty output arguments, values containing a double quote, and values ending
in a backslash are skipped because native argument passing differs between
PowerShell 5.1 and 7. `apex run` requires `-f` / `--file`. PowerShell mode never
adds `--sf-json`; `--json` follows the unconsumed mapping in the table.
Unsupported input stays with `sf` unchanged.

## Supported rewrites

The shell lists, pipelines, environment assignments and redirections described
below apply to POSIX mode. PowerShell uses the subset above.

| `sf` command | `sfd` command | Notes |
| --- | --- | --- |
| `data query` | `query` | `-q` / `--query` is required. `-t` / `--use-tooling-api` becomes `--tooling`; `--all-rows` becomes `--all`. `-r csv` / `--result-format csv` becomes `--csv`; `-r human` and `-r json` are accepted and dropped. |
| `apex run test` | `test` | Needs a positive `-w` / `--wait`, or `--synchronous`. `-n`, `-t`, `-s`, `-l`, `-c` and `-w` map directly. `-y` / `--synchronous` forwards as `--synchronous` for one class. Sync runs with suites, multiple classes, no class, or a level other than `RunSpecifiedTests` stay with `sf`. |
| `apex list log` | `logs` | Lists recent logs; automatic TraceFlag setup applies. |
| `apex get log` | `logs get` | `-i` / `--log-id` or `-n` / `--number 1` required. Output directory options stay with `sf`. Filtered output. |
| `apex run` | `apex` | `-f <file>` maps directly. Code can also come from a pipeline into the command (`cat x.apex \| sf apex run`) or a heredoc. |
| `project deploy start` | `deploy` | Needs `-d` or `-m`. `--dry-run` becomes `--check-only`. `-d`, `-m`, `-l`, `-t` and `-w` map directly. |
| `project retrieve start` | `retrieve` | `-d`, `-m`, `-x` / `--manifest`, `-w` and `-c` / `--ignore-conflicts` map directly. No selector pulls remote changes. Selectors are mutually exclusive. |
| `sobject describe` | `describe` | `-s` is required. `-t` becomes `--tooling`. |
| `api request rest` | `rest` | Exactly one path. `-X` and `--body` map directly. A body needs an explicit method other than GET, because `sf` ignores bodies with GET while `sfd` infers POST from a body. |
| `org list metadata-types` | `list-metadata-types` | `-o` supported; API-version and output-file flags stay with `sf`. |
| `org list metadata` | `list-metadata` | `-m` / `--metadata-type` required; `--folder` supported. API-version and output-file flags stay with `sf`. |
| `org list` | `org list --status` | `--skip-connection-status` omits `--status`; `--all` and `--json` carry through. `--clean`, `--verbose`, `-p` and `--no-prompt` stay on `sf`. No target-org flag. |
| `org display` | `org` | `-o` and `--json` only. |
| `org assign permset`, `org assign permsetlicense` | same | `-n` required; `-n` and `-b` take repeated or space-separated values. `--api-version` and deprecated flag aliases stay with `sf`. |
| `agent activate`, `agent deactivate` | same | `-n` required. `activate` also needs `--version` or `--json`; without both, `sf` asks which version. |
| `agent create` | same | `--name`, `--spec` and `--api-name` required. Without `--api-name`, `sf` asks for one, even with `--json`. |
| `agent validate authoring-bundle`, `agent publish authoring-bundle` | same | `-n` required. `--source-type`, and `publish` with both `--verbose` and `--concise`, stay with `sf`. |
| `agent test list`, `run`, `results`, `resume`, `create` | same | `run` needs `-n`, `results` needs `-i`, `resume` needs one of `-i` or `-r`, `create` needs `--api-name`, `--spec` and `--force-overwrite`. Without `--force-overwrite`, `sf` asks before it replaces a test, even with `--json`. |
| `agent preview start`, `send`, `end`, `sessions` | same | One of `-n` or `--authoring-bundle` (a bundle `start` also needs an action mode); `send` needs `-u`; `end --all` needs `-p`; `end` with both `-n` and `--authoring-bundle` stays with `sf`. Interactive `agent preview` stays with `sf`. |

Mapped commands except `org list` keep `-o <alias>`. The `--json` flag is dropped
except for `org list`, which returns its compact public fields as JSON. Dropping it
means the rewritten command prints sfd's compact output, not sf's JSON
envelope. `SF_TARGET_ORG=<alias>` as a leading env assignment is kept in front
of the rewritten command.

Shell lists (`;`, `&&`, `||` and newlines) are supported. Each eligible sf
call is rewritten independently. Non-sf segments, including `cd ~/directory`,
expansions, globs, comments and heredocs, are preserved byte for byte.
`2>/dev/null` and `2>&1` may occur anywhere after `sf`; redirects are placed
after the mapped arguments, in their original relative order.

## sf-compatible JSON

When stdout feeds a pipe or `>` / `>>` file redirect, the sf call must use
`--json` and map to `query`, `describe`, `apex`, `org`, `org list`,
`org assign permset`, `org assign permsetlicense` or one of the `agent` commands
in the table. The hook then uses `--sf-json`, which prints sf's envelope and raw result fields.
`org list --skip-connection-status` also suppresses checks in this mode.

Deliberate differences from sf:

- Org output always uses sf's redacted access-token placeholder and secrets
  warning. Secrets are never exposed, even with `SF_TEMP_SHOW_SECRETS` set.
- Consumed JSON queries (`--sf-json`) fetch all pages rather than stopping at
  sf's configured fetch cap.
- Error envelopes omit sf's internal `stack` and `cause`. Salesforce query
  error data and Apex failure data are retained to match the supplied contracts.
- A failed `agent` command and a missing required flag report the exit code and
  error name `sf` gives them; see [Agentforce agents](agentforce.md#exit-codes-and---sf-json).

`--sf-json` cannot be combined with `--json`, `--csv` or `--limit`.
Ordinary query rewrites use the default 2,000-row cap; consumed JSON queries
use `--sf-json` and fetch every page.

## Left unchanged

The rewriter skips these, and the agent runs the original command:

- Commands and flags outside the supported table, legacy `sfdx`, executable
  paths, and env prefixes other than `SF_TARGET_ORG=`.
- A consumed-output call without `--json`, a command outside the
  compatibility list above (including Apex tests and deploys), or any query with `-r` or
  `--result-format`.
- Consumed output with `2>&1`, since stderr differs between sf and sfd.
- Consumed org output when the shell command mentions `accessToken` or
  `sfdxAuthUrl` (case-insensitive), and any command mentioning
  `SF_TEMP_SHOW_SECRETS`. A consumer requesting a secret must stay with sf.
- Input file redirects and arbitrary fd redirects (`<`, `3>`) skip only their
  own sf call. Background jobs (`&`, `&>`) and stderr pipelines (`|&`) skip the
  entire shell command. Only Apex accepts piped input or a heredoc.
- Compound commands: groups, subshells, functions, conditionals and loops.
  These skip the entire shell command.
- Expansions (`$`, backticks), unquoted tilde/glob syntax, and unsupported
  operators inside the sf call. They do not block other eligible calls.
- Unclosed quoting/substitution, missing heredoc terminators, and `<<-`.
- Duplicate non-repeatable flags, missing values, values beginning with `-`, unsupported
  result formats, and the retrieve/deploy output and preview options absent
  from the table.

## Extending the rewriter

1. Add an `sf` field (`{ command, flags, required?, positional? }`) to the
   command's adapter in `src/cli/<name>.mjs`, reusing shared flag tuples from
   `src/cli/sf-rewrite.mjs`. Each flag is
   `[sf names, sfd flag or "" to drop, takes a value, repeatable]`. Flags not
   in the table are skipped. `src/rewrite.mjs` collects every adapter's `sf`
   entry and sorts longest prefix first. Required-flag and value checks live in
   `mapArgs`, and `test/cli-registry.test.mjs` verifies that every non-empty
   target flag exists on its adapter.
   PowerShell mode uses the same entries. `mapArgs` gets a value quoter from
   its caller (`quote` for POSIX, `quotePowerShell` for PowerShell), so a new
   mapping is available in both modes unless its values cannot be quoted safely.
2. If the `sfd` subcommand is new, add a `CliCommand` adapter in
   `src/cli/<name>.mjs` (`options`, `request` or `run`, and `agentTip`) and
   register it in `src/cli/index.mjs`. The registry generates its `--help` line
   and its agent snippet line. See [cli-help.md](cli-help.md#keeping-it-in-sync).
3. Add rewrite cases to `test/rewrite.test.mjs`, including PowerShell cases
   beside the POSIX ones. Add adapter cases to
   `test/hooks.test.mjs` if the response shape changes. If the `--sf-json`
   output of a command changes, update `src/sf-json.mjs` and its cases in
   `test/sf-json.test.mjs`, using the captures in `test/fixtures/sf-json/`.
4. Update the table above and the command table in the [README](https://github.com/Syntax-Syllogism/sfd).

`sfd discover` also calls `rewrite()` and `lex()` to classify commands from
local transcripts. A rule change therefore moves its rewritable and skipped
counts. See [discover.md](discover.md).

Run `npm test` before committing.

Plugin `cli.json` mappings follow built-ins and use the same strict flag and
shell rules. They come from the runtime table cache without worker startup;
see [plugins.md](plugins.md#direct-commands-and-agent-integration).

## Safety policy decisions

For rewritten calls requiring approval or denied by policy, Claude and Codex
return `permissionDecision: "ask"` with a reason. They never auto-allow such a
call. The hook reads only local policy and cached org types; missing types use
unknown (production rules). An unreadable or corrupt `org-types.json` makes the
hook ask. The daemon still enforces exit code 4 and
`--confirm`. Gemini keeps its existing response shape. See [Safety policy](safety.md)
for configuration and agent permission rules.

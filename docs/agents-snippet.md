---
title: Agent snippet
description: "Install the sfd project instructions and skill, or print a compact Markdown reference for coding agents."
---

`sfd agents-snippet` prints a short Markdown block that tells coding agents to
prefer `sfd` over `sf`. With `--write`, it keeps that block in a project's
`AGENTS.md` or `CLAUDE.md`. Use it for agents without a rewrite hook and for
project onboarding. For automatic rewriting, see
[agent-hooks.md](agent-hooks.md).

Source: `src/snippet.mjs` (block text and marker upsert), `src/snippet-file.mjs`
(file reads and atomic writes, shared with `agents install`), and the
`agents-snippet` adapter in `src/cli/agents-snippet.mjs` (argument checks and file
selection). `agents install` is the adapter in `src/cli/agents-install.mjs`, and
the installer it runs is `src/agents-install.mjs`. The tips come from each
adapter's `agentTip`, `agentGroup` and `summary`, read through `COMMANDS` in
`src/commands.mjs`; see
[cli-help.md](cli-help.md). Tests: `test/snippet.test.mjs`. The command needs no
org and never starts the daemon.

## Installing project guidance

Run `sfd agents install [--agent <id>] [--yes]` from the target project. Setup
uses the nearest parent containing `sfdx-project.json` or the current directory
if it is outside a Salesforce project. To install into another project, change
into that directory and run the command there.

`--agent` selects a Vercel skills agent ID such as `codex` or `claude-code`.
`--yes` skips the installer prompts. Otherwise skills handles agent selection
and confirmation interactively. Use Node.js 22.20 or newer with npm and
`npx` on PATH. The first run may need npm registry access. Help and setup
work without a Salesforce login or daemon.

The command copies the bundled `sfd` skill (`skills/sfd/SKILL.md`, shipped in
the npm package) into the agent's project skills
directory, for example `.agents/skills/sfd/SKILL.md` for Codex or
`.claude/skills/sfd/SKILL.md` for Claude Code. It then writes the
`<!-- sfd:start -->` block in `AGENTS.md`. Each rerun refreshes the same
skill copy and managed block. Setup preserves other instructions, newline
style and file permissions. It validates existing instructions as UTF-8
before starting skills, then re-reads them before atomically replacing the
file. If an instructions write fails after the skill was installed, fix the
reported file error and rerun setup.

Setup pins Vercel skills to `1.11.0` in `src/agents-install.mjs`. Its
`add` options select the bundled skill, enforce project and copy mode, and
disable installer config, lockfile writes and Git ignore edits. To update the
pin, check the candidate's `npx --yes skills@<version> add --help`, verify the
interactive result messages, and smoke-test setup and a rerun with the packed
sfd executable in a clean project. See the [Vercel skills CLI reference](https://github.com/vercel-labs/skills/blob/v1.11.0/docs/commands.md).

## Output

The block starts with `<!-- sfd:start -->` and ends with `<!-- sfd:end -->`. In
between are a preamble, one bullet per command or command group, and a footer
with the `sfd help <command>` pointer, the `-o` rule, the exit codes and the
`sf … --json` fallback. The `help` entry gets no bullet: `snippet()` filters it
out, so its `agentTip` is not used. Run `sfd agents-snippet` to see the current text.

The built-in block must stay at 15 lines or fewer (tested). Plugin commands
use an additional budget of six per plugin and 20 overall; omitted commands
collapse to a namespace help pointer. Without plugins, output is unchanged.
Agents load it into every session, so keep each tip short.

## Snippet line rules

- Without `agentTip`, the tip is `${args}: ${summary}`.
- The text before the first `": "` becomes the usage after `sfd <name>`. The
  text after it is the description. Use `": description"` when there is no
  usage. **Every tip must contain `": "`**. Snippet generation rejects invalid
  tips with an error naming the command.
- `agentGroup` entries that are adjacent in `COMMANDS` share one bullet, joined
  by `; `. The four lifecycle entries form one bullet this way.
- Without `agentTip`, newlines in `summary` become spaces in the snippet.

Plugin tips use the same separator. A missing tip or one without `": "`
falls back to the command summary with no usage suffix, so a malformed plugin
tip cannot prevent the snippet from rendering.

## Writing into a file

`sfd agents-snippet --write [file]` chooses its target like this:

- With a path, the path resolves from the current directory.
- Without a path, the target is the project root (`findProjectDir(cwd)`, or the
  current directory outside a project). It is the first existing `AGENTS.md`,
  then `CLAUDE.md`. If neither exists, `AGENTS.md` is created.

`upsertSnippet(text, block, preserveWhitespace)` in `src/snippet.mjs` applies these
rules. `agents install` passes `preserveWhitespace` as true, which also makes the
block use the file's first newline style (CRLF or LF) and, when appending, keeps
the existing text and trailing whitespace, adding only the newlines needed to
separate the block from it:

- Both markers present, start before end: only that range (markers included) is
  replaced. Every other byte is kept.
- No markers: the block is appended after the existing text, trimmed of trailing
  whitespace, with one blank line between them and a trailing newline. An empty
  file gets just the block.
- Only one marker, markers in the wrong order, more than one block, or nested
  markers: the upsert throws. The CLI exits 2 with
  `Malformed sfd block in <file>: <reason>` and leaves the file unchanged.

The file is written only when its content changes. The CLI prints `Created
<file>`, `Updated <file>`, or `<file> already up to date`.
Target read or write failures are usage errors (exit 2), with the target path
and filesystem error in the message. A missing file is created if its parent
directory exists.

Argument rules: without `--write`, the command takes no positional argument.
With `--write`, it takes at most one path. Anything else is a usage error
(exit 2).

## Keeping it in sync

- Change command wording in the adapter's `agentTip`, `agentGroup` or `summary`
  (`src/cli/<name>.mjs`). Change the preamble or footer in `src/snippet.mjs`.
  The footer's exit codes must match the top-level `USAGE` in `bin/sfd.mjs`
  (0 to 4).
- When the command list changes, update the README command table and the
  "Using sfd with coding agents" section. Other steps for adding a command are
  in [cli-help.md](cli-help.md#keeping-it-in-sync).
- Run `npm test` before committing. It covers the upsert rules, file selection,
  malformed-block errors, the no-daemon guarantee and the snippet's line limit.

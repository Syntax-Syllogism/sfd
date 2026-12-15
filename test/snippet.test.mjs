import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { COMMANDS, commandHelp } from "../src/commands.mjs";
import { snippet, upsertSnippet } from "../src/snippet.mjs";

const cli = resolve("bin/sfd.mjs");
const block = snippet();

// Keep plugins installed in the developer's real sf data dir out of snippet output.
function isolatedEnv(cwd) {
  return {
    ...process.env,
    SFD_RUNTIME_DIR: join(cwd, "runtime"),
    SFD_SF_ROOT: join(cwd, "no-sf"),
    SF_DATA_DIR: join(cwd, "no-sf-data"),
    SFD_PLUGIN_PATHS: "",
    SFD_PLUGIN_PATHS_ONLY: "",
    SF_TARGET_ORG: ""
  };
}

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "sfd snippet-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = join(cwd, "runtime");
  const runAt = (directory, env, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: directory, encoding: "utf8", timeout: 10000,
      env: { ...isolatedEnv(cwd), ...env }
    });
    assert.ifError(result.error);
    for (const file of ["sfd.sock", "sfd.pid"]) assert.equal(existsSync(join(runtime, file)), false, "local command must not start the daemon");
    return result;
  };
  return { cwd, runAt, run: (...args) => runAt(cwd, {}, ...args) };
}

test("snippet includes all command metadata and token tips within 15 lines", () => {
  assert.ok(block.split("\n").length <= 15);
  for (const { name } of COMMANDS) assert.ok(block.includes(`sfd ${name}`), name);
  assert.ok(block.includes('query "<soql>" --csv --limit 200'));
  assert.ok(block.includes("logs get latest"));
  assert.ok(block.includes("test -n <class> [-y]"));
  assert.ok(block.includes("sf … --json"));
  assert.ok(block.startsWith("<!-- sfd:start -->\n"));
  assert.ok(block.endsWith("\n<!-- sfd:end -->"));
});

test("snippet footer lists the same exit codes as sfd --help", () => {
  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" }).stdout;
  const codes = text => [...text.matchAll(/\b(\d) [a-z]/g)].map(m => m[1]);
  const usage = codes(help.slice(help.indexOf("Exit codes:")));
  const footer = codes(block.slice(block.indexOf("Exit:")).split("For anything else")[0]);
  assert.deepEqual(usage, ["0", "1", "2", "3", "4"]);
  assert.deepEqual(footer, usage);
});

test("new command metadata automatically appears in help and snippet", () => {
  COMMANDS.push({ name: "future-command", args: "<value>", summary: "Future command" });
  try {
    assert.ok(commandHelp().includes("future-command <value>"));
    assert.ok(snippet().includes("`sfd future-command <value>`: Future command"));
  } finally { COMMANDS.pop(); }
});

test("snippet rejects agent tips without a usage-description separator", () => {
  COMMANDS.push({ name: "invalid-command", args: "", summary: "Invalid command", agentTip: "missing separator" });
  try {
    assert.throws(() => snippet(), /Invalid agentTip for invalid-command: expected ": " separator/);
  } finally { COMMANDS.pop(); }
});

test("upsert creates and appends with one blank line and a trailing newline", () => {
  assert.equal(upsertSnippet("", block), `${block}\n`);
  for (const suffix of ["", "\n", "\n\n\n", " \n\t"]) {
    assert.equal(upsertSnippet(`Existing instructions${suffix}`, block), `Existing instructions\n\n${block}\n`);
  }
});

test("upsert replaces only the marked range and is idempotent", () => {
  const prefix = "# Instructions\r\nKeep these spaces  \n\n";
  const suffix = "\r\n\nOther instructions  ";
  const original = `${prefix}<!-- sfd:start -->\nold\n<!-- sfd:end -->${suffix}`;
  const updated = `${prefix}${block}${suffix}`;
  assert.equal(upsertSnippet(original, block), updated);
  assert.equal(upsertSnippet(updated, block), updated);
  assert.equal(upsertSnippet(`${block}\n`, block), `${block}\n`);
});

test("upsert rejects incomplete, reversed, duplicate and nested markers", () => {
  for (const text of ["<!-- sfd:start -->", "<!-- sfd:end -->", "<!-- sfd:end --><!-- sfd:start -->", `${block}\n${block}`, "<!-- sfd:start --><!-- sfd:start --><!-- sfd:end -->"]) {
    assert.throws(() => upsertSnippet(text, block));
  }
});

test("CLI prints the snippet without an org or daemon", t => {
  const { run } = fixture(t);
  const result = run("agents-snippet");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${block}\n`);
});

test("CLI defaults to CLAUDE.md at project root from a child directory", t => {
  const { cwd, run } = fixture(t);
  writeFileSync(join(cwd, "sfdx-project.json"), "{}");
  writeFileSync(join(cwd, "CLAUDE.md"), "# Claude\n");
  mkdirSync(join(cwd, "child"));
  const result = spawnSync(process.execPath, [cli, "agents-snippet", "--write"], {
    cwd: join(cwd, "child"), encoding: "utf8", timeout: 10000,
    env: isolatedEnv(cwd)
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Updated CLAUDE.md\n");
  assert.equal(readFileSync(join(cwd, "CLAUDE.md"), "utf8"), `# Claude\n\n${block}\n`);
  assert.equal(existsSync(join(cwd, "child", "AGENTS.md")), false);
  assert.equal(run("agents-snippet", "--write").stdout, "CLAUDE.md already up to date\n");
});

test("CLI creates AGENTS.md, prefers it over CLAUDE.md, and avoids rewriting", t => {
  const { cwd, run } = fixture(t);
  writeFileSync(join(cwd, "sfdx-project.json"), "{}");
  const file = join(cwd, "AGENTS.md");
  const first = run("agents-snippet", "--write");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, "Created AGENTS.md\n");
  assert.equal(readFileSync(file, "utf8"), `${block}\n`);
  const before = statSync(file, { bigint: true }).mtimeNs;
  writeFileSync(join(cwd, "CLAUDE.md"), "untouched");
  const second = run("agents-snippet", "--write");
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, "AGENTS.md already up to date\n");
  assert.equal(statSync(file, { bigint: true }).mtimeNs, before);
  assert.equal(readFileSync(join(cwd, "CLAUDE.md"), "utf8"), "untouched");
});

test("CLI falls back to cwd and supports explicit relative and absolute paths", t => {
  const { cwd, run } = fixture(t);
  assert.equal(run("agents-snippet", "--write").status, 0);
  assert.equal(existsSync(join(cwd, "AGENTS.md")), true);
  mkdirSync(join(cwd, "docs"));
  for (const file of ["docs/CLAUDE.md", join(cwd, "custom.md")]) {
    const result = run("agents-snippet", "--write", file);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(resolve(cwd, file), "utf8"), `${block}\n`);
  }
});

test("CLI rejects malformed blocks with exit 2 and leaves files intact", t => {
  const { cwd, run } = fixture(t);
  const file = join(cwd, "AGENTS.md");
  const original = "Keep\n<!-- sfd:start -->\nold";
  writeFileSync(file, original);
  const result = run("agents-snippet", "--write");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Malformed sfd block in AGENTS.md: found start marker without end/);
  assert.equal(readFileSync(file, "utf8"), original);
  for (const args of [["extra"], ["--write", "one", "two"]]) {
    assert.equal(run("agents-snippet", ...args).status, 2);
  }
});

test("CLI reports target read and write failures as local usage errors", t => {
  const { cwd, run } = fixture(t);
  mkdirSync(join(cwd, "directory"));
  for (const [file, operation, code] of [
    ["directory", "read", "EISDIR"],
    ["missing-parent/AGENTS.md", "write", "ENOENT"]
  ]) {
    const result = run("agents-snippet", "--write", file);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(`Cannot ${operation} target file ${join(cwd, file)}:`), result.stderr);
    assert.ok(result.stderr.includes(code), result.stderr);
    assert.doesNotMatch(result.stderr, /daemon|log:/);
  }
  assert.ok(statSync(join(cwd, "directory")).isDirectory());
  assert.equal(existsSync(join(cwd, "missing-parent")), false);
});

function installFixture(t) {
  const { cwd, runAt } = fixture(t);
  const bin = join(cwd, "stub tools");
  const windows = process.platform === "win32";
  const stub = windows ? join(bin, "node_modules", "npm", "bin", "npx-cli.js") : join(bin, "npx");
  mkdirSync(dirname(stub), { recursive: true });
  if (windows) writeFileSync(join(bin, "npx.cmd"), "@exit /b 99\r\n");
  writeFileSync(stub, `#!/usr/bin/env node
    const fs = require("node:fs");
    const path = require("node:path");
    const args = process.argv.slice(2);
    fs.writeFileSync("skills-call.json", JSON.stringify({ cwd: process.cwd(), args }));
    switch (process.env.SFD_TEST_SKILLS) {
      case "fail": process.exit(17);
      case "cancel": console.log("Installation cancelled"); process.exit(0);
      case "signal": process.kill(process.pid, "SIGTERM"); break;
      case "no-op": process.exit(0);
      case "edit": fs.appendFileSync("AGENTS.md", "\\r\\nAdded while skills ran  \\r\\n"); break;
      case "block-write": fs.symlinkSync(path.join("missing parent", "instructions.md"), "AGENTS.md", "file"); break;
    }
    const agent = args[args.indexOf("--agent") + 1];
    const directory = path.join(agent === "claude-code" ? ".claude" : ".agents", "skills", "sfd");
    fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(path.join(args[3], "SKILL.md"), path.join(directory, "SKILL.md"));
    console.log("Installed 1 skill");
  `, { mode: 0o755 });
  return {
    cwd, runAt,
    file: join(cwd, "AGENTS.md"),
    call: join(cwd, "skills-call.json"),
    install(args, outcome, directory = cwd) {
      return runAt(directory, { PATH: [bin, process.env.PATH].join(delimiter), SFD_TEST_SKILLS: outcome }, "agents", "install", ...args);
    }
  };
}

test("setup uses the Salesforce project for both artifacts and leaves legacy CLAUDE.md alone", t => {
  const { cwd, file, call, install } = installFixture(t);
  const child = join(cwd, "child with spaces");
  mkdirSync(child);
  writeFileSync(join(cwd, "sfdx-project.json"), "{}");
  writeFileSync(join(cwd, "CLAUDE.md"), "Legacy instructions\n");
  const args = ["--agent", "claude-code", "--yes"];
  const result = install(args, undefined, child);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Created AGENTS\.md/);
  const invoked = JSON.parse(readFileSync(call, "utf8"));
  assert.equal(invoked.cwd, cwd);
  assert.deepEqual(invoked.args, ["--yes", "skills@1.11.0", "add", invoked.args[3],
    "--skill", "sfd", "--project", "--copy", "--no-lockfile", "--no-gitignore", "--no-config",
    "--agent", "claude-code", "--yes"]);
  assert.equal(resolve(invoked.args[3]), resolve("skills/sfd"));
  assert.equal(readFileSync(file, "utf8"), `${block}\n`);
  assert.equal(readFileSync(join(cwd, "CLAUDE.md"), "utf8"), "Legacy instructions\n");
  const skill = join(cwd, ".claude", "skills", "sfd", "SKILL.md");
  assert.match(readFileSync(skill, "utf8"), /^---\r?\nname: sfd\r?\ndescription:/);
  const before = statSync(file, { bigint: true }).mtimeNs;
  assert.match(install(args).stdout, /AGENTS\.md already up to date/);
  assert.equal(statSync(file, { bigint: true }).mtimeNs, before);
  assert.equal(existsSync(join(child, "AGENTS.md")), false);
});

test("setup preserves CRLF, mode, a peer block and edits made while skills runs", t => {
  const { cwd, file, call, install } = installFixture(t);
  const prefix = "\uFEFF# Keep  \r\n<!-- other:start -->\r\nOther tool\r\n<!-- other:end -->\r\n";
  writeFileSync(file, `${prefix}<!-- sfd:start -->\r\nold\r\n<!-- sfd:end -->\r\n`);
  if (process.platform !== "win32") chmodSync(file, 0o640);
  const result = install([], "edit");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(readFileSync(call, "utf8")).cwd, cwd);
  assert.equal(JSON.parse(readFileSync(call, "utf8")).args.at(-1), "--no-config");
  assert.equal(readFileSync(file, "utf8"), prefix + block.replaceAll("\n", "\r\n") + "\r\n\r\nAdded while skills ran  \r\n");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o640);
});

test("setup appends without trimming unrelated instructions", t => {
  const { file, install } = installFixture(t);
  const original = "# Existing  \r\n\r\n\r\n";
  writeFileSync(file, original);
  const result = install(["--yes"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(file, "utf8"), original + block.replaceAll("\n", "\r\n") + "\r\n");
});

test("setup rejects bad arguments, malformed blocks and invalid UTF-8 before running skills", t => {
  const { file, call, install } = installFixture(t);
  for (const args of [["extra"], ["--agent", ""], ["--agent=--global"], ["--agent", "codex", "--agent", "cursor"]]) {
    assert.equal(install(args).status, 2);
  }
  for (const original of [Buffer.from("<!-- sfd:start -->"), Buffer.from(`${block}\n${block}`), Buffer.from([0xff])]) {
    writeFileSync(file, original);
    const result = install(["--yes"]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Malformed sfd block|not valid for encoding utf-8/i);
    assert.deepEqual(readFileSync(file), original);
  }
  assert.equal(existsSync(call), false);
});

test("setup reports missing npx, child errors and cancellation, and then retries", t => {
  const { cwd, file, install, runAt } = installFixture(t);
  const empty = join(cwd, "empty");
  mkdirSync(empty);
  const env = { PATH: empty };
  assert.equal(runAt(cwd, env, "agents", "install", "--help").status, 0);
  const missing = runAt(cwd, env, "agents", "install", "--yes");
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /Cannot find npx.*Node\.js/);
  const failures = [["fail", /status 17/], ["cancel", /cancelled/], ["no-op", /did not report an installed skill/]];
  if (process.platform !== "win32") failures.push(["signal", /cancelled/]);
  for (const [outcome, error] of failures) {
    const result = install(["--yes"], outcome);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
    assert.equal(existsSync(file), false);
  }
  assert.equal(install(["--yes"]).status, 0);
  assert.equal(readFileSync(file, "utf8"), `${block}\n`);
});

test("setup reports partial success and retries a write through a symlink", { skip: process.platform === "win32" }, t => {
  const { cwd, file, install } = installFixture(t);
  const result = install(["--yes"], "block-write");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Installed the sfd skill, but could not update/);
  assert.match(result.stderr, /Cannot write target file/);
  assert.equal(existsSync(join(cwd, ".agents", "skills", "sfd", "SKILL.md")), true);
  assert.equal(lstatSync(file).isSymbolicLink(), true);
  mkdirSync(join(cwd, "missing parent"));
  assert.equal(install(["--yes"]).status, 0);
  assert.equal(lstatSync(file).isSymbolicLink(), true);
  assert.equal(readFileSync(join(cwd, "missing parent", "instructions.md"), "utf8"), `${block}\n`);
});

const expectedCommands = "  help [-a | -g] [<command|guide>]\n                        Show command manuals and concept guides\n  query <soql>          Run SOQL (first 2,000 rows by default). --no-limit for all rows; --limit <n>, --tooling, --all, --csv. --sf-json for sf-compatible JSON\n  apex [file]           Run anonymous Apex from a file, -f <file>, or stdin. --log for the full debug log. --sf-json for sf-compatible JSON\n  rest <path>           Call a REST path or a URL on the org's instance. -X <method>, --body <json|@file>\n  describe <sobject>    Compact describe. --tooling, --raw for the full describe, --fresh to refresh cached describes. --sf-json for sf-compatible JSON\n  list-metadata-types   List supported metadata types (cached per org and API version)\n  list-metadata -m <Type>[,<Type>…]\n                        List metadata names. -m repeatable, --folder <name>, --details for audit fields\n  deploy                Deploy source. -d <path> (repeatable), -m <Type[:Name]> (repeatable),\n                        --check-only, -l <test level>, -t <test> (repeatable), -w <minutes>\n  retrieve              Retrieve source. -d <path>, -m <Type[:Name]> or -x <package.xml>,\n                        -w <minutes>, --ignore-conflicts. No selector pulls tracked remote changes\n  tracking              Show source-tracked changes. --local | --remote, --conflicts (conflicts only)\n  test                  Run Apex tests. -n <class> (repeatable), -t <Class.method> (repeatable),\n                        -s <suite> (repeatable), -l <test level>, -c (coverage), -w <minutes>, --logs, --no-trace,\n                        -y/--synchronous (one class; no suites; RunSpecifiedTests only; -w affects socket timeout only)\n  logs                  List recent debug logs. --count/--limit <10>, --user <username>, --no-trace\n  logs get <id|latest>  Print a filtered log. --full for raw text, --no-trace\n  org                   Show the resolved org (username, id, instance, API version). --sf-json for sf-compatible JSON\n  org list [--all] [--status]\n                        List authenticated orgs (local; --status pings). --sf-json for sf-compatible JSON\n  hook <agent|check|install|uninstall>\n                        Integrate with Claude Code, Codex CLI or Gemini CLI\n  start | stop | status | reload\n                        Manage the daemon. reload drops cached orgs and auth state";

test("help renders registered command text from shared metadata", t => {
  const { run } = fixture(t);
  const result = run("--help");
  assert.equal(result.status, 0, result.stderr);
  const commands = result.stdout.split("Commands:\n")[1].split("\n\nCommon options:")[0];
  assert.equal(commands, commandHelp());
  assert.match(commands, /agents install \[--agent <id>\] \[--yes\]/);
  const existingCommands = commands.split("\n").filter(line => !line.startsWith("  impact ") && !line.includes("What a save sets off") && !line.startsWith("  record ") && !line.startsWith("  op ") && !line.includes("Run a plugin operation or preview its plan") && !line.startsWith("  plugin list ") && !line.includes("List plugin operations, effects, worker state and problems") && !line.startsWith("  agents-snippet ") && !line.includes("Print agent instructions, or update") && !line.startsWith("  agents install ") && !line.includes("Install sfd agent instructions and skill") && !line.startsWith("  discover ") && !line.includes("Report missed sfd opportunities")).join("\n");
  assert.equal(existingCommands, expectedCommands);
});

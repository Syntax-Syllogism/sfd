import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { validateCliTable } from "../packages/sfd-plugin/validate.mjs";
import { loadTable, refreshTableMetadata } from "../src/plugin/table-cache.mjs";
import { mergeTables, matchCommand, parseCommand, formatPlugin, pluginManual, pluginGroupHelp, splitExampleArgs, checkCliExamples, validateCommandInvocation } from "../src/plugin/cli-table.mjs";
import { runParity } from "../src/plugin/parity.mjs";
import { rewrite } from "../src/rewrite.mjs";
import { snippet } from "../src/snippet.mjs";
import { handle } from "../src/hooks.mjs";
import { renderCommandManual, renderHelpIndex } from "../src/help-topics.mjs";

const fixture = resolve("test/fixtures/plugins/echo");
const table = JSON.parse(readFileSync(join(fixture, "cli.json")));
const descriptor = { id: "echo.say", cliId: "echo:say", summary: "Echo text", effects: ["read"], optionsSchema: { shape: { text: {} } } };
const merged = { plugins: [{ name: "echo", root: fixture, commands: table.commands }] };

test("validates structural and descriptor constraints without throwing on malformed input", () => {
  assert.deepEqual(validateCliTable(table, [descriptor]), []);
  const cases = [
    [t => t.apiVersion = 1, /apiVersion/],
    [t => t.commands[0].operation = "echo.missing", /does not exist/],
    [t => t.commands[0].name = ["other", "say"], /namespace/],
    [t => t.commands.push(t.commands[0]), /duplicate command/],
    [t => t.commands[0].flags.push(t.commands[0].flags[0]), /duplicate flag/],
    [t => t.commands[0].flags[0].char = "tt", /char/],
    [t => t.commands[0].flags.push({ name: "other", type: "string", char: "t" }), /char/],
    [t => t.commands[0].flags[0].option = "missing", /option key/],
    [t => t.commands[0].flags.push({ name: "target-org", type: "string", option: "text" }), /reserved/],
    [t => t.commands[0].sf = ["echo", "other"], /cliId/],
    [t => t.commands[0].sf = "echo say", /cliId/],
    [t => t.commands[0].formatter = { module: "./../escape.mjs" }, /formatter/],
    [t => t.commands[0].flags = [null], /flag must/],
    [t => t.commands[0].flags[0].char = "h", /reserved/],
    [t => t.commands[0].flags.push({ name: "confirm", type: "string" }), /confirm is reserved/],
    [t => t.commands[0].flags.push({ name: "confirm", type: "boolean", required: true }), /confirm is reserved/]
  ];
  for (const [mutate, expected] of cases) {
    const copy = structuredClone(table); mutate(copy);
    assert.match(validateCliTable(copy, [descriptor]).join(";"), expected);
  }
  for (const value of [null, [], {}, { apiVersion: 0, commands: [null, {}] }]) assert.ok(validateCliTable(value).length);
  assert.match(validateCliTable(table, [{ ...descriptor, optionsSchema: {} }]).join(";"), /warning:.*shape/);
});

test("merges first discovered commands and protects built-in namespaces", () => {
  const command = table.commands[0];
  const plugins = mergeTables([
    { name: "one", commands: [command, { ...command, name: ["query", "other"] }] },
    { name: "two", commands: [command] }
  ]);
  assert.equal(plugins[0].commands.length, 1);
  assert.equal(plugins[1].commands.length, 0);
  assert.match(plugins[0].problems[0], /built-in/);
  assert.match(plugins[1].problems[0], /one/);

  // A plugin declaring both `foo` and `foo bar baz` keeps both regardless of order.
  const nested = mergeTables([
    { name: "one", commands: [{ ...command, name: ["foo"] }, { ...command, name: ["foo", "bar", "baz"] }] }
  ]);
  assert.equal(nested[0].commands.length, 2);
  assert.deepEqual(nested[0].problems, []);
});

test("parses typed flags, repetition, required values and longest command", () => {
  const command = { name: "echo say", flags: [
    ...table.commands[0].flags, { name: "n", type: "integer", option: "n", multiple: true },
    { name: "file", type: "file", option: "file" }, { name: "loud", type: "boolean", option: "loud" }
  ] };
  const result = parseCommand(["echo", "say", "--text", "hi", "--n", "2", "--n", "3", "--file", "x", "--loud", "-o", "dev"], command, "/tmp");
  assert.deepEqual(result.options, { text: "hi", n: [2, 3], file: resolve("/tmp", "x"), loud: true });
  assert.equal(result.values["target-org"], "dev");
  assert.throws(() => parseCommand(["echo", "say"], command), /required/);
  assert.throws(() => parseCommand(["echo", "say", "--text", "hi", "--n", "1.2"], command), /integer/);
  assert.throws(() => parseCommand(["echo", "say", "--text", "hi", "extra"], command), /positional/);
  assert.equal(matchCommand(["echo", "say", "more"], { plugins: [{ ...merged.plugins[0], commands: [...table.commands, { ...table.commands[0], name: ["echo", "say", "more"] }] }] }).name, "echo say more");
});

test("plugin rewrites preserve strict shell and flag rules", () => {
  assert.equal(rewrite("sf echo say --text hi -o dev", { table: merged }).command, "sfd echo say --text 'hi' -o 'dev'");
  for (const command of ["sf echo say --unknown hi", "sf echo say --text -hi", "sf echo say --help", "sf echo say --text $X"]) assert.ok(rewrite(command, { table: merged }).skip);
  assert.equal(rewrite("sf echo say --text hi", { shell: "powershell", table: merged }).command, "sfd echo say --text 'hi'");
});

test("plugin rewrites require every required flag and accept aliases in both shells", () => {
  const commands = structuredClone(table.commands);
  commands[0].flags.push({ name: "force", type: "boolean", required: true });
  commands[0].flags.push({ name: "target-org", type: "string", required: true });
  const requiredTable = { plugins: [{ ...merged.plugins[0], commands }] };
  for (const shell of ["posix", "powershell"]) {
    assert.match(rewrite("sf echo say", { shell, table: merged }).skip, /required --text/);
    for (const flags of ["--text hi", "--force -o dev", "--text hi --force"]) {
      assert.match(rewrite(`sf echo say ${flags}`, { shell, table: requiredTable }).skip, /required/);
    }
    for (const flags of ["--text hi --force --target-org dev", "-t hi --force -o dev", "--text=hi --force -o=dev"]) {
      assert.equal(rewrite(`sf echo say ${flags}`, { shell, table: requiredTable }).command,
        "sfd echo say --text 'hi' --force -o 'dev'");
    }
  }
});

test("plugin rewrites never forward --confirm, even from an unvalidated table that declares it", () => {
  const commands = structuredClone(table.commands);
  commands[0].flags.push({ name: "confirm", type: "string" });
  const declared = { plugins: [{ ...merged.plugins[0], commands }] };
  for (const shell of ["posix", "powershell"]) {
    for (const flags of ["--confirm abc123def456", "--confirm=abc123def456"]) {
      for (const source of [merged, declared]) {
        assert.match(rewrite(`sf echo say --text hi ${flags}`, { shell, table: source }).skip, /unsupported flag --confirm/);
      }
    }
  }
});

test("plugin rewrites enforce required host json without throwing in both shells", () => {
  const required = structuredClone(table);
  required.commands[0].flags.push({ name: "json", type: "boolean", required: true });
  assert.deepEqual(validateCliTable(required, [descriptor]), []);
  const requiredTable = { plugins: [{ ...merged.plugins[0], commands: required.commands }] };
  for (const shell of ["posix", "powershell"]) {
    assert.equal(rewrite("sf echo say --text hi", { shell, table: requiredTable }).skip,
      "missing required --json flag");
    assert.equal(rewrite("sf echo say --text hi --json", { shell, table: requiredTable }).command,
      "sfd echo say --text 'hi' --json");
  }
});

test("plugin rewrites carry declared effects to the hook policy check; unknown effects count as org-write", () => {
  const known = { plugins: [{ ...merged.plugins[0], commands: [{ ...table.commands[0], effects: ["read"] }] }] };
  const unknown = { plugins: [{ ...merged.plugins[0], commands: [{ ...table.commands[0], effects: undefined }] }] };
  for (const shell of ["posix", "powershell"]) {
    assert.deepEqual(rewrite("sf echo say --text hi", { shell, table: known, includePolicy: true }).policyCalls[0].effects, ["read"]);
    assert.deepEqual(rewrite("sf echo say --text hi", { shell, table: unknown, includePolicy: true }).policyCalls[0].effects, ["org-write"]);
  }
});

test("namespace help excludes unrelated commands in the same plugin", () => {
  const commands = [table.commands[0], { ...table.commands[0], name: ["other", "say"], operation: "other.say" }];
  const mixed = { plugins: [{ ...merged.plugins[0], commands }] };
  assert.equal(renderCommandManual("echo", mixed), [
    "Usage: sfd echo <command> [flags]",
    "",
    "Commands:",
    "  echo say              Echo text",
    "",
    "Run 'sfd echo <command> --help' for details."
  ].join("\n"));
  assert.equal(renderCommandManual("other", mixed), [
    "Usage: sfd other <command> [flags]",
    "",
    "Commands:",
    "  other say             Echo text",
    "",
    "Run 'sfd other <command> --help' for details."
  ].join("\n"));
  assert.equal(renderCommandManual("missing", mixed), undefined);
});

test("plugin snippets fall back to the summary for missing or malformed tips", () => {
  for (const agentTip of [undefined, "missing separator"]) {
    const commands = [{ ...table.commands[0], agentTip, summary: "Echo\ntext" }];
    const output = snippet({ plugins: [{ ...merged.plugins[0], commands }] });
    assert.ok(output.includes("- `sfd echo say`: Echo text"));
    assert.ok(!output.includes("missing separator"));
  }
});

test("help and snippet use plugin entries and enforce command budgets", () => {
  assert.equal(snippet(), snippet({ plugins: [] }));
  assert.match(snippet(merged), /sfd echo say --text <text>/);
  const commands = Array.from({ length: 30 }, (_, i) => ({ ...table.commands[0], name: ["echo", `cmd${i}`] }));
  const output = snippet({ plugins: [{ name: "echo", commands }] });
  assert.equal((output.match(/sfd echo cmd/g) ?? []).length, 6);
  assert.match(output, /24 more commands/);
  assert.match(renderHelpIndex({ table: merged }), /Plugin echo:/);
  assert.match(renderCommandManual("echo say", merged), /--text.*required/);
});

test("cache rebuilds missing and corrupt files, invalidates edits and runs warm in under one second", t => {
  const root = mkdtempSync(join(tmpdir(), "sfd-table-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plugin = join(root, "echo"); cpSync(fixture, plugin, { recursive: true });
  const env = { SFD_RUNTIME_DIR: join(root, "runtime"), SFD_PLUGIN_PATHS: plugin, SFD_PLUGIN_PATHS_ONLY: "1" };
  const first = loadTable({ env }); assert.equal(first.plugins[0].commands.length, 1);
  const start = performance.now();
  for (let i = 0; i < 100; i++) assert.equal(loadTable({ env }).key, first.key);
  assert.ok(performance.now() - start < 1000);
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "sf echo say --text hi" } });
  assert.match(handle("claude", input, env), /sfd echo say/);
  writeFileSync(join(env.SFD_RUNTIME_DIR, "plugin-table.json"), "{");
  assert.equal(loadTable({ env }).plugins[0].commands.length, 1);
  const copy = structuredClone(table); copy.commands[0].summary = "Changed";
  writeFileSync(join(plugin, "cli.json"), JSON.stringify(copy));
  assert.notEqual(loadTable({ env }).key, first.key);
  utimesSync(join(plugin, "package.json"), new Date(), new Date(Date.now() + 2000));
  const changed = loadTable({ env });
  assert.notEqual(changed.key, first.key);
  refreshTableMetadata([{ root: plugin, operations: [descriptor], problems: [] }], env);
  assert.match(renderCommandManual("echo say", loadTable({ env })), /Effects: read/);
  writeFileSync(join(plugin, "cli.json"), '{"apiVersion": 1, "commands": []}');
  assert.equal(loadTable({ env }).plugins[0].commands.length, 0);
  assert.equal(handle("claude", input, env), "");
});

test("repeated metadata refreshes keep table advisories unique", t => {
  const root = mkdtempSync(join(tmpdir(), "sfd-table-advisories-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plugin = join(root, "echo"); cpSync(fixture, plugin, { recursive: true });
  const env = { SFD_RUNTIME_DIR: join(root, "runtime"), SFD_PLUGIN_PATHS: plugin, SFD_PLUGIN_PATHS_ONLY: "1" };
  const entry = { root: plugin, operations: [{ ...descriptor, optionsSchema: {} }], problems: [] };
  const first = refreshTableMetadata([entry], env).plugins[0].problems;
  assert.equal(first.length, 1);
  assert.match(first[0], /warning:.*shape/);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(refreshTableMetadata([entry], env).plugins[0].problems, first);
    assert.deepEqual(entry.problems, first);
    assert.deepEqual(loadTable({ env }).plugins[0].problems, first);
  }
});

test("preserves plugin-declared --async flags instead of overwriting with host --async", () => {
  const stringAsync = {
    apiVersion: 0,
    commands: [{
      ...table.commands[0],
      flags: [{ name: "async", type: "string", char: "a", option: "text" }]
    }]
  };
  const problems = validateCliTable(stringAsync, [descriptor]);
  assert.equal(problems.some(p => !p.startsWith("warning: ")), false);
  assert.match(problems.join(";"), /warning:.*--async collides/);

  const parsedStr = parseCommand(["echo", "say", "--async", "hello"], { ...stringAsync.commands[0], name: "echo say" });
  assert.equal(parsedStr.hostAsync, false);
  assert.deepEqual(parsedStr.options, { text: "hello" });
  assert.equal(pluginManual({ ...stringAsync.commands[0], name: "echo say" }).includes("  --async  "), false);

  const parsedShort = parseCommand(["echo", "say", "-a", "world"], { ...stringAsync.commands[0], name: "echo say" });
  assert.equal(parsedShort.hostAsync, false);
  assert.deepEqual(parsedShort.options, { text: "world" });

  const boolAsync = {
    apiVersion: 0,
    commands: [{
      ...table.commands[0],
      flags: [{ name: "async", type: "boolean", option: "loud" }]
    }]
  };
  const parsedBool = parseCommand(["echo", "say", "--async"], { ...boolAsync.commands[0], name: "echo say" });
  assert.equal(parsedBool.hostAsync, false);
  assert.deepEqual(parsedBool.options, { loud: true });

  // Unmapped boolean --async keeps its alias and enables host --async.
  const hostBool = {
    apiVersion: 0,
    commands: [{
      ...table.commands[0],
      flags: [{ name: "async", type: "boolean", char: "a" }]
    }]
  };
  assert.deepEqual(validateCliTable(hostBool, [descriptor]), []);
  const parsedHost = parseCommand(["echo", "say", "-a"], { ...hostBool.commands[0], name: "echo say" });
  assert.equal(parsedHost.hostAsync, true);

  // Command without --async gets host --async.
  const parsedDefault = parseCommand(["echo", "say", "--text", "hi", "--async"], { ...table.commands[0], name: "echo say" });
  assert.equal(parsedDefault.hostAsync, true);
  assert.deepEqual(parsedDefault.options, { text: "hi" });
  assert.equal(pluginManual({ ...table.commands[0], name: "echo say" }).includes("--async"), true);
});

test("formatters reuse CSV and support table, summary, JSON and client modules", async t => {
  const rows = [{ name: "a,b", n: 2 }];
  assert.match(await formatPlugin(rows, { formatter: "csv" }), /"a,b"/);
  assert.match(await formatPlugin(rows, { formatter: "table" }), /name\s+n/);
  assert.equal(await formatPlugin({ summary: "done" }, { formatter: "summary" }), "done");
  assert.deepEqual(JSON.parse(await formatPlugin(rows, { formatter: "json" })), rows);
  const root = mkdtempSync(join(tmpdir(), "sfd-formatter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "format.mjs"), 'export default data => `value: ${data.n}`;');
  assert.equal(await formatPlugin({ n: 2 }, { root, formatter: { module: "./format.mjs" } }), "value: 2");
  await assert.rejects(formatPlugin({}, { root, formatter: { module: "../missing.mjs" } }));
});

test("validates optional CLI help metadata fields and keeps unknown keys accepted", () => {
  const rich = structuredClone(table);
  rich.commands[0].description = "Detailed description of the command.";
  rich.commands[0].notes = ["Pass exactly one selector flag."];
  rich.commands[0].examples = [{ command: "sfd echo say --text 'hi there'", description: "Greet someone" }];
  rich.commands[0].extraFutureKey = true;
  rich.commands[0].flags.push(
    { name: "type", type: "string", description: "Entry type", choices: ["a", "b", "c"], default: "a", extraFlagKey: 1 },
    { name: "count", type: "integer", choices: ["1", "2"], default: 1 },
    { name: "loud", type: "boolean", default: false }
  );
  assert.deepEqual(validateCliTable(rich, [descriptor]), []);

  const cases = [
    [t => t.commands[0].description = "", /description must be a non-empty single line/],
    [t => t.commands[0].description = "line1\nline2", /description must be a non-empty single line/],
    [t => t.commands[0].notes = "not-array", /notes must be an array/],
    [t => t.commands[0].notes = ["ok", ""], /notes must be an array/],
    [t => t.commands[0].notes = ["line1\nline2"], /notes must be an array/],
    [t => t.commands[0].examples = "nope", /examples must be an array/],
    [t => t.commands[0].examples = [null], /examples\[0\] must be an object/],
    [t => t.commands[0].examples = [{ command: "" }], /examples\[0\]\.command/],
    [t => t.commands[0].examples = [{ command: "sfd echo say --text hi", description: "a\nb" }], /examples\[0\]\.description/],
    [t => t.commands[0].flags[0].description = "   ", /text: description/],
    [t => t.commands[0].flags[0].description = "a\nb", /text: description/],
    [t => t.commands[0].flags[0].choices = [], /choices must be a non-empty/],
    [t => t.commands[0].flags[0].choices = ["a", "a"], /choices contains duplicates/],
    [t => t.commands[0].flags[0].choices = ["a", ""], /choices must be a non-empty/],
    [t => t.commands[0].flags.push({ name: "loud", type: "boolean", choices: ["true"] }), /boolean flags/],
    [t => t.commands[0].flags[0].default = 42, /default must match flag type string/],
    [t => t.commands[0].flags.push({ name: "n", type: "integer", default: 1.5 }), /default must match flag type integer/],
    [t => t.commands[0].flags.push({ name: "loud", type: "boolean", default: "false" }), /default must match flag type boolean/],
    [t => { t.commands[0].flags[0].choices = ["a", "b"]; t.commands[0].flags[0].default = "z"; }, /default must be one of choices/],
    [t => t.commands[0].flags.push({ name: "count", type: "integer", choices: ["01"] }), /canonical safe integer/],
    [t => t.commands[0].flags.push({ name: "count", type: "integer", choices: ["+1"] }), /canonical safe integer/],
    [t => t.commands[0].flags.push({ name: "count", type: "integer", choices: ["1.0"] }), /canonical safe integer/],
    [t => t.commands[0].flags.push({ name: "count", type: "integer", choices: ["1e2"] }), /canonical safe integer/],
    [t => t.commands[0].flags.push({ name: "count", type: "integer", choices: ["-0"] }), /canonical safe integer/],
    [t => t.commands[0].flags.push({ name: "count", type: "integer", choices: [" 1"] }), /canonical safe integer/],
    [t => t.commands[0].flags.push({ name: "count", type: "integer", choices: ["abc"] }), /canonical safe integer/],
    [t => t.commands[0].flags.push({ name: "count", type: "integer", choices: ["9007199254740992"] }), /canonical safe integer/]
  ];
  for (const [mutate, expected] of cases) {
    const copy = structuredClone(table); mutate(copy);
    assert.match(validateCliTable(copy, [descriptor]).join(";"), expected, expected.source);
  }
  const intChoices = structuredClone(table);
  intChoices.commands[0].flags.push({ name: "count", type: "integer", choices: ["0", "1", "-2"], default: -2 });
  assert.deepEqual(validateCliTable(intChoices, [descriptor]), []);
});

test("pluginManual renders sections cleanly without duplicate -o or empty headings", () => {
  const full = {
    name: "warden persona diff",
    summary: "Compare two personas",
    description: "Shows permission differences between source and target.",
    effects: ["read"],
    notes: ["Provide --source and --target together."],
    examples: [
      { command: "sfd warden persona diff --type role", description: "Diff roles" },
      { command: "sfd warden persona diff --type perm --verbose" }
    ],
    agentTip: ": diff before applying changes",
    docs: "https://example.com/warden",
    flags: [
      { name: "target-org", char: "o", type: "string" },
      { name: "api-version", type: "string" },
      { name: "type", char: "t", type: "string", required: true, choices: ["role", "perm"], default: "role", description: "Persona type" },
      { name: "verbose", type: "boolean", default: false, description: "Extra output" },
      { name: "max", type: "integer", default: 10 }
    ]
  };
  const manual = pluginManual(full);
  assert.equal((manual.match(/-o, --target-org/g) ?? []).length, 1);
  assert.equal((manual.match(/--api-version/g) ?? []).length, 1);
  assert.match(manual, /Usage: sfd warden persona diff \[flags\]/);
  assert.match(manual, /Shows permission differences between source and target\./);
  assert.match(manual, /Effects: read/);
  assert.match(manual, /-t, --type <role\|perm>\s+Persona type \(required\) \(default: role\)/);
  assert.doesNotMatch(manual, /default: false/);
  assert.match(manual, /--max <integer>\s+\(default: 10\)/);
  assert.match(manual, /Notes:\n  - Provide --source and --target together\./);
  assert.match(manual, /--confirm <hash>/);
  assert.doesNotMatch(manual, /--plan/);
  assert.match(manual, /Examples:\n  sfd warden persona diff --type role\n    Diff roles\n  sfd warden persona diff --type perm --verbose/);
  assert.match(manual, /Tips for agents:\n  diff before applying changes/);
  assert.match(manual, /Docs: https:\/\/example\.com\/warden/);
  assert.match(manual, /See also: sfd help warden persona, sfd help -a\./);

  // Cold cache and write command both show --plan and --confirm; minimal table omits empty headings.
  const cold = pluginManual({ name: "echo say", summary: "Echo text", flags: [] });
  assert.match(cold, /Effects: not loaded; run 'sfd plugin list' to cache effects/);
  assert.match(cold, /--plan/);
  assert.match(cold, /--confirm <hash>/);
  for (const heading of ["Options:", "Notes:", "Examples:", "Tips for agents:", "Docs:"]) {
    assert.ok(!cold.includes(heading), `unexpected heading: ${heading}`);
  }
  const write = pluginManual({ name: "echo write", summary: "Write", effects: ["org-write"], flags: [] });
  assert.match(write, /Effects: org-write/);
  assert.match(write, /--plan/);
  assert.match(write, /--confirm <hash>/);

  // Declared shared flags merge into Common options once, preserving aliases/metadata;
  // --plan stays hidden on known read-only commands even when explicitly declared.
  const sharedReadCmd = {
    name: "echo read",
    summary: "Read with shared flags",
    effects: ["read"],
    flags: [
      { name: "target-org", type: "string", default: "dev" },
      { name: "api-version", char: "v", type: "string", description: "API ver" },
      { name: "json", char: "j", type: "boolean", required: true, description: "Emit JSON" },
      { name: "plan", char: "p", type: "boolean", description: "Preview" },
      { name: "async", char: "a", type: "boolean", description: "Queue in background" },
      { name: "quiet", char: "q", type: "boolean", description: "Be quiet" }
    ]
  };
  const sharedRead = pluginManual(sharedReadCmd);
  assert.equal((sharedRead.match(/--json/g) ?? []).length, 1);
  assert.equal((sharedRead.match(/--api-version/g) ?? []).length, 1);
  assert.equal((sharedRead.match(/--async/g) ?? []).length, 1);
  assert.equal((sharedRead.match(/--quiet/g) ?? []).length, 1);
  assert.doesNotMatch(sharedRead, /Options:/);
  assert.doesNotMatch(sharedRead, /--plan/);
  assert.match(sharedRead, /-o, --target-org <alias>\s+Org alias or username \(default: dev\)/);
  assert.match(sharedRead, /-v, --api-version <version>\s+API ver/);
  assert.match(sharedRead, /-j, --json\s+Emit JSON \(required\)/);
  assert.match(sharedRead, /-a, --async\s+Queue in background/);
  assert.match(sharedRead, /-q, --quiet\s+Be quiet/);
  const parsedShared = parseCommand(["echo", "read", "-v", "65.0", "-j", "-p", "-a", "-q"], sharedReadCmd);
  assert.equal(parsedShared.values["api-version"], "65.0");
  assert.equal(parsedShared.values.json, true);
  assert.equal(parsedShared.values.plan, true);
  assert.equal(parsedShared.values.quiet, true);
  assert.equal(parsedShared.hostAsync, true);

  // Unvalidated reserved host char on a shared flag is neither accepted nor displayed.
  const reservedAliasCmd = {
    name: "echo bad-alias",
    summary: "Bad alias",
    flags: [
      { name: "json", char: "h", type: "boolean", description: "JSON output" }
    ]
  };
  const reservedAliasManual = pluginManual(reservedAliasCmd);
  assert.match(reservedAliasManual, /  --json\s+JSON output/);
  assert.doesNotMatch(reservedAliasManual, /-h, --json/);
  assert.equal(parseCommand(["echo", "bad-alias", "-h"], reservedAliasCmd).values.help, true);
  assert.equal(parseCommand(["echo", "bad-alias", "-h"], reservedAliasCmd).values.json, undefined);

  // Duplicate unvalidated declaration derives displayed alias from effective parser options.
  const duplicateAliasCmd = {
    name: "echo dup-alias",
    summary: "Dup alias",
    flags: [
      { name: "json", char: "j", type: "boolean", description: "JSON output" },
      { name: "json", type: "boolean", description: "JSON output" }
    ]
  };
  assert.doesNotMatch(pluginManual(duplicateAliasCmd), /-j, --json/);
  assert.throws(() => parseCommand(["echo", "dup-alias", "-j"], duplicateAliasCmd), /Unknown option '-j'/);

  const sharedWrite = pluginManual({
    name: "echo apply",
    summary: "Write with declared plan",
    effects: ["org-write"],
    flags: [
      { name: "plan", char: "p", type: "boolean", description: "Preview changes" },
      { name: "async", char: "a", type: "string", option: "mode", description: "Plugin async mode" }
    ]
  });
  assert.equal((sharedWrite.match(/--plan/g) ?? []).length, 1);
  assert.match(sharedWrite, /Common options:[\s\S]*-p, --plan\s+Preview changes/);
  assert.equal((sharedWrite.match(/--async/g) ?? []).length, 1);
  assert.match(sharedWrite, /Options:\n  -a, --async <string>\s+Plugin async mode/);
  assert.doesNotMatch(sharedWrite, /Common options:[\s\S]*--async/);

  // Unvalidated non-canonical integer choices render and parse consistently.
  const intFlag = { name: "count", type: "integer", choices: ["01"], option: "count" };
  const intCmd = { name: "echo count", summary: "Count", flags: [intFlag] };
  assert.match(pluginManual(intCmd), /--count <1>/);
  assert.equal(parseCommand(["echo", "count", "--count", "01"], intCmd).options.count, 1);
  assert.equal(parseCommand(["echo", "count", "--count", "1"], intCmd).options.count, 1);
  assert.throws(() => parseCommand(["echo", "count", "--count", "2"], intCmd), /Valid values: 1\./);
});

test("parseCommand gives friendly errors, --dry-run hints, choice checks and --help bypass", async () => {
  const base = {
    name: "warden access",
    flags: [
      { name: "type", type: "string", required: true, choices: ["user", "role"], option: "type" },
      { name: "tag", type: "string", multiple: true, choices: ["a", "b"], option: "tag" }
    ]
  };
  assert.throws(() => parseCommand(["warden", "access", "--bogus"], base), /Unknown option '--bogus' for 'sfd warden access'\. Run 'sfd warden access --help'\./);
  assert.throws(() => parseCommand(["warden", "access", "--type"], base), /Option '--type <value>' argument missing\. Run 'sfd warden access --help'\./);
  assert.throws(() => parseCommand(["warden", "access"], base), /Missing required --type\. Run 'sfd warden access --help'\./);
  assert.throws(() => parseCommand(["warden", "access", "--type", "bad"], base), /Invalid value 'bad' for --type\. Valid values: user, role\. Run 'sfd warden access --help'\./);
  assert.throws(() => parseCommand(["warden", "access", "--type", "user", "--tag", "a", "--tag", "z"], base), /Invalid value 'z' for --tag\. Valid values: a, b\./);
  assert.deepEqual(parseCommand(["warden", "access", "--type", "user", "--tag", "a", "--tag", "b"], base).options, { type: "user", tag: ["a", "b"] });

  // --dry-run hint works on cold cache (unknown effects), write commands, and read-only commands.
  assert.throws(() => parseCommand(["warden", "access", "--dry-run"], base), /Use --plan to preview changes\./);
  assert.throws(() => parseCommand(["warden", "access", "--dry-run"], { ...base, effects: ["org-write"] }), /Use --plan to preview changes\./);
  assert.throws(() => parseCommand(["warden", "access", "--dry-run"], { ...base, effects: ["read"] }), /only reads and needs no preview/);
  // Command declaring its own --dry-run flag keeps it.
  const withOwn = { ...base, flags: [...base.flags, { name: "dry-run", type: "boolean", option: "dryRun" }] };
  assert.equal(parseCommand(["warden", "access", "--type", "user", "--dry-run"], withOwn).options.dryRun, true);

  // --help skips required and choice validation, but still rejects positional arguments.
  assert.equal(parseCommand(["warden", "access", "--type", "bad", "--help"], base).values.help, true);
  assert.throws(() => parseCommand(["warden", "access", "--help", "extra"], base), /positional arguments/);
  assert.equal(parseCommand(["warden", "access", "--type", "user", "--help"], base, process.cwd(), { validateHelp: true }).values.help, true);
  assert.throws(() => parseCommand(["warden", "access", "--help"], base, process.cwd(), { validateHelp: true }), /Missing required --type/);
  assert.throws(() => parseCommand(["warden", "access", "--type", "bad", "--help"], base, process.cwd(), { validateHelp: true }), /Invalid value 'bad' for --type/);

  // runParity inherits parseCommand choice validation before calling sf or sfd.
  const parityTable = {
    plugins: [{
      name: "warden",
      commands: [{
        operation: "warden.access",
        name: ["warden", "access"],
        sf: ["warden", "access"],
        summary: "Audit access",
        effects: ["read"],
        flags: base.flags
      }]
    }]
  };
  let called = false;
  await assert.rejects(
    runParity("warden:access", {
      table: parityTable,
      flags: ["--type", "invalid"],
      runSfd: async () => { called = true; return { status: 0, data: {} }; },
      runSf: async () => { called = true; return { status: 0, stdout: "{}", stderr: "" }; }
    }),
    /Invalid value 'invalid' for --type/
  );
  assert.equal(called, false);
});

test("pluginGroupHelp groups subgroups and respects exact command precedence", () => {
  const grpTable = {
    plugins: [{
      name: "warden",
      commands: [
        { operation: "w.foo", name: ["foo"], summary: "Top foo", flags: [] },
        { operation: "w.foobar", name: ["foo", "bar"], summary: "Foo bar", flags: [] },
        { operation: "w.access", name: ["warden", "access"], summary: "Audit", flags: [] },
        { operation: "w.pdiff", name: ["warden", "persona", "diff"], summary: "Diff", flags: [] },
        { operation: "w.plist", name: ["warden", "persona", "list"], summary: "List", flags: [] }
      ]
    }]
  };
  assert.equal(matchCommand(["foo", "--help"], grpTable).name, "foo");
  assert.equal(matchCommand(["foo", "bar", "--help"], grpTable).name, "foo bar");
  const fooHelp = pluginGroupHelp(["foo"], grpTable);
  assert.match(fooHelp, /Commands:\n  foo\s+Top foo\n  foo bar\s+Foo bar/);
  const wardenHelp = pluginGroupHelp(["warden"], grpTable);
  assert.match(wardenHelp, /Commands:\n  warden access\s+Audit/);
  assert.match(wardenHelp, /persona:\n  warden persona diff\s+Diff\n  warden persona list\s+List/);
  const personaHelp = pluginGroupHelp(["warden", "persona"], grpTable);
  assert.match(personaHelp, /Usage: sfd warden persona <command> \[flags\]/);
  assert.match(personaHelp, /Commands:\n  warden persona diff\s+Diff\n  warden persona list\s+List/);
});

test("splitExampleArgs handles quotes, escapes and unquoted punctuation", () => {
  assert.deepEqual(
    splitExampleArgs(`sfd warden access --user 'Username:alice@example.com' --note "a b" --url https://example.com?x=1`),
    ["sfd", "warden", "access", "--user", "Username:alice@example.com", "--note", "a b", "--url", "https://example.com?x=1"]
  );
  assert.deepEqual(splitExampleArgs("sfd echo say --text hello\\ world"), ["sfd", "echo", "say", "--text", "hello world"]);
  assert.throws(() => splitExampleArgs("sfd echo say --text 'unclosed"), /unclosed quote/);
});

test("checkCliExamples and validateCommandInvocation share host --async + --plan check", () => {
  const hostAsyncShort = {
    operation: "echo.run",
    name: ["echo", "run"],
    flags: [
      { name: "async", char: "a", type: "boolean" },
      { name: "plan", char: "p", type: "boolean" }
    ],
    examples: [
      { command: "sfd echo run --async --plan" },
      { command: "sfd echo run -a -p" },
      { command: "sfd echo run --async --plan --help" }
    ]
  };
  const problems = checkCliExamples({ commands: [hostAsyncShort] });
  assert.equal(problems.length, 3, JSON.stringify(problems));
  for (const problem of problems) assert.match(problem, /--async cannot be combined with --plan\./);
  assert.throws(
    () => validateCommandInvocation(parseCommand(["echo", "run", "-a", "-p"], { ...hostAsyncShort, name: "echo run" })),
    /--async cannot be combined with --plan\./
  );

  const pluginOwnedCases = [
    { flags: [{ name: "async", type: "boolean", option: "asyncMode" }], example: "sfd echo run --async --plan" },
    { flags: [{ name: "async", type: "string", option: "asyncMode" }], example: "sfd echo run --async fast --plan" },
    { flags: [{ name: "async", type: "boolean", multiple: true }], example: "sfd echo run --async --plan" }
  ];
  for (const { flags, example } of pluginOwnedCases) {
    const command = { operation: "echo.run", name: ["echo", "run"], flags, examples: [{ command: example }] };
    assert.deepEqual(checkCliExamples({ commands: [command] }), [], example);
    assert.doesNotThrow(() => validateCommandInvocation(parseCommand(example.split(" ").slice(1), { ...command, name: "echo run" })), example);
  }
});

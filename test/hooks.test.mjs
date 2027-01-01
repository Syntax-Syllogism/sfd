import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, cpSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { handle, editSettings, hookShell, CONFIRM_DENY_RULES } from "../src/hooks.mjs";
import { refreshTableMetadata } from "../src/plugin/table-cache.mjs";

const cli = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
const configs = {
  claude: { tool: "Bash", directory: ".claude", file: "settings.json", event: "PreToolUse" },
  codex: { tool: "Bash", directory: ".codex", file: "hooks.json", event: "PreToolUse" },
  gemini: { tool: "run_shell_command", directory: ".gemini", file: "settings.json", event: "BeforeTool" }
};
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "sfd-hooks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(args, input, dir, env = {}) {
  return spawnSync(process.execPath, [cli, "hook", ...args], {
    input, encoding: "utf8", cwd: dir, timeout: 30_000,
    env: { ...process.env, HOME: dir, USERPROFILE: dir, SFD_RUNTIME_DIR: join(dir, "runtime"), SFD_HOOK_DISABLE: "", SFD_HOOK_SHELL: "posix", ...env }
  });
}
test("Codex only approves lines made up of rewritten sf calls", t => {
  const dir = temporary(t);
  const env = { SFD_RUNTIME_DIR: dir, SFD_POLICY: join(dir, "policy.json"), SFD_HOOK_SHELL: "posix" };
  const query = 'sf data query -q "SELECT Id FROM Account"';
  const check = (agent, command) => handle(agent, JSON.stringify({ tool_name: "Bash", tool_input: { command } }), env, "linux");
  const mixed = `${query} && rm -rf x`;
  assert.equal(check("codex", mixed), "");
  assert.equal(check("codex", `${query} && sf org login web`), "");
  assert.equal(check("codex", `${query} --json > output.json`), "");
  assert.equal(check("codex", `${query} && sf apex run <<EOF\nSystem.debug('hello');\nEOF\n`), "");
  const complete = JSON.parse(check("codex", `${query} && sf org display`)).hookSpecificOutput;
  assert.equal(complete.permissionDecision, "allow");
  assert.equal(complete.updatedInput.command, "sfd query 'SELECT Id FROM Account' && sfd org");
  const partial = JSON.parse(check("claude", mixed)).hookSpecificOutput;
  assert.equal(partial.permissionDecision, undefined);
  assert.equal(partial.updatedInput.command, "sfd query 'SELECT Id FROM Account' && rm -rf x");
});

test("REST hooks preserve implicit-body calls and ask for explicit production writes", t => {
  const dir = temporary(t);
  const env = { SFD_RUNTIME_DIR: dir, SFD_POLICY: join(dir, "policy.json") };
  writeFileSync(join(dir, "org-types.json"), JSON.stringify({ prod: "production" }));
  for (const agent of ["claude", "codex"]) {
    for (const shell of ["posix", "powershell"]) {
      const check = command => handle(agent, JSON.stringify({ tool_name: "Bash", tool_input: { command } }), { ...env, SFD_HOOK_SHELL: shell }, "linux");
      for (const bodyFlag of ["--body", "-b"]) {
        for (const method of ["", "-X GET"]) {
          assert.equal(check(`sf api request rest /path ${bodyFlag} 'hello' ${method} -o prod`), "");
        }
      }
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const output = JSON.parse(check(`sf api request rest /path -X ${method} --body 'hello' -o prod`)).hookSpecificOutput;
        assert.equal(output.permissionDecision, "ask");
        assert.match(output.permissionDecisionReason, /(?:org-write|destructive) on production/);
      }
      for (const method of ["", "-X GET", "-X HEAD"]) {
        const output = JSON.parse(check(`sf api request rest /path ${method} -o prod`)).hookSpecificOutput;
        assert.equal(output.permissionDecision, agent === "codex" ? "allow" : undefined);
      }
    }
  }
});

for (const [agent, config] of Object.entries(configs)) {
  const input = { tool_name: config.tool, hook_event_name: config.event, tool_input: { command: 'sf data query -q "SELECT Id" --json', timeout: 5000, description: "query", run_in_background: true } };
  const updatedInput = { ...input.tool_input, command: "sfd query 'SELECT Id'" };
  const expected = agent === "gemini" ? { hookSpecificOutput: { tool_input: updatedInput } } : {
    hookSpecificOutput: { hookEventName: "PreToolUse", ...(agent === "codex" ? { permissionDecision: "allow" } : {}), permissionDecisionReason: "sfd: warm daemon", updatedInput }
  };
  test(`${agent}: golden response and no opinion inputs`, () => {
    assert.deepEqual(JSON.parse(handle(agent, JSON.stringify(input), {}, "linux")), expected);
    for (const malformed of ["{", "null", "[]", "1", '"text"']) assert.equal(handle(agent, malformed, {}), "");
    for (const change of [{ tool_name: "read_file" }, { tool_input: { command: "sfd org" } }, { tool_input: null }, { tool_input: { command: 42 } }, { hook_event_name: "AfterTool" }]) {
      assert.equal(handle(agent, JSON.stringify({ ...input, ...change }), {}), "");
    }
    assert.equal(handle(agent, JSON.stringify(input), { SFD_HOOK_DISABLE: "1" }), "");
    assert.equal(handle(agent, JSON.stringify({ ...input, tool_input: { command: 'sf org display --verbose' } }), {}), "");
  });
  test(`${agent}: CLI handles stdin without a daemon`, t => {
    const dir = temporary(t);
    const result = run([agent], JSON.stringify(input), dir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), expected);
    for (const payload of ["bad json", JSON.stringify({ tool_name: config.tool, tool_input: { command: "echo hi" } })]) {
      const passthrough = run([agent], payload, dir);
      assert.equal(passthrough.status, 0);
      assert.equal(passthrough.stdout, "");
      assert.equal(passthrough.stderr, "");
    }
    const disabled = run([agent], JSON.stringify(input), dir, { SFD_HOOK_DISABLE: "1" });
    assert.equal(disabled.status, 0);
    assert.equal(disabled.stdout, "");
    for (const file of ["sfd.sock", "sfd.pid"]) assert.equal(existsSync(join(dir, "runtime", file)), false);
  });
  test(`${agent}: CLI rewrites CSV queries without a daemon`, t => {
    const dir = temporary(t);
    const csvInput = { ...input, tool_input: { ...input.tool_input, command: 'sf data query -q "SELECT Id" -r csv' } };
    const csvExpected = structuredClone(expected);
    const output = csvExpected.hookSpecificOutput;
    (output.updatedInput ?? output.tool_input).command = "sfd query 'SELECT Id' --csv";
    const result = run([agent], JSON.stringify(csvInput), dir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), csvExpected);
    for (const file of ["sfd.sock", "sfd.pid"]) assert.equal(existsSync(join(dir, "runtime", file)), false);
  });
  for (const project of [false, true]) test(`${agent}: ${project ? "project" : "user"} install and uninstall preserve settings`, t => {
    const dir = temporary(t), cwd = join(dir, "project"), home = join(dir, "home");
    mkdirSync(cwd); mkdirSync(home);
    const options = { project, cwd, home };
    const file = join(project ? cwd : home, config.directory, config.file);
    assert.equal(editSettings("uninstall", agent, options).changed, false);
    assert.equal(existsSync(file), false);
    assert.equal(editSettings("install", agent, options).changed, true);
    const fresh = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(fresh.hooks[config.event], [{ matcher: config.tool, hooks: [{ type: "command", command: `sfd hook ${agent}` }] }]);
    assert.equal(editSettings("install", agent, options).changed, false);
    assert.equal(editSettings("uninstall", agent, options).changed, true);
    assert.equal(editSettings("uninstall", agent, options).changed, false);

    // Existing RTK configuration and mixed groups must survive both operations.
    const unrelated = { type: "command", command: "rtk hook claude" };
    const settings = { theme: "dark", hooks: { OtherEvent: [{ custom: true }], [config.event]: [{ matcher: config.tool, hooks: [unrelated] }] } };
    writeFileSync(file, JSON.stringify(settings));
    // The first uninstall already saved the original installed configuration.
    const backup = readFileSync(`${file}.bak`, "utf8");
    editSettings("install", agent, options);
    const installed = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(installed.hooks[config.event][0], settings.hooks[config.event][0]);
    assert.equal(installed.hooks[config.event].length, 2);
    assert.equal(editSettings("install", agent, options).changed, false);
    editSettings("uninstall", agent, options);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), settings);
    assert.equal(readFileSync(`${file}.bak`, "utf8"), backup);
    const mixed = structuredClone(settings);
    mixed.hooks[config.event][0].hooks.push({ type: "command", command: `sfd hook ${agent}` });
    writeFileSync(file, JSON.stringify(mixed));
    editSettings("uninstall", agent, options);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), settings);
  });
  test(`${agent}: backs up original bytes; malformed settings are never overwritten`, t => {
    const dir = temporary(t), file = join(dir, config.directory, config.file);
    mkdirSync(join(dir, config.directory));
    const original = '{ "custom": 1 }\n';
    writeFileSync(file, original);
    editSettings("install", agent, { home: dir });
    assert.equal(readFileSync(`${file}.bak`, "utf8"), original);
    for (const invalid of ["bad json", "null", '[]', '{"hooks":[]}', `{"hooks":{"${config.event}":{}}}`, `{"hooks":{"${config.event}":[{}]}}`]) {
      writeFileSync(file, invalid);
      assert.throws(() => editSettings("install", agent, { home: dir }));
      assert.equal(readFileSync(file, "utf8"), invalid);
    }
  });
  test(`${agent}: install/uninstall CLI supports temp HOME and project scope`, t => {
    const dir = temporary(t);
    for (const scope of [[], ["--project"]]) {
      const result = run(["install", "--agent", agent, ...scope], "", dir);
      assert.equal(result.status, 0, result.stderr);
      if (agent === "codex") assert.match(result.stdout, /trust.*\/hooks/);
      assert.equal(run(["uninstall", "--agent", agent, ...scope], "", dir).status, 0);
    }
    for (const file of ["sfd.sock", "sfd.pid"]) assert.equal(existsSync(join(dir, "runtime", file)), false);
  });
}
test("claude install adds confirm deny rules once and uninstall removes only them", t => {
  const dir = temporary(t), home = join(dir, "home");
  const file = join(home, ".claude", "settings.json");
  const hook = { matcher: "Bash", hooks: [{ type: "command", command: "sfd hook claude" }] };
  const fresh = editSettings("install", "claude", { home });
  assert.equal(fresh.changed, true);
  assert.deepEqual(fresh.denyAdded, CONFIRM_DENY_RULES);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { hooks: { PreToolUse: [hook] }, permissions: { deny: [...CONFIRM_DENY_RULES] } });
  const again = editSettings("install", "claude", { home });
  assert.deepEqual([again.changed, again.denyAdded], [false, []]);
  const removed = editSettings("uninstall", "claude", { home });
  assert.equal(removed.changed, true);
  assert.deepEqual(removed.denyRemoved, CONFIRM_DENY_RULES);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { hooks: { PreToolUse: [] } });

  // User rules keep their order; sfd rules already present are not duplicated.
  const user = { theme: "dark", permissions: { allow: ["Bash(git status)"], deny: ["Bash(rm *)", CONFIRM_DENY_RULES[1], "Read(.env)"], defaultMode: "default" } };
  writeFileSync(file, JSON.stringify(user));
  const merged = editSettings("install", "claude", { home });
  assert.deepEqual(merged.denyAdded, [CONFIRM_DENY_RULES[0], CONFIRM_DENY_RULES[2]]);
  const installed = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(installed.permissions, { ...user.permissions, deny: [...user.permissions.deny, CONFIRM_DENY_RULES[0], CONFIRM_DENY_RULES[2]] });
  assert.equal(editSettings("install", "claude", { home }).changed, false);
  editSettings("uninstall", "claude", { home });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { ...user, permissions: { ...user.permissions, deny: ["Bash(rm *)", "Read(.env)"] }, hooks: { PreToolUse: [] } });

  // Upgrade: an older sfd installed the hook without rules.
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [hook] } }));
  const upgraded = editSettings("install", "claude", { home });
  assert.deepEqual([upgraded.changed, upgraded.denyAdded], [true, CONFIRM_DENY_RULES]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).hooks.PreToolUse, [hook]);
  // Uninstall reconciles rules even when the hook is already gone.
  writeFileSync(file, JSON.stringify({ permissions: { deny: [...CONFIRM_DENY_RULES] } }));
  assert.deepEqual(editSettings("uninstall", "claude", { home }).denyRemoved, CONFIRM_DENY_RULES);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {});
});
test("claude install with denyConfirm false adds only the hook", t => {
  const dir = temporary(t), file = join(dir, ".claude", "settings.json");
  const result = editSettings("install", "claude", { home: dir, denyConfirm: false });
  assert.deepEqual([result.changed, result.denyAdded], [true, []]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).permissions, undefined);
  assert.equal(editSettings("install", "claude", { home: dir, denyConfirm: false }).changed, false);
});
test("codex and gemini settings never gain or lose permissions", t => {
  for (const agent of ["codex", "gemini"]) {
    const dir = temporary(t), file = join(dir, configs[agent].directory, configs[agent].file);
    const result = editSettings("install", agent, { home: dir });
    assert.deepEqual([result.denyAdded, result.denyRemoved], [[], []]);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).permissions, undefined);
    // Foreign permission-shaped settings are neither validated nor edited.
    for (const permissions of [{ deny: [...CONFIRM_DENY_RULES] }, "string", { deny: "x" }]) {
      writeFileSync(file, JSON.stringify({ permissions }));
      editSettings("install", agent, { home: dir });
      editSettings("uninstall", agent, { home: dir });
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).permissions, permissions);
    }
  }
});
test("claude rejects invalid permissions without changing the file", t => {
  const dir = temporary(t), file = join(dir, ".claude", "settings.json");
  mkdirSync(join(dir, ".claude"));
  for (const invalid of ['{"permissions":[]}', '{"permissions":"x"}', '{"permissions":null}', '{"permissions":{"deny":"x"}}', '{"permissions":{"deny":{}}}']) {
    writeFileSync(file, invalid);
    for (const action of ["install", "uninstall"]) {
      assert.throws(() => editSettings(action, "claude", { home: dir }), /permissions/);
      assert.equal(readFileSync(file, "utf8"), invalid);
    }
  }
});
test("install CLI prints added and removed deny rules and accepts --no-deny-confirm", t => {
  const dir = temporary(t);
  const installed = run(["install", "--agent", "claude", "--project"], "", dir);
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(installed.stdout.includes(`Added permissions.deny: ${CONFIRM_DENY_RULES.join(", ")}\n`), installed.stdout);
  const again = run(["install", "--agent", "claude", "--project"], "", dir);
  assert.match(again.stdout, /^Unchanged /);
  assert.doesNotMatch(again.stdout, /permissions\.deny/);
  const removed = run(["uninstall", "--agent", "claude", "--project"], "", dir);
  assert.ok(removed.stdout.includes(`Removed permissions.deny: ${CONFIRM_DENY_RULES.join(", ")}\n`), removed.stdout);
  const skipped = run(["install", "--agent", "claude", "--no-deny-confirm"], "", dir);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.doesNotMatch(skipped.stdout, /permissions\.deny/);
  assert.equal(JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8")).permissions, undefined);
  for (const agent of ["codex", "gemini"]) {
    const result = run(["install", "--agent", agent, "--no-deny-confirm"], "", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /permissions\.deny/);
  }
  assert.match(run(["--help"], "", dir).stdout, /--no-deny-confirm/);
});
test("plugin commands without descriptor effects ask on production; refreshed read effects keep the read decision", t => {
  const dir = temporary(t), plugin = join(dir, "echo");
  cpSync(resolve("test/fixtures/plugins/echo"), plugin, { recursive: true });
  // Static cli.json effects must not lower the hook decision before descriptors are known.
  const cli = JSON.parse(readFileSync(join(plugin, "cli.json"), "utf8"));
  cli.commands[0].effects = ["read"];
  writeFileSync(join(plugin, "cli.json"), JSON.stringify(cli));
  const env = { SFD_RUNTIME_DIR: join(dir, "runtime"), SFD_POLICY: join(dir, "policy.json"), SFD_PLUGIN_PATHS: plugin, SFD_PLUGIN_PATHS_ONLY: "1", SFD_HOOK_SHELL: "posix" };
  mkdirSync(env.SFD_RUNTIME_DIR);
  writeFileSync(join(env.SFD_RUNTIME_DIR, "org-types.json"), JSON.stringify({ prod: "production" }));
  const check = agent => JSON.parse(handle(agent, JSON.stringify({ tool_name: "Bash", tool_input: { command: "sf echo say --text hi -o prod" } }), env, "linux")).hookSpecificOutput;
  for (const agent of ["claude", "codex"]) {
    const output = check(agent);
    assert.equal(output.permissionDecision, "ask");
    assert.match(output.permissionDecisionReason, /org-write on production org \(prod\)/);
    assert.equal(output.updatedInput.command, "sfd echo say --text 'hi' -o 'prod'");
  }
  refreshTableMetadata([{ root: plugin, operations: [{ id: "echo.say", cliId: "echo:say", summary: "Echo text", effects: ["read"], optionKeys: ["text"] }], problems: [] }], env);
  assert.equal(check("claude").permissionDecision, undefined);
  assert.equal(check("codex").permissionDecision, "allow");
});
test("unknown agents have no opinion", () => assert.equal(handle("unknown", "{}"), ""));
test("shell selection covers agents, platforms and explicit overrides", () => {
  for (const agent of Object.keys(configs)) for (const platform of ["linux", "darwin", "win32"]) {
    const expected = platform !== "win32" || agent === "claude" ? "posix" : agent === "gemini" ? "powershell" : null;
    assert.equal(hookShell(agent, {}, platform), expected, `${agent}/${platform}`);
    for (const shell of ["posix", "powershell", "invalid", ""]) {
      assert.equal(hookShell(agent, { SFD_HOOK_SHELL: shell }, platform), ["posix", "powershell"].includes(shell) ? shell : null);
    }
  }
  assert.equal(hookShell("check", {}, "win32"), "posix");
});
test("Windows adapters quote for the selected shell and preserve tool input", () => {
  const command = `sf data query -q "SELECT Id WHERE Name = 'x'" --json`;
  for (const agent of Object.keys(configs)) {
    const input = JSON.stringify({ tool_name: configs[agent].tool, tool_input: { command, timeout: 5000 } });
    const response = handle(agent, input, {}, "win32");
    if (agent === "codex") assert.equal(response, "");
    else {
      const output = JSON.parse(response).hookSpecificOutput;
      assert.deepEqual(output.tool_input ?? output.updatedInput, { timeout: 5000, command: agent === "gemini" ? "sfd query 'SELECT Id WHERE Name = ''x'''" : "sfd query 'SELECT Id WHERE Name = '\\''x'\\'''" });
    }
    assert.equal(handle(agent, input, { SFD_HOOK_SHELL: "invalid" }, "win32"), "");
    const output = JSON.parse(handle(agent, input, { SFD_HOOK_SHELL: "powershell" }, "win32")).hookSpecificOutput;
    assert.equal((output.tool_input ?? output.updatedInput).command, "sfd query 'SELECT Id WHERE Name = ''x'''");
  }
  const input = JSON.stringify({ tool_name: "PowerShell", tool_input: { command } });
  assert.equal(handle("claude", input, {}, "win32"), "");
});
test("check accepts a shell option, defaults to the environment and rejects invalid options", t => {
  const dir = temporary(t);
  const command = `sf data query -q "SELECT Id WHERE Name = 'x'" --json`;
  for (const args of [["check", "--shell", "powershell", command], ["check", "--shell=powershell", command], ["check", command]]) {
    const result = run(args, "", dir, { SFD_HOOK_SHELL: "powershell" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "→ sfd query 'SELECT Id WHERE Name = ''x'''\n");
  }
  const overridden = run(["check", "--shell", "posix", command], "", dir, { SFD_HOOK_SHELL: "invalid" });
  assert.equal(overridden.status, 0, overridden.stderr);
  assert.equal(overridden.stdout, "→ sfd query 'SELECT Id WHERE Name = '\\''x'\\'''\n");
  for (const args of [["check", "--shell", "cmd", command], ["check", "--shell"], ["check", "--shell="]]) {
    const result = run(args, "", dir);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
  }
  const invalidEnv = run(["check", command], "", dir, { SFD_HOOK_SHELL: "invalid" });
  assert.equal(invalidEnv.status, 1);
  assert.match(invalidEnv.stdout, /invalid SFD_HOOK_SHELL/);
  const pipeline = run(["check", "--shell", "powershell", "sf org display --json | jq ."], "", dir);
  assert.equal(pipeline.status, 1);
  for (const file of ["sfd.sock", "sfd.pid"]) assert.equal(existsSync(join(dir, "runtime", file)), false);
});
test("hook help succeeds without starting a daemon", t => {
  const dir = temporary(t);
  for (const flag of ["--help", "-h"]) {
    const result = run([flag], "", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage: sfd hook /);
    assert.equal(result.stderr, "");
  }
  for (const file of ["sfd.sock", "sfd.pid"]) assert.equal(existsSync(join(dir, "runtime", file)), false);
});
test("missing and invalid hook usage exits 2 without starting a daemon", t => {
  const dir = temporary(t);
  for (const args of [[], ["unknown"], ["--unknown"], ["install"], ["uninstall"], ["install", "--agent", "unknown"], ["uninstall", "--agent", "unknown"], ["install", "--agent"], ["install", "--unknown"]]) {
    const result = run(args, "", dir);
    assert.equal(result.status, 2, `${JSON.stringify(args)}: ${result.stderr}`);
    assert.equal(result.stdout, "");
    assert.notEqual(result.stderr, "");
  }
  for (const file of ["sfd.sock", "sfd.pid"]) assert.equal(existsSync(join(dir, "runtime", file)), false);
});
test("check reports rewrite or skip and never starts daemon", t => {
  const dir = temporary(t);
  const result = run(["check", 'sf data query -q "SELECT Id" -o dev --json'], "", dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "→ sfd query 'SELECT Id' -o 'dev'\n");
  const consumed = run(["check", 'sf data query -q "SELECT Id" --json | jq .'], "", dir);
  assert.equal(consumed.status, 0, consumed.stderr);
  assert.equal(consumed.stdout, "→ sfd query 'SELECT Id' --sf-json | jq .\n");
  const skipped = run(["check", 'sf data query -q "SELECT Id" | jq .'], "", dir);
  assert.equal(skipped.status, 1);
  assert.match(skipped.stdout, /skip:.*piped/);
  const disabled = run(["check", "sf org display"], "", dir, { SFD_HOOK_DISABLE: "1" });
  assert.equal(disabled.status, 1);
  assert.match(disabled.stdout, /SFD_HOOK_DISABLE/);
  for (const file of ["sfd.sock", "sfd.pid"]) assert.equal(existsSync(join(dir, "runtime", file)), false);
});

test("org assignment and agent rewrites that write ask on production and unknown orgs", t => {
  const dir = temporary(t);
  const env = { SFD_RUNTIME_DIR: dir, SFD_POLICY: join(dir, "policy.json") };
  writeFileSync(join(dir, "org-types.json"), JSON.stringify({ prod: "production" }));
  const writes = [
    "sf org assign permset -n A", "sf org assign permsetlicense -n A", "sf agent activate -n Bot --version 1", "sf agent deactivate -n Bot",
    "sf agent create --name A --api-name A1 --spec s.yaml", "sf agent publish authoring-bundle -n B", "sf agent test run -n T",
    "sf agent test create --api-name T --spec s.yaml --force-overwrite", "sf agent preview start -n Bot",
    "sf agent preview send -n Bot -u hi", "sf agent preview end -n Bot"
  ];
  const reads = ["sf agent validate authoring-bundle -n B", "sf agent test list", "sf agent test resume -r"];
  for (const agent of ["claude", "codex"]) {
    const check = command => JSON.parse(handle(agent, JSON.stringify({ tool_name: "Bash", tool_input: { command } }), { ...env, SFD_HOOK_SHELL: "posix" }, "linux")).hookSpecificOutput;
    for (const command of writes) for (const org of ["prod", "never-seen"]) {
      const output = check(`${command} -o ${org}`);
      assert.match(output.updatedInput.command, /^sfd (org assign|agent) /, command);
      assert.equal(output.permissionDecision, "ask", `${agent} ${command} -o ${org}`);
      assert.match(output.permissionDecisionReason, /org-write/);
    }
    for (const command of reads) assert.equal(check(`${command} -o prod`).permissionDecision, agent === "codex" ? "allow" : undefined, command);
    // Text-mode agent test results stays with sf so its exit status is unchanged, including in a conditional.
    for (const command of ["sf agent test results -i 4KB1 -o prod", "sf agent test results -i 4KB1 -o prod && echo ok"]) {
      assert.equal(handle(agent, JSON.stringify({ tool_name: "Bash", tool_input: { command } }), { ...env, SFD_HOOK_SHELL: "posix" }, "linux"), "", command);
    }
  }
});

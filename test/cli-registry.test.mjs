import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { contextVariables } from "../src/cli/context-variables.mjs";
import { cliCommands, commandsByName } from "../src/cli/index.mjs";
import { COMMANDS, COMMON_FLAGS, SHARED_OPTIONS, parserOptions } from "../src/commands.mjs";
import { ops } from "../src/ops/index.mjs";
import { allMappings } from "../src/rewrite.mjs";
import { SF_JSON_COMMANDS } from "../src/sf-json.mjs";

const helpOrder = [
  "help", "query", "apex", "rest", "describe", "impact", "record", "list-metadata-types",
  "list-metadata", "deploy", "retrieve", "tracking", "test", "logs", "logs get", "org",
  "org list", "org assign permset", "org assign permsetlicense", "agent activate", "agent deactivate", "agent create",
  "agent validate authoring-bundle", "agent publish authoring-bundle", "agent test list", "agent test run",
  "agent test results", "agent test resume", "agent test create", "agent preview start", "agent preview send",
  "agent preview end", "agent preview sessions", "hook", "agents-snippet", "agents install", "discover", "op", "plugin list",
  "job status", "job wait", "job cancel", "job list", "start", "stop", "status", "reload"
];

test("registry covers the built-in operations and preserves the public command order", () => {
  const names = cliCommands.map(command => command.name);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(names, [...helpOrder, "plugin init", "plugin check", "plugin parity"]);
  assert.deepEqual(COMMANDS.map(command => command.name), helpOrder);

  // The server handles stop directly. The daemon registers the two plugin operations.
  const daemonOps = new Set([...ops.map(op => op.name), "stop", "plugin", "pluginList"]);
  assert.deepEqual(new Set(cliCommands.map(command => command.op).filter(Boolean)), daemonOps);
  for (const command of cliCommands) {
    assert.equal([command.request, command.run, command.runEarly].filter(Boolean).length, 1, command.name);
    for (const [flag, option] of Object.entries(command.options ?? {})) {
      assert.deepEqual(parserOptions(command)[flag], option, `${command.name} --${flag}`);
      assert.ok(Object.hasOwn(SHARED_OPTIONS, flag), `${command.name} --${flag}`);
    }
  }
  assert.deepEqual(SF_JSON_COMMANDS, new Set(["query", "describe", "apex", "org", "org list",
    ...helpOrder.filter(name => name.startsWith("org assign ") || name.startsWith("agent "))]));
});

test("built-in rewrite mappings resolve to adapters, ops and declared flags in longest-prefix order", () => {
  const expected = {
    "list-metadata-types": "listMetadataTypes", "list-metadata": "listMetadata",
    logs: "logs", "logs get": "logGet", query: "query", test: "test", apex: "apex",
    retrieve: "retrieve", deploy: "deploy", describe: "describe", rest: "rest",
    "org list": "orgList", org: "org",
    "org assign permset": "orgAssignPermset", "org assign permsetlicense": "orgAssignPermsetLicense",
    "agent activate": "agentActivate", "agent deactivate": "agentDeactivate", "agent create": "agentCreate",
    "agent validate authoring-bundle": "agentValidateBundle", "agent publish authoring-bundle": "agentPublishBundle",
    "agent test list": "agentTestList", "agent test run": "agentTestRun", "agent test results": "agentTestResults",
    "agent test resume": "agentTestResume", "agent test create": "agentTestCreate",
    "agent preview start": "agentPreviewStart", "agent preview send": "agentPreviewSend",
    "agent preview end": "agentPreviewEnd", "agent preview sessions": "agentPreviewSessions"
  };
  const mappings = allMappings();
  assert.deepEqual(Object.fromEntries(mappings.map(({ sfd, op }) => [sfd, op])), expected);
  const lengths = mappings.map(m => m.sf.split(" ").length);
  assert.deepEqual(lengths, [...lengths].sort((a, b) => b - a));
  for (const mapping of mappings) {
    const adapter = commandsByName.get(mapping.sfd);
    assert.ok(adapter, `unknown adapter ${mapping.sfd}`);
    assert.equal(mapping.op, adapter.op, mapping.sfd);
    for (const [, target] of mapping.flags) {
      if (!target) continue;
      if (target.startsWith("--")) {
        const name = target.slice(2);
        assert.ok(COMMON_FLAGS.includes(name) || Object.hasOwn(adapter.options ?? {}, name),
          `${mapping.sfd} rewrite target ${target} missing from adapter options`);
      } else {
        const short = target.slice(1);
        const inCommon = COMMON_FLAGS.some(flag => SHARED_OPTIONS[flag]?.short === short);
        const inAdapter = Object.values(adapter.options ?? {}).some(option => option.short === short);
        assert.ok(inCommon || inAdapter, `${mapping.sfd} rewrite target ${target} missing from adapter options`);
      }
    }
  }
});

const cwd = tmpdir();
const org = () => "example@example.test";
const projectDir = () => cwd;
const request = (name, values = {}, rest = []) =>
  commandsByName.get(name).request({ values, rest, cwd, org, projectDir });

test("query requests preserve the default limit and omit it in sf-compatible JSON mode", () => {
  const rest = ["SELECT Id", "FROM Account"];
  assert.deepEqual(request("query", { all: true }, rest), {
    org: org(), q: "SELECT Id FROM Account", tooling: undefined, all: true, raw: undefined, limit: 2000
  });
  assert.deepEqual(request("query", { "sf-json": true }, rest), {
    org: org(), q: "SELECT Id FROM Account", tooling: undefined, all: undefined, raw: true, limit: undefined
  });
});

test("deploy requests preserve metadata and test selectors and explicit waits", () => {
  assert.deepEqual(request("deploy", {
    metadata: ["ApexClass:One, ApexClass:Two", " Profile:Sample "],
    "check-only": true, "test-level": "RunSpecifiedTests", tests: ["One.test, Two.test"], wait: "2.5"
  }), {
    org: org(), projectDir: cwd, sourcePaths: undefined, metadata: ["ApexClass:One", "ApexClass:Two", "Profile:Sample"],
    checkOnly: true, testLevel: "RunSpecifiedTests", tests: ["One.test", "Two.test"], waitMinutes: 2.5
  });
});

test("test requests preserve synchronous selectors and trace options", () => {
  assert.deepEqual(request("test", {
    "class-names": [" One "], synchronous: true, logs: true, "no-trace": true, "code-coverage": true
  }), {
    org: org(), classNames: ["One"], tests: undefined, suiteNames: undefined, testLevel: undefined,
    synchronous: true, logs: true, noTrace: true, codeCoverage: true, waitMinutes: undefined
  });
});

test("logs requests preserve option precedence and the latest selector", () => {
  assert.deepEqual(request("logs"), { org: org(), count: 10, user: undefined, noTrace: undefined });
  assert.deepEqual(request("logs", { count: "20", limit: "25", user: "example", "no-trace": true }), {
    org: org(), count: 20, user: "example", noTrace: true
  });
  assert.deepEqual(request("logs get", { full: true }, ["latest"]), { org: org(), id: "latest", noTrace: undefined });
});

test("unsupported sf-compatible JSON preserves the usage envelope", () => {
  const bin = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [bin, "list-metadata", "--sf-json"], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, "");
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.context, "list-metadata");
  const names = [...SF_JSON_COMMANDS];
  assert.equal(envelope.message, `--sf-json requires ${names.slice(0, -1).join(", ")} or ${names.at(-1)}, without --csv, --json or --limit.`);
});

const bin = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
const sfd = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", cwd });

test("multi-word commands resolve their help, and only writes advertise --confirm", () => {
  for (const [name, confirms] of [["org assign permset", true], ["agent publish authoring-bundle", true],
    ["agent preview start", true], ["agent test list", false], ["agent preview sessions", false]]) {
    const result = sfd(...name.split(" "), "--help");
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.startsWith(`Usage: sfd ${name}`), result.stdout);
    assert.equal(result.stdout.includes("--confirm <hash>"), confirms, name);
  }
});

test("missing flags, stray arguments and unknown subcommands exit 2", () => {
  for (const args of [
    ["org", "assign"], ["org", "assign", "typo"], ["org", "typo"], ["org", "assign", "permset"],
    ["org", "assign", "permset", "-n", "A", "B"], ["org", "assign", "permsetlicense"], ["agent"], ["agent", "nope"],
    ["agent", "activate"], ["agent", "activate", "-n", "A", "--version", "x"], ["agent", "create", "--name", "A"],
    ["agent", "test", "run"], ["agent", "test", "results"], ["agent", "test", "resume"], ["agent", "test", "list", "extra"]
  ]) assert.equal(sfd(...args).status, 2, args.join(" "));
});

test("--version names sfd's version except where a command defines it", () => {
  assert.match(sfd("agent", "deactivate", "--version").stdout, /^sfd \d/);
  assert.equal(sfd("agent", "activate", "--version", "3").stderr.trim(), "agent activate needs --api-name.");
});

test("a short flag means what the selected command says", () => {
  const parse = (name, args) => parseArgs({ args, options: parserOptions(commandsByName.get(name)) }).values;
  assert.deepEqual({ ...parse("org assign permset", ["-n", "A", "-n", "B", "-b", "u"]) }, { name: ["A", "B"], "on-behalf-of": ["u"] });
  assert.deepEqual({ ...parse("agent activate", ["-n", "Bot"]) }, { "api-name": "Bot" });
  assert.deepEqual({ ...parse("agent test run", ["-d", "out", "-w", "2"]) }, { "output-dir": "out", wait: "2" });
  assert.deepEqual({ ...parse("test", ["-n", "One"]) }, { "class-names": ["One"] });
});

test("preview requests require one agent and a mode for a bundle", () => {
  assert.throws(() => request("agent preview start", { "api-name": "A", "authoring-bundle": "B" }), /exactly one/);
  assert.throws(() => request("agent preview start", { "authoring-bundle": "B" }), /needs --use-live-actions or --simulate-actions/);
  assert.throws(() => request("agent preview end", { all: true }), /needs -p/);
  assert.throws(() => request("agent preview end", {}), /exactly one/);
});

test("context variables merge by name with the JSON entries winning", () => {
  assert.deepEqual(contextVariables(["a=1,b=x\\,y", "c="], '[{"name":"a","type":"Number","value":2}]'), [
    { name: "a", type: "Number", value: 2 }, { name: "b", type: "Text", value: "x,y" }, { name: "c", type: "Text", value: "" }
  ]);
  for (const [pairs, json] of [[["novalue"]], [["=1"]], [[], "{}"], [[], "nope"], [[], '[{"name":"a","type":"Bogus"}]'], [[], '[{"name":"a","type":"Boolean","value":"1"}]']]) {
    assert.throws(() => contextVariables(pairs, json), { name: "UsageError" });
  }
});

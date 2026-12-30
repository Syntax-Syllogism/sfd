import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { checkPlugin, formatCheckReport, scanForbiddenPatterns } from "../src/plugin/check.mjs";
import { validateCliTable } from "../packages/sfd-plugin/validate.mjs";

const BIN = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
const HOST_CONTRACT = readFileSync(fileURLToPath(new URL("../packages/sfd-plugin/index.d.ts", import.meta.url)), "utf8");

function makeCleanPlugin(t) {
  const root = mkdtempSync(join(tmpdir(), "sfd-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src/sfd"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "sfd-plugin-sample",
    version: "1.0.0",
    type: "module",
    sfd: { apiVersion: 0, operations: "./ops.mjs", cli: "./cli.json" }
  }, null, 2));
  writeFileSync(join(root, "ops.mjs"), `
// Never call process.cwd() or console.log here.
const schema = {
  shape: { text: {} },
  safeParse(value) {
    return value && typeof value === "object" && !Array.isArray(value)
      ? { success: true, data: value }
      : { success: false, error: { issues: [{ path: [], message: "bad options" }] } };
  }
};
const note = "do not call process.exit or process.exitCode";
export default {
  apiVersion: 0,
  operations: [
    {
      kind: "read",
      descriptor: {
        id: "sample.say",
        cliId: "sample:say",
        title: "Say",
        summary: "Echo text",
        effects: ["read"],
        requiresOrg: "required",
        requiresProject: false,
        retry: "safe",
        optionsSchema: schema
      },
      async run(conn, options, ctx) {
        const out = await conn.query("SELECT Id FROM Account");
        return { text: options.text, note, path: ctx.resolvePath("x"), out };
      }
    }
  ]
};
`);
  writeFileSync(join(root, "cli.json"), JSON.stringify({
    apiVersion: 0,
    commands: [
      {
        operation: "sample.say",
        name: ["sample", "say"],
        sf: ["sample", "say"],
        summary: "Echo text",
        flags: [{ name: "text", char: "t", type: "string", option: "text" }],
        formatter: "json",
        parityIgnore: ["requestId", "meta.elapsed"]
      }
    ]
  }, null, 2));
  writeFileSync(join(root, "oclif.manifest.json"), JSON.stringify({
    commands: {
      "sample:say": {
        flags: {
          text: { type: "option", char: "t" },
          "target-org": { type: "option", char: "o" }
        }
      }
    }
  }, null, 2));
  // Include vendoring commit header and CRLF to verify normalized hash comparison.
  writeFileSync(
    join(root, "src/sfd/contract.d.ts"),
    `// Vendored from sfd abcdef0 packages/sfd-plugin/index.d.ts.\r\n/* eslint-disable */\r\n${HOST_CONTRACT.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")}`
  );
  return root;
}

test("clean plugin fixture passes all static and dynamic checks with zero warnings", async t => {
  const root = makeCleanPlugin(t);
  const report = await checkPlugin(root);
  assert.equal(report.ok, true, formatCheckReport(report));
  assert.equal(report.errors, 0);
  assert.equal(report.warnings, 0);
  assert.deepEqual(report.operations, ["sample.say"]);
  assert.ok(report.checks.every(c => c.status === "pass"), JSON.stringify(report.checks));
});

test("static manifest checks reject missing sfd key and unsupported apiVersion", async t => {
  const missing = makeCleanPlugin(t);
  writeFileSync(join(missing, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", type: "module" }));
  const r1 = await checkPlugin(missing);
  assert.equal(r1.ok, false);
  assert.ok(r1.findings.some(f => f.rule === "manifest" && /missing required "sfd"/.test(f.message)));

  const badVer = makeCleanPlugin(t);
  const pkg = JSON.parse(readFileSync(join(badVer, "package.json"), "utf8"));
  pkg.sfd.apiVersion = 99;
  writeFileSync(join(badVer, "package.json"), JSON.stringify(pkg));
  const r2 = await checkPlugin(badVer);
  assert.equal(r2.ok, false);
  assert.ok(r2.findings.some(f => f.rule === "manifest" && /apiVersion/.test(f.message)));
});

test("path checks reject missing operations and cli files", async t => {
  const root = makeCleanPlugin(t);
  rmSync(join(root, "ops.mjs"));
  rmSync(join(root, "cli.json"));
  const report = await checkPlugin(root);
  assert.equal(report.ok, false);
  assert.ok(report.findings.some(f => f.rule === "paths" && /operations file does not exist/.test(f.message)));
  assert.ok(report.findings.some(f => f.rule === "paths" && /cli file does not exist/.test(f.message)));
});

test("cli.json schema check rejects unexpected properties and bad parityIgnore", async t => {
  const root = makeCleanPlugin(t);
  const cli = JSON.parse(readFileSync(join(root, "cli.json"), "utf8"));
  cli.commands[0].unexpected = true;
  cli.commands[0].parityIgnore = [""];
  writeFileSync(join(root, "cli.json"), JSON.stringify(cli));
  const report = await checkPlugin(root);
  assert.equal(report.ok, false);
  assert.ok(report.findings.some(f => f.rule === "cli-schema" && /unexpected property "unexpected"/.test(f.message)));
  assert.ok(report.findings.some(f => f.rule === "cli-schema" && /parityIgnore/.test(f.message)));
  assert.ok(validateCliTable(cli).some(p => /parityIgnore/.test(p)));
});

test("oclif manifest checks reject missing cliId and missing mapped flags", async t => {
  const root = makeCleanPlugin(t);
  writeFileSync(join(root, "oclif.manifest.json"), JSON.stringify({ commands: {} }));
  const r1 = await checkPlugin(root);
  assert.equal(r1.ok, false);
  assert.ok(r1.findings.some(f => f.rule === "oclif-manifest" && /cliId "sample:say" does not exist/.test(f.message)));

  writeFileSync(join(root, "oclif.manifest.json"), JSON.stringify({ commands: { "sample:say": { flags: {} } } }));
  const r2 = await checkPlugin(root);
  assert.equal(r2.ok, false);
  assert.ok(r2.findings.some(f => f.rule === "oclif-manifest" && /mapped flag --text does not exist/.test(f.message)));
});

test("missing oclif.manifest.json and contract.d.ts warn and only fail under --strict", async t => {
  const root = makeCleanPlugin(t);
  rmSync(join(root, "oclif.manifest.json"));
  rmSync(join(root, "src/sfd/contract.d.ts"));
  const normal = await checkPlugin(root);
  assert.equal(normal.ok, true);
  assert.equal(normal.warnings, 2);
  assert.ok(normal.findings.some(f => f.rule === "oclif-manifest" && f.severity === "warning"));
  assert.ok(normal.findings.some(f => f.rule === "contract" && f.severity === "warning"));

  const strict = await checkPlugin(root, { strict: true });
  assert.equal(strict.ok, false);
  assert.equal(strict.warnings, 2);
});

test("malformed oclif.manifest.json shapes fail as errors", async t => {
  const root = makeCleanPlugin(t);
  const badRoots = ["null", "false", "\"not-an-object\"", "[]", "123"];
  for (const raw of badRoots) {
    writeFileSync(join(root, "oclif.manifest.json"), raw);
    const report = await checkPlugin(root);
    assert.equal(report.ok, false, `expected failure for ${raw}`);
    assert.ok(
      report.findings.some(f => f.rule === "oclif-manifest" && f.severity === "error" && /must be a JSON object/.test(f.message)),
      `expected oclif-manifest error for ${raw}: ${JSON.stringify(report.findings)}`
    );
  }

  const badCommands = [{}, { commands: null }, { commands: [] }, { commands: "bad" }];
  for (const manifest of badCommands) {
    writeFileSync(join(root, "oclif.manifest.json"), JSON.stringify(manifest));
    const report = await checkPlugin(root);
    assert.equal(report.ok, false, `expected failure for ${JSON.stringify(manifest)}`);
    assert.ok(
      report.findings.some(f => f.rule === "oclif-manifest" && f.severity === "error" && /"commands" must be a JSON object/.test(f.message)),
      `expected commands error for ${JSON.stringify(manifest)}: ${JSON.stringify(report.findings)}`
    );
  }

  writeFileSync(join(root, "oclif.manifest.json"), JSON.stringify({ commands: { "sample:say": "bad" } }));
  const badEntry = await checkPlugin(root);
  assert.equal(badEntry.ok, false);
  assert.ok(badEntry.findings.some(f => f.rule === "oclif-manifest" && f.severity === "error" && /entry for "sample:say" must be a JSON object/.test(f.message)));

  writeFileSync(join(root, "oclif.manifest.json"), JSON.stringify({ commands: { "sample:say": { flags: [] } } }));
  const badFlags = await checkPlugin(root);
  assert.equal(badFlags.ok, false);
  assert.ok(badFlags.findings.some(f => f.rule === "oclif-manifest" && f.severity === "error" && /flags for "sample:say" must be a JSON object/.test(f.message)));
});

test("vendored contract.d.ts hash mismatch fails with specific message", async t => {
  const root = makeCleanPlugin(t);
  writeFileSync(join(root, "src/sfd/contract.d.ts"), "// header\nexport type ApiVersion = 999;\n");
  const report = await checkPlugin(root);
  assert.equal(report.ok, false);
  assert.ok(report.findings.some(f => f.rule === "contract" && /hash mismatch/.test(f.message)));
});

test("dynamic conformance check rejects invalid descriptor and warns on safe write retry", async t => {
  const bad = makeCleanPlugin(t);
  writeFileSync(join(bad, "ops.mjs"), `
export default {
  apiVersion: 0,
  operations: [{
    kind: "read",
    descriptor: {
      id: "BadId",
      title: "",
      summary: "ok",
      effects: ["read"],
      requiresOrg: "none",
      requiresProject: false,
      retry: "safe",
      optionsSchema: { safeParse: () => ({ success: true, data: {} }) }
    },
    async run() { return {}; }
  }]
};
`);
  const r1 = await checkPlugin(bad);
  assert.equal(r1.ok, false);
  assert.ok(r1.findings.some(f => f.rule === "conformance" && /conformance failed/i.test(f.message)));

  const warn = makeCleanPlugin(t);
  writeFileSync(join(warn, "ops.mjs"), `
export default {
  apiVersion: 0,
  operations: [{
    kind: "write",
    descriptor: {
      id: "sample.say",
      cliId: "sample:say",
      title: "Say",
      summary: "Write safely",
      effects: ["org-write"],
      requiresOrg: "none",
      requiresProject: false,
      retry: "safe",
      optionsSchema: { shape: { text: {} }, safeParse: v => ({ success: true, data: v }) }
    },
    async plan() { return { summary: "ok" }; },
    async apply() { return { ok: true }; }
  }]
};
`);
  const r2 = await checkPlugin(warn);
  assert.equal(r2.ok, true);
  assert.ok(r2.findings.some(f => f.rule === "operations" && f.severity === "warning" && /retry is safe/.test(f.message)));
  assert.equal((await checkPlugin(warn, { strict: true })).ok, false);
});

test("static scan catches all forbidden patterns including imported helpers and template expressions", t => {
  const root = makeCleanPlugin(t);
  writeFileSync(join(root, "helper.mjs"), `
export function bad() {
  const p = \`cwd=\${process.cwd()}\`;
  console.log(p);
  process.exitCode = 2;
  process.exit(1);
}
`);
  writeFileSync(join(root, "ops.mjs"), `
import { bad } from "./helper.mjs";
export default { apiVersion: 0, operations: [{ kind: "read", descriptor: {
  id: "sample.say", cliId: "sample:say", title: "Say", summary: "ok", effects: ["read"],
  requiresOrg: "none", requiresProject: false, retry: "safe",
  optionsSchema: { shape: { text: {} }, safeParse: v => ({ success: true, data: v }) }
}, async run() { bad(); } }] };
`);
  const findings = scanForbiddenPatterns(join(root, "ops.mjs"), root);
  const messages = findings.map(f => f.message).join("\n");
  assert.match(messages, /helper\.mjs:3: forbidden pattern process\.cwd\(\)/);
  assert.match(messages, /helper\.mjs:4: forbidden pattern console\.log/);
  assert.match(messages, /helper\.mjs:5: forbidden pattern process\.exitCode/);
  assert.match(messages, /helper\.mjs:6: forbidden pattern process\.exit/);
});

test("runtime trap catches obfuscated cwd, exit, exitCode and console.log calls", async t => {
  const root = makeCleanPlugin(t);
  writeFileSync(join(root, "ops.mjs"), `
const proc = globalThis["proc" + "ess"];
const cons = globalThis["con" + "sole"];
const read = (id, run) => ({
  kind: "read",
  descriptor: {
    id, cliId: "sample:say", title: id, summary: id, effects: ["read"],
    requiresOrg: "none", requiresProject: false, retry: "safe",
    optionsSchema: { shape: { text: {} }, safeParse: v => ({ success: true, data: v }) }
  },
  run
});
export default {
  apiVersion: 0,
  operations: [
    read("sample.say", async () => {
      proc["cw" + "d"]();
      cons["lo" + "g"]("hi");
      proc["exit" + "Code"] = 3;
      proc["ex" + "it"](1);
    })
  ]
};
`);
  const report = await checkPlugin(root);
  assert.equal(report.ok, false);
  const traps = report.findings.filter(f => f.rule === "runtime-trap").map(f => f.message);
  assert.ok(traps.some(m => m.includes("process.cwd()")), JSON.stringify(traps));
  assert.ok(traps.some(m => m.includes("console.log()")), JSON.stringify(traps));
  assert.ok(traps.some(m => m.includes("process.exitCode")), JSON.stringify(traps));
  assert.ok(traps.some(m => m.includes("process.exit(1)")), JSON.stringify(traps));
  // Obfuscated calls should not have triggered static grep.
  assert.equal(report.findings.filter(f => f.rule === "forbidden-patterns").length, 0);
});

test("runtime trap reports unexpected throws and isolates hanging operations", async t => {
  const throwRoot = makeCleanPlugin(t);
  writeFileSync(join(throwRoot, "ops.mjs"), `
const schema = { shape: { text: {} }, safeParse: v => ({ success: true, data: v }) };
const invalidOnce = { shape: { text: {} }, safeParse: () => ({ success: false, error: { issues: [] } }) };
export default {
  apiVersion: 0,
  operations: [
    {
      kind: "read",
      descriptor: {
        id: "sample.say", cliId: "sample:say", title: "Say", summary: "Throws TypeError",
        effects: ["read"], requiresOrg: "required", requiresProject: false, retry: "safe",
        optionsSchema: schema
      },
      async run() { throw new TypeError("boom before conn"); }
    },
    {
      kind: "read",
      descriptor: {
        id: "sample.fallback", title: "Fallback", summary: "Throws in fallback",
        effects: ["read"], requiresOrg: "none", requiresProject: false, retry: "safe",
        optionsSchema: invalidOnce
      },
      async run() { throw new RangeError("bad fallback"); }
    }
  ]
};
`);
  const throwReport = await checkPlugin(throwRoot);
  assert.equal(throwReport.ok, false);
  const throwTraps = throwReport.findings.filter(f => f.rule === "runtime-trap");
  assert.ok(throwTraps.some(f => f.operation === "sample.say" && /TypeError: boom before conn/.test(f.message)), JSON.stringify(throwTraps));
  assert.ok(throwTraps.some(f => f.operation === "sample.fallback" && /RangeError: bad fallback/.test(f.message)), JSON.stringify(throwTraps));

  const hangRoot = makeCleanPlugin(t);
  writeFileSync(join(hangRoot, "ops.mjs"), `
const schema = { shape: { text: {} }, safeParse: v => ({ success: true, data: v }) };
export default {
  apiVersion: 0,
  operations: [
    {
      kind: "read",
      descriptor: {
        id: "sample.hang", title: "Hang", summary: "Never settles",
        effects: ["read"], requiresOrg: "none", requiresProject: false, retry: "safe",
        optionsSchema: schema
      },
      async run() {
        // Schedule a late forbidden call past timeoutMs that would overlap sample.say if run in the same worker.
        setTimeout(() => globalThis["con" + "sole"]["lo" + "g"]("late"), 110);
        return new Promise(() => {});
      }
    },
    {
      kind: "read",
      descriptor: {
        id: "sample.say", cliId: "sample:say", title: "Say", summary: "Clean op",
        effects: ["read"], requiresOrg: "required", requiresProject: false, retry: "safe",
        optionsSchema: schema
      },
      async run(conn) {
        await new Promise(resolve => setTimeout(resolve, 60));
        await conn.query("SELECT Id FROM Account");
        return {};
      }
    }
  ]
};
`);
  const hangReport = await checkPlugin(hangRoot, { timeoutMs: 80 });
  assert.equal(hangReport.ok, false);
  const hangTraps = hangReport.findings.filter(f => f.rule === "runtime-trap");
  assert.ok(hangTraps.some(f => f.operation === "sample.hang" && /timed out/.test(f.message)), JSON.stringify(hangTraps));
  assert.ok(!hangTraps.some(f => f.operation === "sample.say"), `late hang activity leaked into sample.say: ${JSON.stringify(hangTraps)}`);
});

test("CLI plugin check supports --json, --strict, --help and handles echo fixture without hanging", async t => {
  const spawnAsync = (args, options = {}) => new Promise(resolve => {
    const child = spawn(process.execPath, [BIN, ...args], { ...options });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    let timer;
    if (options.timeout) timer = setTimeout(() => child.kill(), options.timeout);
    child.on("error", error => { clearTimeout(timer); resolve({ status: null, stdout, stderr, error }); });
    child.on("close", status => { clearTimeout(timer); resolve({ status, stdout, stderr, error: null }); });
  });
  const helpRun = spawnAsync(["plugin", "check", "--help"]);
  const okRoot = makeCleanPlugin(t);
  const strictRoot = makeCleanPlugin(t);
  rmSync(join(strictRoot, "src/sfd/contract.d.ts"));
  const okRunPromise = spawnAsync(["plugin", "check", okRoot, "--json"]);
  const strictRunPromise = spawnAsync(["plugin", "check", strictRoot, "--strict"]);
  // Existing echo fixture contains echo.crash (process.exit) and echo.hang (never resolves).
  const echoRunPromise = spawnAsync(["plugin", "check", resolve("test/fixtures/plugins/echo"), "--json"], { timeout: 10000 });
  const help = await helpRun;
  assert.equal(help.status, 0);
  assert.match(help.stdout, /sfd plugin check/);

  const okRun = await okRunPromise;
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.equal(JSON.parse(okRun.stdout).ok, true);

  const strictRun = await strictRunPromise;
  assert.equal(strictRun.status, 1);
  assert.match(strictRun.stdout, /warning \[contract\]/);

  const echoRun = await echoRunPromise;
  assert.equal(echoRun.status, 1);
  const echoReport = JSON.parse(echoRun.stdout);
  assert.ok(echoReport.findings.some(f => f.rule === "runtime-trap" && f.operation === "echo.crash"));
  assert.ok(echoReport.findings.some(f => f.rule === "forbidden-patterns" && /process\.exit/.test(f.message)));
});

test("CLI plugin check reports malformed package.json roots as JSON manifest errors", t => {
  for (const raw of ["null", "[]", "1", '"text"']) {
    const root = mkdtempSync(join(tmpdir(), "sfd-check-root-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "package.json"), raw);
    const run = spawnSync(process.execPath, [BIN, "plugin", "check", root, "--json"], { encoding: "utf8" });
    assert.equal(run.status, 1, `${raw}: ${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.ok, false);
    assert.ok(report.findings.some(f => f.rule === "manifest" && f.file === "package.json" && /package\.json must be a JSON object/.test(f.message)), `${raw}: ${run.stdout}`);
  }
});

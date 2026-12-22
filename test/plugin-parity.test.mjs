import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { pluginResultExitCode } from "../src/plugin/envelope.mjs";
import { createPluginHandler } from "../src/plugin/handler.mjs";
import { diffJson, findParityCommand, formatParityReport, normalizeForParity, resolveEffectiveOrg, resolveSfLaunch, runParity } from "../src/plugin/parity.mjs";
import { paths } from "../src/paths.mjs";

const execFileAsync = promisify(execFile);
import {
  PIPE_AUTH_VERSION,
  formatServerHello,
  generateNonce,
  generatePipeSecret,
  parseClientHello,
  randomPipeName,
  verifyClientProof,
  writePipeEndpoint
} from "../src/pipe-auth.mjs";

const BIN = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));

function makePluginFixture(t, {
  kind = "read",
  effects = ["read"],
  cliEffects,
  id = "demo.users",
  cliId = "demo:users",
  name = ["demo", "users"],
  sf = ["demo", "users"],
  flags = [
    { name: "active", char: "a", type: "boolean", option: "active" },
    { name: "note", type: "string", option: "note" }
  ]
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "sfd-parity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "sfd-plugin-demo",
    version: "1.0.0",
    type: "module",
    sfd: { apiVersion: 0, operations: "./ops.mjs", cli: "./cli.json" }
  }));
  const descriptorCliId = cliId === null ? "" : `cliId: ${JSON.stringify(cliId)},`;
  writeFileSync(join(root, "ops.mjs"), `
export default {
  apiVersion: 0,
  operations: [{
    kind: ${JSON.stringify(kind)},
    descriptor: {
      id: ${JSON.stringify(id)},
      ${descriptorCliId}
      title: "Users",
      summary: "List users",
      effects: ${JSON.stringify(effects)},
      requiresOrg: "required",
      requiresProject: false,
      retry: ${JSON.stringify(kind === "read" ? "safe" : "unsafe")},
      optionsSchema: { shape: { active: {}, note: {} }, safeParse: v => ({ success: true, data: v }) }
    },
    ${kind === "read"
      ? "async run() { return { items: [] }; }"
      : "async plan() { return { summary: 'write' }; }, async apply() { return { ok: true }; }"}
  }]
};
`);
  writeFileSync(join(root, "cli.json"), JSON.stringify({
    apiVersion: 0,
    commands: [{
      operation: id,
      name,
      sf,
      summary: "List users",
      flags,
      ...(cliEffects ? { effects: cliEffects } : {}),
      parityIgnore: ["traceId", "items[].temp"]
    }]
  }));
  return root;
}

test("normalizeForParity normalizes timestamps, Salesforce IDs and ignored keys/paths", () => {
  const input = {
    status: 0,
    result: {
      id: "001000000000001AAA",
      ownerId: "005xx000001Sv6Z",
      name: "Acme",
      shortId: "not-an-sf-id",
      createdAt: "2026-12-21T14:44:03.123Z",
      timestamp: "123",
      durationMs: 42,
      meta: { requestId: "abc", keep: true },
      items: [{ secret: "x", label: "a" }, { secret: "y", label: "b" }]
    }
  };
  const out = normalizeForParity(input, ["meta.requestId", "items[].secret"]);
  assert.deepEqual(out, {
    status: 0,
    result: {
      id: "<id>",
      ownerId: "<id>",
      name: "Acme",
      shortId: "not-an-sf-id",
      createdAt: "<timestamp>",
      meta: { keep: true },
      items: [{ label: "a" }, { label: "b" }]
    }
  });
});

test("diffJson reports missing, extra, type and value mismatches", () => {
  const diffs = diffJson(
    { a: 1, b: "x", c: [1, 2], d: { ok: true } },
    { a: 2, e: 9, c: [1], d: "str" }
  );
  assert.deepEqual(diffs, [
    { path: "$.a", kind: "value", sf: 1, sfd: 2 },
    { path: "$.b", kind: "missing", sf: "x" },
    { path: "$.c[1]", kind: "missing", sf: 2 },
    { path: "$.d", kind: "type", sf: { ok: true }, sfd: "str" },
    { path: "$.e", kind: "extra", sfd: 9 }
  ]);
});

test("runParity passes on stubbed matching outputs with parityIgnore from cli.json", async t => {
  const root = makePluginFixture(t);

  const cmd = findParityCommand("demo:users", { root });
  assert.equal(cmd.operation, "demo.users");
  assert.equal(cmd.name, "demo users");
  assert.equal(cmd.args, "[flags]");

  /** @type {string[]} */
  let capturedSfArgs = [];
  const report = await runParity("demo:users", {
    root,
    targetOrg: "my-org",
    flags: ["--active"],
    runSf: async args => {
      capturedSfArgs = args;
      return {
        status: 0,
        stderr: "",
        stdout: JSON.stringify({
          status: 0,
          result: {
            traceId: "sf-1",
            generated: "2026-01-01T00:00:00Z",
            items: [{ id: "005000000000001AAA", name: "Alice", temp: 1 }]
          }
        })
      };
    },
    runSfd: async () => ({
      status: 0,
      data: {
        ok: true,
        warnings: [],
        data: {
          traceId: "sfd-2",
          generated: "2026-12-21T12:34:56.789Z",
          items: [{ id: "005000000000002BBB", name: "Alice", temp: 99 }]
        }
      }
    })
  });
  assert.deepEqual(capturedSfArgs, ["demo", "users", "-o", "my-org", "--active", "--json"]);
  assert.equal(report.ok, true, formatParityReport(report));
  assert.deepEqual(report.diffs, []);
  assert.match(formatParityReport(report), /^parity ok: demo:users/);
});

test("runParity resolves a single effective org and rejects conflicts before running either side", async t => {
  const root = makePluginFixture(t);
  const cmd = findParityCommand("demo:users", { root });
  assert.deepEqual(resolveEffectiveOrg("orgA", []), { effectiveOrg: "orgA", hasInnerOrgFlag: false });
  assert.deepEqual(resolveEffectiveOrg(undefined, ["--target-org", "orgB"]), { effectiveOrg: "orgB", hasInnerOrgFlag: true });
  assert.deepEqual(resolveEffectiveOrg("orgA", ["--target-org=orgA"]), { effectiveOrg: "orgA", hasInnerOrgFlag: true });
  assert.deepEqual(resolveEffectiveOrg("orgA", ["--note", "-o"], cmd), { effectiveOrg: "orgA", hasInnerOrgFlag: false });
  assert.throws(() => resolveEffectiveOrg("orgA", ["--target-org", "orgB"]), /Conflicting target org flags/);
  assert.throws(() => resolveEffectiveOrg(undefined, ["-o", "orgA", "--target-org=orgB"]), /Conflicting target org flags/);
  assert.throws(() => resolveEffectiveOrg(undefined, ["-o"]), /Missing value for -o/);

  /** @type {string[]} */
  let sfArgs = [];
  let sfdOrg;
  const innerOrgRun = await runParity("demo:users", {
    root,
    flags: ["--target-org", "orgB", "--active"],
    runSf: async args => { sfArgs = args; return { status: 0, stderr: "", stdout: JSON.stringify({ status: 0, result: { ok: 1 } }) }; },
    runSfd: async (_cmd, _flags, org) => { sfdOrg = org; return { status: 0, data: { ok: true, data: { ok: 1 }, warnings: [] } }; }
  });
  assert.equal(innerOrgRun.ok, true);
  assert.equal(sfdOrg, "orgB");
  assert.deepEqual(sfArgs, ["demo", "users", "--target-org", "orgB", "--active", "--json"]);

  let sfCalled = false;
  let sfdCalled = false;
  await assert.rejects(
    runParity("demo:users", {
      root,
      targetOrg: "orgA",
      flags: ["--target-org", "orgB"],
      runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
      runSfd: async () => { sfdCalled = true; return { status: 0, data: { ok: true, data: {} } }; }
    }),
    /Conflicting target org flags/
  );
  assert.equal(sfCalled, false);
  assert.equal(sfdCalled, false);

  // Clustered short flags accepted by parseCommand must participate in org conflict detection.
  assert.deepEqual(resolveEffectiveOrg(undefined, ["-aoorgB"], cmd), { effectiveOrg: "orgB", hasInnerOrgFlag: true });
  assert.deepEqual(resolveEffectiveOrg("orgA", ["-aoorgA"], cmd), { effectiveOrg: "orgA", hasInnerOrgFlag: true });
  assert.throws(() => resolveEffectiveOrg("orgA", ["-aoorgB"], cmd), /Conflicting target org flags/);
  assert.throws(() => resolveEffectiveOrg("orgA", ["-ao", "orgB"], cmd), /Conflicting target org flags/);
  assert.throws(() => resolveEffectiveOrg(undefined, ["-a", "-o", "orgA", "-aoorgB"], cmd), /Conflicting target org flags/);
  assert.throws(() => resolveEffectiveOrg(undefined, ["-ao"], cmd), /Missing value for -o/);

  await assert.rejects(
    runParity("demo:users", {
      root,
      targetOrg: "orgA",
      flags: ["-aoorgB"],
      runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
      runSfd: async () => { sfdCalled = true; return { status: 0, data: { ok: true, data: {} } }; }
    }),
    /Conflicting target org flags/
  );
  assert.equal(sfCalled, false);
  assert.equal(sfdCalled, false);

  const clusteredRun = await runParity("demo:users", {
    root,
    flags: ["-aoorgB"],
    runSf: async args => { sfArgs = args; return { status: 0, stderr: "", stdout: JSON.stringify({ status: 0, result: { ok: 1 } }) }; },
    runSfd: async (_cmd, _flags, org) => { sfdOrg = org; return { status: 0, data: { ok: true, data: { ok: 1 }, warnings: [] } }; }
  });
  assert.equal(clusteredRun.ok, true);
  assert.equal(sfdOrg, "orgB");
  assert.deepEqual(sfArgs, ["demo", "users", "-aoorgB", "--json"]);
});

test("runParity binds verified read descriptor to sf command and rejects mismatched names or roots", async t => {
  const differingRoot = makePluginFixture(t, {
    id: "demo.read",
    cliId: "demo:read",
    name: ["data", "delete", "record"],
    sf: ["demo", "read"],
    flags: []
  });
  let sfCalled = false;
  let sfdCalled = false;
  assert.equal(findParityCommand("data:delete:record", { root: differingRoot }), undefined);
  assert.equal(findParityCommand("demo.read", { root: differingRoot }), undefined);
  await assert.rejects(
    runParity("data:delete:record", {
      root: differingRoot,
      targetOrg: "example",
      runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
      runSfd: async () => { sfdCalled = true; return { status: 0, data: { ok: true, data: {} } }; }
    }),
    /No plugin command found/
  );
  assert.equal(sfCalled, false);
  assert.equal(sfdCalled, false);

  // Even a synthetic table entry with read effects cannot be launched via its sfd name or operation id.
  const spoofTable = {
    plugins: [{
      name: "demo",
      root: differingRoot,
      commands: [{
        operation: "demo.read",
        name: ["data", "delete", "record"],
        sf: ["demo", "read"],
        summary: "Read",
        effects: ["read"],
        flags: []
      }]
    }]
  };
  await assert.rejects(
    runParity("data:delete:record", {
      table: spoofTable,
      ignore: [],
      targetOrg: "example",
      runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
      runSfd: async () => { sfdCalled = true; return { status: 0, data: { ok: true, data: {} } }; }
    }),
    /No plugin command found/
  );
  assert.equal(sfCalled, false);
  assert.equal(sfdCalled, false);

  // Looking up by canonical sf id invokes sf with command.sf, never command.name.
  /** @type {string[]} */
  let capturedSfArgs = [];
  const validDiffering = await runParity("demo:read", {
    root: differingRoot,
    targetOrg: "example",
    runSf: async args => { capturedSfArgs = args; return { status: 0, stderr: "", stdout: JSON.stringify({ status: 0, result: { ok: 1 } }) }; },
    runSfd: async () => ({ status: 0, data: { ok: true, data: { ok: 1 }, warnings: [] } })
  });
  assert.equal(validDiffering.ok, true);
  assert.deepEqual(capturedSfArgs, ["demo", "read", "-o", "example", "--json"]);

  // Explicit-root cli.json sf mapping must match the loaded descriptor's cliId.
  for (const badCliId of ["demo:other", null]) {
    const mismatchRoot = makePluginFixture(t, { id: "demo.users", cliId: badCliId, sf: ["demo", "users"] });
    await assert.rejects(
      runParity("demo:users", {
        root: mismatchRoot,
        targetOrg: "example",
        runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
        runSfd: async () => { sfdCalled = true; return { status: 0, data: { ok: true, data: {} } }; }
      }),
      /Descriptor cliId .* does not match sf mapping/
    );
  }
  assert.equal(sfCalled, false);
  assert.equal(sfdCalled, false);

  // Dispatch mismatch reported by the daemon stops before sf executes.
  const mismatchReport = await runParity("demo:read", {
    root: differingRoot,
    targetOrg: "example",
    runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
    runSfd: async () => ({ status: 1, data: { ok: false, code: "plugin-mismatch", message: "root mismatch" } })
  });
  assert.equal(mismatchReport.ok, false);
  assert.match(mismatchReport.error, /sf was not run/);
  assert.equal(sfCalled, false);
});

test("createPluginHandler enforces expectedRoot, expectedCliId and expectedKind before calling worker", async () => {
  const rootA = mkdtempSync(join(tmpdir(), "sfd-parity-root-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "sfd-parity-root-b-"));
  try {
    let workerCalled = false;
    const plugin = { name: "demo", version: "1.0.0", root: rootA, manifest: { apiVersion: 0, operations: "./ops.mjs" }, operationsFile: join(rootA, "ops.mjs"), problems: [] };
    const descriptor = { id: "demo.users", cliId: "demo:users", kind: "read", effects: ["read"], requiresOrg: "none", requiresProject: false };
    const handler = createPluginHandler({
      supervisor: /** @type {any} */ ({
        refresh: () => [plugin],
        describe: async () => ({ ok: true, operations: [descriptor], problems: [] }),
        call: async () => { workerCalled = true; return { ok: true, data: {}, warnings: [] }; }
      }),
      resolveOrg: async () => ({}),
      projectQueue: fn => fn()
    });

    const wrongRoot = await handler({ operation: "demo.users", mode: "apply", cwd: rootA, expectedRoot: rootB, expectedCliId: "demo:users", expectedKind: "read" });
    assert.equal(wrongRoot.ok, false);
    assert.equal(wrongRoot.code, "plugin-mismatch");

    const wrongCliId = await handler({ operation: "demo.users", mode: "apply", cwd: rootA, expectedRoot: rootA, expectedCliId: "demo:other", expectedKind: "read" });
    assert.equal(wrongCliId.ok, false);
    assert.equal(wrongCliId.code, "plugin-mismatch");

    const wrongKind = await handler({ operation: "demo.users", mode: "apply", cwd: rootA, expectedRoot: rootA, expectedCliId: "demo:users", expectedKind: "write" });
    assert.equal(wrongKind.ok, false);
    assert.equal(wrongKind.code, "plugin-mismatch");
    assert.equal(workerCalled, false);

    const matched = await handler({ operation: "demo.users", mode: "apply", cwd: rootA, expectedRoot: rootA, expectedCliId: "demo:users", expectedKind: "read" });
    assert.equal(matched.ok, true);
    assert.equal(workerCalled, true);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test("resolveSfLaunch handles Windows sf.cmd and sf.exe without invoking a shell", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sfd-parity-win-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sfCmd = join(dir, "sf.cmd");
  const sfExe = join(dir, "sf.exe");
  const cliRoot = join(dir, "node_modules", "@salesforce", "cli");
  const entry = join(cliRoot, "bin", "run.js");
  mkdirSync(join(cliRoot, "bin"), { recursive: true });
  writeFileSync(sfCmd, "@echo off\r\n");
  writeFileSync(sfExe, "");
  writeFileSync(join(cliRoot, "package.json"), JSON.stringify({
    name: "@salesforce/cli",
    version: "2.0.0",
    bin: { sf: "./bin/run.js" }
  }));
  writeFileSync(entry, `process.stdout.write(JSON.stringify(process.argv.slice(2)));\n`);

  const trickyArgs = ["demo", "users", "-o", "a & b | c %PATH% \"quoted\"", "--json"];
  const cmdLaunch = resolveSfLaunch(trickyArgs, { platform: "win32", findBin: () => sfCmd, env: {} });
  assert.equal(cmdLaunch.file, process.execPath);
  assert.deepEqual(cmdLaunch.args, [realpathSync(entry), ...trickyArgs]);
  const { stdout } = await execFileAsync(cmdLaunch.file, cmdLaunch.args, { windowsHide: true });
  assert.deepEqual(JSON.parse(stdout), trickyArgs);

  const exeLaunch = resolveSfLaunch(trickyArgs, { platform: "win32", findBin: () => sfExe, env: {} });
  assert.deepEqual(exeLaunch, { file: sfExe, args: trickyArgs });

  const isolated = mkdtempSync(join(tmpdir(), "sfd-parity-win-bad-"));
  t.after(() => rmSync(isolated, { recursive: true, force: true }));
  const badCmd = join(isolated, "sf.cmd");
  writeFileSync(badCmd, "@echo off\r\n");
  assert.throws(
    () => resolveSfLaunch(["demo"], { platform: "win32", findBin: () => badCmd, env: {} }),
    /Could not resolve the Node entrypoint/
  );
});

test("runParity fails closed on unsuccessful sfd responses, partial failures and status disagreements", async () => {
  let sfCalled = false;
  const matchingErrors = await runParity("demo:users", {
    ignore: [],
    runSf: async () => { sfCalled = true; return { status: 1, stderr: "", stdout: JSON.stringify({ status: 1, name: "Boom", message: "failed" }) }; },
    runSfd: async () => ({ status: 1, data: { ok: false, code: "Boom", message: "failed" } })
  });
  assert.equal(matchingErrors.ok, false);
  assert.equal(sfCalled, false);
  assert.deepEqual(matchingErrors.diffs, []);
  assert.equal(matchingErrors.sfStatus, undefined);
  assert.equal(matchingErrors.sfdStatus, 1);
  assert.match(matchingErrors.error, /sfd did not authorize execution \(Boom: failed\); sf was not run/);

  const partialFailure = await runParity("demo:users", {
    ignore: [],
    runSf: async () => ({ status: 0, stderr: "", stdout: JSON.stringify({ status: 0, result: { items: [] } }) }),
    runSfd: async () => ({ status: 1, data: { ok: true, data: { items: [] }, failures: 2, warnings: [] } })
  });
  assert.equal(partialFailure.ok, false);
  assert.equal(partialFailure.sfdStatus, 1);
  assert.match(partialFailure.error, /command failed \(sf status 0, sfd status 1\)/);
  assert.ok(partialFailure.diffs.some(d => d.path === "$.failures"));

  const sfdDisagreement = await runParity("demo:users", {
    ignore: [],
    runSf: async () => ({ status: 0, stderr: "", stdout: JSON.stringify({ status: 0, result: {} }) }),
    runSfd: async () => ({ status: 0, data: { ok: true, data: {}, failures: 1, warnings: [] } })
  });
  assert.equal(sfdDisagreement.ok, false);
  assert.match(sfdDisagreement.error, /sfd exit status \(0\) disagrees with JSON status \(1\)/);

  const sfDisagreement = await runParity("demo:users", {
    ignore: [],
    runSf: async () => ({ status: 0, stderr: "", stdout: JSON.stringify({ status: 1, name: "Err", message: "bad" }) }),
    runSfd: async () => ({ status: 0, data: { ok: true, data: {}, warnings: [] } })
  });
  assert.equal(sfDisagreement.ok, false);
  assert.match(sfDisagreement.error, /sf exit status \(0\) disagrees with JSON status \(1\)/);
  assert.match(formatParityReport(sfDisagreement), /\$\.status/);

  const usageDisagreement = await runParity("demo:users", {
    ignore: [],
    runSf: async () => { sfCalled = true; return { status: 1, stderr: "", stdout: JSON.stringify({ status: 1, name: "usage", message: "bad" }) }; },
    runSfd: async () => ({ status: 1, data: { ok: false, code: "usage", message: "bad" } })
  });
  assert.equal(usageDisagreement.ok, false);
  assert.equal(sfCalled, false);
  assert.match(usageDisagreement.error, /sfd did not authorize execution \(usage: bad\); sf was not run/);

  const forgedZeroStatusError = await runParity("demo:users", {
    ignore: [],
    runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
    runSfd: async () => ({ status: 0, data: { ok: false, code: "unknown-operation", message: "missing" } })
  });
  assert.equal(forgedZeroStatusError.ok, false);
  assert.equal(sfCalled, false);
  assert.match(forgedZeroStatusError.error, /sf was not run/);

  const malformedZeroStatus = await runParity("demo:users", {
    ignore: [],
    runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
    runSfd: async () => ({ status: 0, data: { unexpected: true } })
  });
  assert.equal(malformedZeroStatus.ok, false);
  assert.equal(sfCalled, false);
  assert.match(malformedZeroStatus.error, /sf was not run/);
});

test("runParity leaves sf uncalled when createPluginHandler returns unknown-operation or invalid-plugin", async t => {
  const root = makePluginFixture(t);
  let policyCalled = false;
  let sfCalled = false;

  const emptyHandler = createPluginHandler({
    supervisor: /** @type {any} */ ({
      refresh: () => [],
      describe: async () => ({ ok: true, operations: [], problems: [] }),
      call: async () => { throw new Error("should not run"); }
    }),
    resolveOrg: async () => ({}),
    projectQueue: fn => fn(),
    policyCheck: () => { policyCalled = true; return { decision: "allow" }; }
  });

  const unknownReport = await runParity("demo:users", {
    root,
    targetOrg: "my-org",
    runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
    runSfd: async (cmd, _flags, org, cwd) => {
      const res = await emptyHandler({
        operation: cmd.operation,
        mode: "apply",
        targetOrg: org,
        cwd,
        expectedRoot: cmd.root,
        expectedCliId: cmd.sf.join(":"),
        expectedKind: "read"
      });
      return { status: pluginResultExitCode(res), data: res };
    }
  });
  assert.equal(unknownReport.ok, false);
  assert.equal(unknownReport.sfdStatus, 1);
  assert.match(unknownReport.error, /unknown-operation/);
  assert.match(unknownReport.error, /sf was not run/);
  assert.equal(policyCalled, false);
  assert.equal(sfCalled, false);

  const invalidPlugin = {
    name: "sfd-plugin-demo",
    version: "1.0.0",
    root,
    manifest: { apiVersion: 0, operations: "./ops.mjs" },
    operationsFile: join(root, "ops.mjs"),
    problems: ["invalid manifest"]
  };
  const invalidHandler = createPluginHandler({
    supervisor: /** @type {any} */ ({
      refresh: () => [invalidPlugin],
      describe: async () => ({ ok: true, operations: [{ id: "demo.users", cliId: "demo:users", kind: "read", effects: ["read"], requiresOrg: "required", requiresProject: false }], problems: [] }),
      call: async () => { throw new Error("should not run"); }
    }),
    resolveOrg: async () => ({}),
    projectQueue: fn => fn(),
    policyCheck: () => { policyCalled = true; return { decision: "allow" }; }
  });

  const invalidReport = await runParity("demo:users", {
    root,
    targetOrg: "my-org",
    runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
    runSfd: async (cmd, _flags, org, cwd) => {
      const res = await invalidHandler({
        operation: cmd.operation,
        mode: "apply",
        targetOrg: org,
        cwd,
        expectedRoot: cmd.root,
        expectedCliId: cmd.sf.join(":"),
        expectedKind: "read"
      });
      return { status: pluginResultExitCode(res), data: res };
    }
  });
  assert.equal(invalidReport.ok, false);
  assert.equal(invalidReport.sfdStatus, 1);
  assert.match(invalidReport.error, /invalid-plugin/);
  assert.match(invalidReport.error, /sf was not run/);
  assert.equal(policyCalled, false);
  assert.equal(sfCalled, false);
});

test("runParity preflights write safety, invalid flags and policy denials without executing sf", async t => {
  // Even if static cli.json lies about effects, descriptor effects from ops.mjs win.
  const writeRoot = makePluginFixture(t, { kind: "write", effects: ["org-write"], cliEffects: ["read"] });
  let sfCalled = false;
  let sfdCalled = false;
  await assert.rejects(
    runParity("demo:users", {
      root: writeRoot,
      targetOrg: "my-org",
      runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
      runSfd: async () => { sfdCalled = true; return { status: 0, data: { ok: true, data: {} } }; }
    }),
    /only supports read operations/
  );
  assert.equal(sfCalled, false);
  assert.equal(sfdCalled, false);

  const readRoot = makePluginFixture(t);
  for (const badFlags of [["--unknown"], ["--plan"], ["--confirm", "abc"], ["--help"], ["--async"]]) {
    await assert.rejects(
      runParity("demo:users", {
        root: readRoot,
        targetOrg: "my-org",
        flags: badFlags,
        runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
        runSfd: async () => { sfdCalled = true; return { status: 0, data: { ok: true, data: {} } }; }
      })
    );
  }
  assert.equal(sfCalled, false);
  assert.equal(sfdCalled, false);

  // Missing operations file fails closed without running sf.
  rmSync(join(readRoot, "ops.mjs"));
  await assert.rejects(
    runParity("demo:users", {
      root: readRoot,
      targetOrg: "my-org",
      runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
      runSfd: async () => { sfdCalled = true; return { status: 0, data: { ok: true, data: {} } }; }
    }),
    /Cannot verify effects/
  );
  assert.equal(sfCalled, false);

  // If sfd denies execution (exit 4), sf is not called.
  const deniedRoot = makePluginFixture(t);
  const denied = await runParity("demo:users", {
    root: deniedRoot,
    targetOrg: "my-org",
    runSf: async () => { sfCalled = true; return { status: 0, stderr: "", stdout: "{}" }; },
    runSfd: async () => ({ status: 4, data: { status: 4, message: "policy denied" } })
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.sfdStatus, 4);
  assert.match(denied.error, /sf was not run/);
  assert.equal(sfCalled, false);
});

test("runParity reports mismatches and invalid sf JSON", async () => {
  const mismatch = await runParity("demo:users", {
    ignore: [],
    runSf: async () => ({ status: 0, stderr: "", stdout: JSON.stringify({ status: 0, result: { count: 2 } }) }),
    runSfd: async () => ({ status: 0, data: { ok: true, data: { count: 3 }, warnings: [] } })
  });
  assert.equal(mismatch.ok, false);
  assert.deepEqual(mismatch.diffs, [{ path: "$.result.count", kind: "value", sf: 2, sfd: 3 }]);
  assert.match(formatParityReport(mismatch), /\$\.result\.count: sf=2 sfd=3/);

  const badJson = await runParity("demo:users", {
    ignore: [],
    runSf: async () => ({ status: 1, stderr: "boom", stdout: "not json" }),
    runSfd: async () => ({ status: 0, data: { ok: true, data: {}, warnings: [] } })
  });
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /not return valid JSON/);
});

test("runParity preserves own __proto__ JSON keys instead of dropping them", async () => {
  const normalizedNull = /** @type {Record<string, unknown>} */ (normalizeForParity(JSON.parse('{"__proto__":null}')));
  assert.equal(Object.hasOwn(normalizedNull, "__proto__"), true);
  assert.equal(normalizedNull.__proto__, null);
  assert.equal(Object.getPrototypeOf(normalizedNull), Object.prototype);

  const report = await runParity("demo:users", {
    ignore: [],
    runSf: async () => ({
      status: 0,
      stderr: "",
      stdout: '{"status":0,"result":{"__proto__":{"access":true}}}'
    }),
    runSfd: async () => ({ status: 0, data: { ok: true, data: {}, warnings: [] } })
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.diffs, [
    { path: "$.result.__proto__", kind: "missing", sf: { access: true } }
  ]);
  assert.match(formatParityReport(report), /\$\.result\.__proto__: missing in sfd/);
});

test("CLI plugin parity supports --help and rejects missing cliId", () => {
  const help = spawnSync(process.execPath, [BIN, "plugin", "parity", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /sfd plugin parity/);

  const missing = spawnSync(process.execPath, [BIN, "plugin", "parity"], { encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /requires a single <cliId>/);
});

test("CLI plugin parity dispatches normalized command to daemon and respects pluginResultExitCode", async t => {
  const root = makePluginFixture(t);
  const runtimeDir = mkdtempSync(join(tmpdir(), "sfd-parity-rt-"));
  const binDir = mkdtempSync(join(tmpdir(), "sfd-parity-bin-"));
  t.after(() => {
    rmSync(runtimeDir, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });

  const sfArgsFile = join(runtimeDir, "sf-args.json");
  const fakeSfBody = `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sfArgsFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ status: 0, result: { items: [{ id: "005000000000001AAA", name: "Alice" }] } }));
`;
  if (process.platform === "win32") {
    const cliRoot = join(binDir, "node_modules", "@salesforce", "cli");
    mkdirSync(join(cliRoot, "bin"), { recursive: true });
    writeFileSync(join(binDir, "sf.cmd"), `@echo off\r\nexit /b 99\r\n`);
    writeFileSync(join(cliRoot, "package.json"), JSON.stringify({
      name: "@salesforce/cli",
      version: "2.0.0",
      type: "module",
      bin: { sf: "./bin/run.mjs" }
    }));
    writeFileSync(join(cliRoot, "bin", "run.mjs"), fakeSfBody);
  } else {
    const fakeSf = join(binDir, "sf");
    writeFileSync(fakeSf, `#!${process.execPath}\n${fakeSfBody}`);
    chmodSync(fakeSf, 0o755);
  }

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === "path") ?? "PATH";
  const testEnv = {
    ...process.env,
    SFD_RUNTIME_DIR: runtimeDir,
    [pathKey]: `${binDir}${delimiter}${process.env[pathKey] ?? ""}`
  };
  const p = paths(testEnv);
  mkdirSync(p.dir, { recursive: true });
  const secret = p.pipeFile ? generatePipeSecret() : undefined;
  const target = p.pipeFile ? randomPipeName() : p.socket;

  /** @type {any[]} */
  const receivedRequests = [];
  /** @type {any} */
  let nextDaemonResponse = { status: 0, result: { ok: true, warnings: [], data: { items: [{ id: "005000000000002BBB", name: "Alice" }] } } };

  const server = createServer(socket => {
    socket.setEncoding("utf8");
    let buf = "";
    let phase = secret ? "hello" : "request";
    let clientNonce;
    let serverNonce;
    socket.on("data", chunk => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (phase === "hello") {
          clientNonce = parseClientHello(line);
          serverNonce = generateNonce();
          socket.write(formatServerHello(secret, clientNonce, serverNonce));
          phase = "proof";
        } else if (phase === "proof") {
          assert.ok(verifyClientProof(line, secret, clientNonce, serverNonce));
          phase = "request";
        } else {
          const req = JSON.parse(line);
          receivedRequests.push(req);
          socket.end(JSON.stringify(nextDaemonResponse) + "\n");
          return;
        }
      }
    });
  });
  await new Promise(resolve => server.listen(target, resolve));
  if (p.pipeFile && secret) writePipeEndpoint(p.pipeFile, { v: PIPE_AUTH_VERSION, pipe: target, secret });
  t.after(() => new Promise(resolve => server.close(resolve)));

  const runCli = async args => {
    const child = spawn(process.execPath, [BIN, ...args], { env: testEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const status = await new Promise(resolve => child.on("close", resolve));
    return { status, stdout, stderr };
  };

  const okRes = await runCli(["plugin", "parity", "demo:users", "--root", root, "-o", "my-org", "--json", "--", "--active"]);
  assert.equal(okRes.status, 0, okRes.stderr + okRes.stdout);
  const okReport = JSON.parse(okRes.stdout);
  assert.equal(okReport.ok, true);
  assert.deepEqual(okReport.diffs, []);
  assert.equal(receivedRequests[0].op, "plugin");
  assert.equal(receivedRequests[0].operation, "demo.users");
  assert.equal(receivedRequests[0].targetOrg, "my-org");
  assert.equal(receivedRequests[0].expectedRoot, root);
  assert.equal(receivedRequests[0].expectedCliId, "demo:users");
  assert.equal(receivedRequests[0].expectedKind, "read");
  assert.deepEqual(receivedRequests[0].options, { active: true });
  assert.deepEqual(JSON.parse(readFileSync(sfArgsFile, "utf8")), ["demo", "users", "-o", "my-org", "--active", "--json"]);

  nextDaemonResponse = { status: 0, result: { ok: true, warnings: [], failures: 2, data: { items: [{ id: "005000000000002BBB", name: "Alice" }] } } };
  const partialRes = await runCli(["plugin", "parity", "demo:users", "--root", root, "-o", "my-org", "--json"]);
  assert.equal(partialRes.status, 1);
  const partialReport = JSON.parse(partialRes.stdout);
  assert.equal(partialReport.ok, false);
  assert.equal(partialReport.sfdStatus, 1);
  assert.match(partialReport.error, /command failed \(sf status 0, sfd status 1\)/);

  // Unresolved, invalid, non-zero daemon and malformed responses must stop before sf launches.
  const unauthorizedResponses = [
    { label: "unknown-operation", response: { status: 0, result: { ok: false, code: "unknown-operation", message: "Unknown operation: demo.users." } }, pattern: /unknown-operation/ },
    { label: "invalid-plugin", response: { status: 0, result: { ok: false, code: "invalid-plugin", message: "broken manifest" } }, pattern: /invalid-plugin/ },
    { label: "daemon-error", response: { status: 1, name: "Error", message: "daemon failure" }, pattern: /daemon failure/ },
    { label: "null-result", response: { status: 0, result: null }, pattern: /exit 1/ }
  ];
  for (const { label, response, pattern } of unauthorizedResponses) {
    rmSync(sfArgsFile, { force: true });
    nextDaemonResponse = response;
    const res = await runCli(["plugin", "parity", "demo:users", "--root", root, "-o", "my-org", "--json"]);
    assert.equal(res.status, 1, `${label}: ${res.stderr}${res.stdout}`);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false, label);
    assert.match(report.error, pattern, label);
    assert.match(report.error, /sf was not run/, label);
    assert.equal(existsSync(sfArgsFile), false, `${label} must not invoke sf`);
  }
});

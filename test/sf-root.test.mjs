import test from "node:test";
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sfRequire, whichSf } from "../src/sf-root.mjs";

const requireModule = createRequire(import.meta.url);
function patchExecFileSync(t, impl) {
  const childProcess = requireModule("node:child_process");
  const original = childProcess.execFileSync;
  childProcess.execFileSync = impl;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
  });
}

function makeSfRoot(t, value) {
  const root = mkdtempSync(join(tmpdir(), "sfd-sf-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@salesforce/cli", version: "1.0.0" }));
  const pkg = join(root, "node_modules", "sfd-root-probe");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "sfd-root-probe", main: "index.cjs" }));
  const file = join(pkg, "index.cjs");
  writeFileSync(file, `module.exports = { value: ${JSON.stringify(value)}, file: __filename };\n`);
  return { root, file: realpathSync(file) };
}

test("sfRequire creates a require rooted at the given sf install package", t => {
  const first = makeSfRoot(t, "first");
  const second = makeSfRoot(t, "second");

  const loadFirst = sfRequire(first.root);
  const loadSecond = sfRequire(second.root);
  assert.equal(typeof loadFirst, "function");
  assert.equal(typeof loadSecond, "function");

  assert.deepEqual(loadFirst("sfd-root-probe"), { value: "first", file: first.file });
  assert.deepEqual(loadSecond("sfd-root-probe"), { value: "second", file: second.file });

  assert.throws(() => loadFirst("sfd-root-missing-module"), {
    code: "MODULE_NOT_FOUND",
    message: /Cannot find module 'sfd-root-missing-module'/
  });
});

test("whichSf resolves sf with which on non-Windows platforms", t => {
  const env = { ...process.env, PATH: "/custom/bin:/usr/bin" };
  patchExecFileSync(t, (command, args, options) => {
    assert.equal(command, "which");
    assert.deepEqual(args, ["sf"]);
    assert.equal(options.env, env);
    return "/opt/sf/bin/sf\n";
  });

  assert.equal(whichSf("linux", env), "/opt/sf/bin/sf");
});

test("whichSf parses where output on win32 and prefers a cmd or exe shim", t => {
  const env = { ...process.env, PATH: "C:\\Users\\me\\AppData\\Roaming\\npm;C:\\Program Files\\nodejs" };
  let output = "C:\\Users\\me\\AppData\\Roaming\\npm\\sf\r\nC:\\Program Files\\nodejs\\sf.cmd\r\nC:\\Users\\me\\scoop\\shims\\sf.exe\r\n";
  patchExecFileSync(t, (command, args, options) => {
    assert.equal(command, "where");
    assert.deepEqual(args, ["sf"]);
    assert.equal(options.env.NoDefaultCurrentDirectoryInExePath, "1");
    assert.equal(options.env.PATH, env.PATH);
    return output;
  });

  assert.equal(whichSf("win32", env), "C:\\Program Files\\nodejs\\sf.cmd");

  output = "C:\\Users\\me\\AppData\\Roaming\\npm\\sf\r\n";
  assert.equal(whichSf("win32", env), "C:\\Users\\me\\AppData\\Roaming\\npm\\sf");
});

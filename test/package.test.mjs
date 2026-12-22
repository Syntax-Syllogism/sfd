import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("npm package excludes docs/evidence", () => {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npm, ["pack", "--dry-run", "--json"], {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"]
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const start = result.stdout.indexOf("[");
  assert.notEqual(start, -1, `Expected JSON array from npm pack, got: ${result.stdout}`);
  const [{ files }] = JSON.parse(result.stdout.slice(start));
  assert.ok(Array.isArray(files) && files.length > 0, "Expected non-empty packed file list");
  const evidence = files.map(file => file.path).filter(path => path === "docs/evidence" || path.startsWith("docs/evidence/"));
  assert.deepEqual(evidence, []);
});

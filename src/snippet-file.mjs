import { chmodSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { TextDecoder } from "node:util";
import { upsertSnippet } from "./snippet.mjs";
import { UsageError } from "./usage-error.mjs";

/** @param {string} target */
export function inspectTarget(target) {
  const visited = new Set();
  for (;;) {
    if (visited.has(target)) throw new Error("Circular instructions symlink");
    visited.add(target);
    try {
      const stats = lstatSync(target);
      if (stats.isSymbolicLink()) {
        target = resolve(dirname(target), readlinkSync(target));
        continue;
      }
      if (!stats.isFile()) throw new Error("Expected a regular file");
      return { target, mode: stats.mode & 0o7777 };
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      return { target, mode: undefined };
    }
  }
}

/**
 * @param {string} target
 * @param {string} file Display name
 * @param {string} block
 * @param {boolean} [atomic]
 */
export function prepareSnippet(target, file, block, atomic = false) {
  let original;
  let destination = { target, mode: /** @type {number | undefined} */ (undefined) };
  try {
    if (atomic) {
      destination = inspectTarget(target);
      if (destination.mode !== undefined) {
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        original = decoder.decode(readFileSync(destination.target));
      }
    } else {
      try { original = readFileSync(target, "utf8"); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
    }
  } catch (e) {
    throw new UsageError(`Cannot read target file ${target}: ${e.message}`);
  }
  let updated;
  try { updated = upsertSnippet(original ?? "", block, atomic); }
  catch (e) { throw new UsageError(`Malformed sfd block in ${file}: ${e.message}`); }
  return { target, file, original, updated, atomic, destination };
}

/**
 * Atomically replace a resolved regular file destination (preserving mode when present).
 * @param {{ target: string, mode: number | undefined }} destination
 * @param {string | Buffer} data
 */
export function atomicReplace(destination, data) {
  const tempDir = mkdtempSync(join(dirname(destination.target), ".sfd-agents-"));
  try {
    const temp = join(tempDir, "file");
    writeFileSync(temp, data);
    if (destination.mode !== undefined) chmodSync(temp, destination.mode);
    renameSync(temp, destination.target);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** @param {ReturnType<typeof prepareSnippet>} prepared */
export function writeSnippet({ target, file, original, updated, atomic, destination }) {
  if (updated === original) return `${file} already up to date`;
  try {
    if (atomic) {
      atomicReplace(destination, updated);
    } else {
      writeFileSync(target, updated);
    }
  } catch (e) {
    throw new UsageError(`Cannot write target file ${target}: ${e.message}`);
  }
  return `${original === undefined ? "Created" : "Updated"} ${file}`;
}

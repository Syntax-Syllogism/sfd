import { mkdirSync, chmodSync, lstatSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { PIPE_AUTH_FILE, ensureTrustedWindowsNamespace } from "./pipe-auth.mjs";

/** @type {Map<string, string>} */
const cache = new Map();

export class RuntimeDirError extends Error {}

/** Locate runtime metadata for commands that only read it.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 */
export function runtimeDirPath(env = process.env, platform = process.platform) {
  return platform === "win32"
    ? env.SFD_RUNTIME_DIR ?? join(env.LOCALAPPDATA ?? tmpdir(), "sfd")
    : env.SFD_RUNTIME_DIR ?? join(env.XDG_RUNTIME_DIR ?? tmpdir(), `sfd-${process.getuid?.() ?? "user"}`);
}

// Unix socket paths are capped near 108 bytes, so keep the runtime dir short.
/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function runtimeDir(env = process.env, platform = process.platform) {
  const key = JSON.stringify([platform, env.SFD_RUNTIME_DIR ?? null, env.XDG_RUNTIME_DIR ?? null, env.LOCALAPPDATA ?? null]);
  if (cache.has(key)) return /** @type {string} */ (cache.get(key));
  const base = runtimeDirPath(env, platform);
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const st = lstatSync(base);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("is not a directory; remove it");
    if (platform !== "win32") {
      if (process.getuid && st.uid !== process.getuid()) throw new Error(`is owned by uid ${st.uid}; remove it or set SFD_RUNTIME_DIR`);
      chmodSync(base, 0o700);
      if (lstatSync(base).mode & 0o077) throw new Error("is accessible by group or others");
    } else if (process.platform === "win32") {
      ensureTrustedWindowsNamespace(resolve(base));
    }
  } catch (e) {
    throw new RuntimeDirError(`sfd runtime dir ${base}: ${e instanceof Error ? e.message : String(e)}`);
  }
  cache.set(key, base);
  return base;
}

export function resetPathsCache() { cache.clear(); }

// Deterministic legacy Windows pipe name used only to discover/drain pre-upgrade daemons.
// Authenticated Windows daemons listen on a random pipe stored in `sfd.pipe.json`.
/** @param {string} dir */
export function legacyPipePath(dir) {
  const id = createHash("sha256").update(`${userInfo().username}\0${dir.toLowerCase()}`).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\sfd-${id}`;
}

// On POSIX this is the daemon's Unix socket path. On Windows this returns the
// deterministic legacy pipe name used for pre-upgrade migration discovery; the
// active authenticated endpoint is recorded in `sfd.pipe.json`.
/**
 * @param {string} dir
 * @param {NodeJS.Platform} [platform]
 */
export function socketPath(dir, platform = process.platform) {
  if (platform !== "win32") return join(dir, "sfd.sock");
  return legacyPipePath(dir);
}

/** @param {string} socket */
export function isPipe(socket) {
  return socket.startsWith("\\\\.\\pipe\\");
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 */
export function paths(env = process.env, platform = process.platform) {
  const dir = runtimeDir(env, platform);
  const socket = socketPath(dir, platform);
  const legacy = isPipe(socket);
  return {
    dir,
    socket,
    log: join(dir, "sfd.log"),
    pid: join(dir, "sfd.pid"),
    ...(legacy ? { legacySocket: socket, pipeFile: join(dir, PIPE_AUTH_FILE) } : {})
  };
}

import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
  constants as fsConstants
} from "node:fs";
import { dirname, join, posix as posixPath, resolve, win32 as win32Path } from "node:path";

export const PIPE_AUTH_VERSION = 1;
export const PIPE_AUTH_FILE = "sfd.pipe.json";
export const START_LOCK_FILE = "sfd.lock";
export const START_LOCK_TIMEOUT_MS = 10_000;
export const MAX_AUTH_LINE_BYTES = 1024;
export const AUTH_TIMEOUT_MS = 5_000;

const EMPTY_LOCK_STALE_MS = 2_000;
const MAX_RECLAIM_DEPTH = 8;

const SERVER_LABEL = "sfd-pipe-server-v1";
const CLIENT_LABEL = "sfd-pipe-client-v1";
const REQUEST_LABEL = "sfd-pipe-req-v1";
const NONCE_BYTES = 32;
const MAX_ENDPOINT_BYTES = 4096;
const PIPE_NAME_RE = /^\\\\\.\\pipe\\sfd-[0-9a-f]{32}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const SID_RE = /^S-1-[0-9-]+$/;

// Locale-independent well-known SDDL aliases and SIDs allowed alongside the current user.
const ALLOWED_TRUSTEE_SIDS = new Set([
  "SY", "S-1-5-18",     // NT AUTHORITY\SYSTEM
  "BA", "S-1-5-32-544", // BUILTIN\Administrators
  "LA",                  // Local Administrator (built-in Administrator account, in Administrators)
  "OW", "S-1-3-4"       // OWNER RIGHTS
]);
const ALLOWED_OWNER_SIDS = new Set([
  "SY", "S-1-5-18",
  "BA", "S-1-5-32-544",
  "LA"
]);
// Windows system roots (e.g. C:\, C:\Users) are commonly owned by TrustedInstaller.
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const ALLOWED_ANCESTOR_OWNER_SIDS = new Set([...ALLOWED_OWNER_SIDS, TRUSTED_INSTALLER_SID]);
const ALLOWED_ANCESTOR_TRUSTEE_SIDS = new Set([...ALLOWED_TRUSTEE_SIDS, TRUSTED_INSTALLER_SID]);

// NTFS rights that allow replacing, deleting, renaming, or re-ACLing a directory or its children.
const REPLACE_RIGHTS_MASK =
  0x00010000 | // DELETE (SD)
  0x00000040 | // FILE_DELETE_CHILD (DC / DT)
  0x00040000 | // WRITE_DAC (WD)
  0x00080000 | // WRITE_OWNER (WO)
  0x40000000 | // GENERIC_WRITE (GW)
  0x10000000;  // GENERIC_ALL (GA)

/** @type {Record<string, number>} */
const SDDL_RIGHT_MASKS = {
  GA: 0x10000000,
  GW: 0x40000000,
  GR: 0x80000000,
  GX: 0x20000000,
  FA: 0x001F01FF,
  FR: 0x00120089,
  FW: 0x00120116,
  FX: 0x001200A0,
  SD: 0x00010000,
  RC: 0x00020000,
  WD: 0x00040000,
  WO: 0x00080000,
  CC: 0x00000002,
  DC: 0x00000040,
  DT: 0x00000040,
  LC: 0x00000001,
  SW: 0x00000008,
  RP: 0x00000010,
  WP: 0x00000020,
  LO: 0x00000080,
  CR: 0x00000100,
  AD: 0x00000004
};

/**
 * Determine whether an SDDL rights field grants any directory replacement,
 * deletion, or ACL-hijack permission. Fails closed on unrecognized tokens.
 * @param {string} rights
 * @returns {boolean}
 */
function rightsAllowReplace(rights) {
  if (!rights) return true;
  if (/^0x[0-9a-f]+$/i.test(rights)) {
    const mask = Number.parseInt(rights, 16);
    if (!Number.isFinite(mask)) return true;
    return (mask & REPLACE_RIGHTS_MASK) !== 0;
  }
  if (rights.length % 2 !== 0) return true;
  for (let i = 0; i < rights.length; i += 2) {
    const tok = rights.slice(i, i + 2);
    const mask = Object.hasOwn(SDDL_RIGHT_MASKS, tok) ? SDDL_RIGHT_MASKS[tok] : undefined;
    if (mask === undefined) return true;
    if ((mask & REPLACE_RIGHTS_MASK) !== 0) return true;
  }
  return false;
}

/**
 * @param {string} flags
 * @returns {boolean}
 */
function isInheritOnlyAce(flags) {
  for (let i = 0; i + 1 < flags.length; i += 2) {
    if (flags.slice(i, i + 2) === "IO") return true;
  }
  return false;
}

export class AclCommandError extends Error {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AclCommandError";
  }
}

export class PipeAuthError extends Error {
  /**
   * @param {string} message
   * @param {{ cause?: unknown, transient?: boolean }} [options]
   */
  constructor(message, options) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PipeAuthError";
    /** @type {boolean} */
    this.transient = Boolean(options?.transient);
  }
}

/**
 * @typedef {object} PipeEndpoint
 * @property {1} v
 * @property {string} pipe
 * @property {string} secret
 */

/** @returns {string} */
export function randomPipeName() {
  return `\\\\.\\pipe\\sfd-${randomBytes(16).toString("hex")}`;
}

/** @returns {string} */
export function generatePipeSecret() {
  return randomBytes(NONCE_BYTES).toString("hex");
}

/** @returns {string} */
export function generateNonce() {
  return randomBytes(NONCE_BYTES).toString("hex");
}

/**
 * @param {string} secretHex
 * @param {string} label
 * @param {string} clientNonce
 * @param {string} serverNonce
 * @param {string} [payload]
 * @returns {string}
 */
export function computeProof(secretHex, label, clientNonce, serverNonce, payload) {
  const hmac = createHmac("sha256", Buffer.from(secretHex, "hex"));
  hmac.update(label).update("\0").update(clientNonce).update("\0").update(serverNonce);
  if (payload !== undefined) hmac.update("\0").update(payload, "utf8");
  return hmac.digest("hex");
}

/**
 * @param {unknown} a
 * @param {string} b
 * @returns {boolean}
 */
export function safeHexEqual(a, b) {
  if (typeof a !== "string" || !HEX_64_RE.test(a) || !HEX_64_RE.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/**
 * @param {unknown} nonce
 * @returns {nonce is string}
 */
export function isNonce(nonce) {
  return typeof nonce === "string" && HEX_64_RE.test(nonce);
}

/**
 * @param {string} secretHex
 * @param {string} clientNonce
 * @param {string} serverNonce
 */
export function serverProof(secretHex, clientNonce, serverNonce) {
  return computeProof(secretHex, SERVER_LABEL, clientNonce, serverNonce);
}

/**
 * @param {string} secretHex
 * @param {string} clientNonce
 * @param {string} serverNonce
 */
export function clientProof(secretHex, clientNonce, serverNonce) {
  return computeProof(secretHex, CLIENT_LABEL, clientNonce, serverNonce);
}

/**
 * @param {string} secretHex
 * @param {string} clientNonce
 * @param {string} serverNonce
 * @param {string} requestLine
 */
export function requestMac(secretHex, clientNonce, serverNonce, requestLine) {
  return computeProof(secretHex, REQUEST_LABEL, clientNonce, serverNonce, requestLine);
}

/**
 * Parse a `whoami /user /fo csv /nh` response for the current user SID.
 * @param {string} output
 * @returns {string}
 */
export function parseUserSid(output) {
  const quoted = output.match(/"(S-1-[0-9-]+)"/);
  if (quoted) return quoted[1];
  const bare = output.match(/\b(S-1-[0-9-]+)\b/);
  if (bare) return bare[1];
  throw new Error("Could not determine current Windows user SID");
}

/**
 * Extract the first SDDL descriptor line from `icacls <path> /save <file>` output.
 * @param {Buffer | string} raw
 * @returns {string}
 */
export function parseIcaclsSave(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf16le") : raw;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length >= 2 && /^(?:[OG]:[A-Z0-9-]+)*(?:D:|S:)/.test(lines[1])) return lines[1];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^(?:[OG]:[A-Z0-9-]+)*(?:D:|S:)/.test(lines[i])) return lines[i];
  }
  throw new Error("Could not parse ACL output from icacls");
}

/**
 * Parse owner and DACL entries from an SDDL string.
 * @param {string} sddl
 * @returns {{ owner: string | null, hasDacl: boolean, nullDacl: boolean, protected: boolean, malformed: boolean, allowTrustees: string[], allowAces: Array<{ flags: string, rights: string, trustee: string }>, unsupportedAceTypes: string[] }}
 */
function parseSddlDetailed(sddl) {
  if (typeof sddl !== "string" || !sddl.trim()) {
    return { owner: null, hasDacl: false, nullDacl: true, protected: false, malformed: true, allowTrustees: [], allowAces: [], unsupportedAceTypes: [] };
  }
  let pos = 0;
  /** @type {string | null} */
  let owner = null;
  let malformed = false;
  if (sddl.startsWith("O:")) {
    const m = sddl.slice(pos).match(/^O:([A-Z0-9-]+)(?=G:|D:|S:|$)/);
    if (!m) malformed = true;
    else { owner = m[1]; pos += m[0].length; }
  }
  if (!malformed && sddl.slice(pos).startsWith("G:")) {
    const m = sddl.slice(pos).match(/^G:([A-Z0-9-]+)(?=D:|S:|$)/);
    if (!m) malformed = true;
    else pos += m[0].length;
  }
  if (malformed || !sddl.slice(pos).startsWith("D:")) {
    return {
      owner,
      hasDacl: false,
      nullDacl: true,
      protected: false,
      malformed: malformed || (!sddl.slice(pos).startsWith("S:") && pos < sddl.length),
      allowTrustees: [],
      allowAces: [],
      unsupportedAceTypes: []
    };
  }
  pos += 2;
  const rest = sddl.slice(pos);
  if (rest === "NO_ACCESS_CONTROL" || rest.startsWith("NO_ACCESS_CONTROL" + "S:")) {
    return { owner, hasDacl: false, nullDacl: true, protected: false, malformed: false, allowTrustees: [], allowAces: [], unsupportedAceTypes: [] };
  }
  const flagMatch = rest.match(/^([A-Z]*)(?=\(|S:|$)/);
  const flags = flagMatch ? flagMatch[1] : "";
  pos += flags.length;
  if (!/^(?:P|AI|AR)*$/.test(flags)) malformed = true;
  const protectedDacl = flags.includes("P");
  let aceCount = 0;
  /** @type {string[]} */
  const allowTrustees = [];
  /** @type {Array<{ flags: string, rights: string, trustee: string }>} */
  const allowAces = [];
  /** @type {string[]} */
  const unsupportedAceTypes = [];
  while (pos < sddl.length) {
    if (sddl[pos] === "(") {
      const close = sddl.indexOf(")", pos + 1);
      if (close < 0) { malformed = true; break; }
      const inner = sddl.slice(pos + 1, close);
      if (inner.includes("(")) { malformed = true; break; }
      const parts = inner.split(";");
      if (parts.length < 6) {
        malformed = true;
      } else {
        const type = parts[0];
        if (type === "A" || type === "OA") {
          if (parts.length !== 6) malformed = true;
          else {
            allowTrustees.push(parts[5]);
            allowAces.push({ flags: parts[1], rights: parts[2], trustee: parts[5] });
          }
        } else if (type === "D" || type === "OD") {
          if (parts.length !== 6) malformed = true;
        } else {
          unsupportedAceTypes.push(type);
        }
      }
      aceCount++;
      pos = close + 1;
    } else if (sddl.slice(pos).startsWith("S:")) {
      break;
    } else {
      malformed = true;
      break;
    }
  }
  return {
    owner,
    hasDacl: true,
    nullDacl: aceCount === 0,
    protected: protectedDacl,
    malformed,
    allowTrustees,
    allowAces,
    unsupportedAceTypes
  };
}

/**
 * Parse owner and DACL entries from an SDDL string.
 * @param {string} sddl
 * @returns {{ owner: string | null, hasDacl: boolean, nullDacl: boolean, protected: boolean, malformed: boolean, allowTrustees: string[], unsupportedAceTypes: string[] }}
 */
export function parseSddlAcl(sddl) {
  const { allowAces: _allowAces, ...summary } = parseSddlDetailed(sddl);
  return summary;
}

/**
 * Return all ancestor directory paths from filesystem root down to the parent
 * (or including `targetPath` when `includeSelf` is true).
 * @param {string} targetPath
 * @param {{ includeSelf?: boolean }} [options]
 * @returns {string[]}
 */
export function ancestorDirs(targetPath, { includeSelf = false } = {}) {
  const isWin = /^[A-Za-z]:/.test(targetPath) || targetPath.includes("\\");
  const pathMod = isWin ? win32Path : posixPath;
  let cur = pathMod.normalize(targetPath);
  if (!includeSelf) {
    const parent = pathMod.dirname(cur);
    if (parent === cur) return [];
    cur = parent;
  }
  /** @type {string[]} */
  const chain = [];
  for (;;) {
    chain.push(cur);
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  chain.reverse();
  return chain;
}

/**
 * Inspect an ancestor directory's SDDL descriptor for ownership or permissions
 * that would let another local account rename, delete, substitute, or re-ACL
 * a descendant runtime directory.
 * @param {string} sddl
 * @param {string} userSid
 * @returns {{ missingOwner: boolean, unsafeOwner: string | null, missingDacl: boolean, malformed: boolean, unsupportedAceTypes: string[], unsafeTrustees: string[] }}
 */
export function findUnsafeAncestorAclEntries(sddl, userSid) {
  const parsed = parseSddlDetailed(sddl);
  const missingOwner = parsed.owner === null;
  const unsafeOwner = parsed.owner !== null && parsed.owner !== userSid && !ALLOWED_ANCESTOR_OWNER_SIDS.has(parsed.owner)
    ? parsed.owner
    : null;
  const missingDacl = !parsed.hasDacl || parsed.nullDacl;
  const allowedTrustees = new Set([userSid, ...ALLOWED_ANCESTOR_TRUSTEE_SIDS]);
  const unsafeTrustees = [...new Set(
    parsed.allowAces
      .filter(ace => !isInheritOnlyAce(ace.flags) && !allowedTrustees.has(ace.trustee) && rightsAllowReplace(ace.rights))
      .map(ace => ace.trustee)
  )];
  const unsupportedAceTypes = [...new Set(parsed.unsupportedAceTypes)];
  return {
    missingOwner,
    unsafeOwner,
    missingDacl,
    malformed: parsed.malformed,
    unsupportedAceTypes,
    unsafeTrustees
  };
}

/**
 * Inspect an SDDL descriptor and report missing/unsafe owners, invalid DACLs,
 * unsupported ACE types, protection state, and Allow ACE trustees that could
 * expose a path to other local users.
 * @param {string} sddl
 * @param {string} userSid
 * @returns {{ missingOwner: boolean, unsafeOwner: string | null, missingDacl: boolean, malformed: boolean, protected: boolean, unsupportedAceTypes: string[], unsafeTrustees: string[] }}
 */
export function findUnsafeAclEntries(sddl, userSid) {
  const parsed = parseSddlAcl(sddl);
  const missingOwner = parsed.owner === null;
  const unsafeOwner = parsed.owner !== null && parsed.owner !== userSid && !ALLOWED_OWNER_SIDS.has(parsed.owner)
    ? parsed.owner
    : null;
  const missingDacl = !parsed.hasDacl || parsed.nullDacl;
  const allowedTrustees = new Set([userSid, ...ALLOWED_TRUSTEE_SIDS]);
  const unsafeTrustees = [...new Set(parsed.allowTrustees.filter(sid => !allowedTrustees.has(sid)))];
  const unsupportedAceTypes = [...new Set(parsed.unsupportedAceTypes)];
  return {
    missingOwner,
    unsafeOwner,
    missingDacl,
    malformed: parsed.malformed,
    protected: parsed.protected,
    unsupportedAceTypes,
    unsafeTrustees
  };
}

/** @type {string | undefined} */
let cachedUserSid;

/**
 * Windows PowerShell 5.1 inherits PSModulePath from a PowerShell 7 parent (as
 * on GitHub Actions' Windows runner), then loads PowerShell 7's
 * Microsoft.PowerShell.Security and fails. Removing PSModulePath restores the
 * Windows PowerShell default module path.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function windowsPowerShellEnv(env = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "psmodulepath") continue;
    out[key] = value;
  }
  return out;
}

/** @type {Map<string, string>} */
const verifiedFileCache = new Map();

/** @returns {string} */
function currentUserSid() {
  if (cachedUserSid) return cachedUserSid;
  let out;
  try {
    out = execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (e) {
    throw new AclCommandError(e instanceof Error ? e.message : String(e), { cause: e });
  }
  const sid = parseUserSid(out);
  if (!SID_RE.test(sid)) throw new Error(`Invalid Windows user SID: ${sid}`);
  cachedUserSid = sid;
  return sid;
}

/**
 * Query the full Windows security descriptor (Owner + DACL) in locale-independent SDDL form.
 * `icacls /save` omits the owner section, so use `Get-Acl` to read both owner and DACL.
 * @param {string} targetPath
 * @returns {string}
 */
function readWindowsSddl(targetPath) {
  const ps = process.env.SystemRoot
    ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  let out;
  try {
    out = execFileSync(ps, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; $s=(Get-Acl -LiteralPath $env:SFD_ACL_PATH).Sddl; if (-not $s) { throw 'Empty SDDL' }; $s"
    ], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      env: { ...windowsPowerShellEnv(), SFD_ACL_PATH: targetPath },
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
  } catch (e) {
    throw new AclCommandError(e instanceof Error ? e.message : String(e), { cause: e });
  }
  if (!out) throw new Error("Could not read security descriptor from Windows");
  return out;
}

/**
 * @param {string} targetPath
 * @param {boolean} isDir
 * @param {string} userSid
 */
function applyPrivateWindowsAcl(targetPath, isDir, userSid) {
  const perm = isDir ? "(OI)(CI)(F)" : "(F)";
  execFileSync("icacls", [
    targetPath,
    "/inheritance:r",
    "/grant:r", `*S-1-5-18:${perm}`,
    "/grant:r", `*S-1-5-32-544:${perm}`,
    "/grant:r", `*${userSid}:${perm}`
  ], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

/**
 * Inspect reparse-point flags, full SDDL descriptors, and the current user SID
 * for a list of paths in a single PowerShell invocation.
 * @param {string[]} paths
 * @returns {{ userSid: string, entries: Array<{ path: string, sddl: string, isReparse: boolean }> }}
 */
function readWindowsChainAndSid(paths) {
  const ps = process.env.SystemRoot
    ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  const script = [
    "$ErrorActionPreference='Stop'",
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "if (-not $sid) { throw 'Empty user SID' }",
    "$paths = ConvertFrom-Json $env:SFD_ACL_PATHS",
    "$res = @()",
    "foreach ($p in $paths) {",
    "  $item = Get-Item -LiteralPath $p -Force",
    "  $isReparse = (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)",
    "  $s = (Get-Acl -LiteralPath $p).Sddl",
    "  if (-not $s) { throw \"Empty SDDL for $p\" }",
    "  $res += [PSCustomObject]@{ path = $p; sddl = $s; isReparse = [bool]$isReparse }",
    "}",
    "ConvertTo-Json -InputObject ([PSCustomObject]@{ userSid = $sid; entries = @($res) }) -Depth 3 -Compress"
  ].join("; ");
  const out = execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    env: { ...windowsPowerShellEnv(), SFD_ACL_PATHS: JSON.stringify(paths) },
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
  const parsed = JSON.parse(out);
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : parsed?.entries ? [parsed.entries] : [];
  return { userSid: parsed?.userSid, entries };
}

/**
 * @typedef {object} AclOps
 * @property {() => string} getUserSid
 * @property {(path: string) => string} readSddl
 * @property {(path: string, isDir: boolean, userSid: string) => void} applyAcl
 * @property {(paths: string[]) => Array<{ path: string, sddl: string, isReparse: boolean }>} [readChainInfo]
 * @property {(paths: string[]) => { userSid: string, entries: Array<{ path: string, sddl: string, isReparse: boolean }> }} [readChainAndSid]
 */

/** @type {AclOps} */
const defaultAclOps = {
  getUserSid: currentUserSid,
  readSddl: readWindowsSddl,
  applyAcl: applyPrivateWindowsAcl,
  readChainAndSid: readWindowsChainAndSid
};

/**
 * Verify that the entire ancestor chain of a Windows runtime directory is free
 * of reparse points and cannot be replaced, deleted, or re-ACL'd by another
 * non-admin account, then verify/tighten the leaf directory itself.
 * Ancestor directories are never modified automatically.
 * @param {string} targetDir
 * @param {{ ops?: AclOps }} [options]
 */
export function ensureTrustedWindowsNamespace(targetDir, { ops = defaultAclOps } = {}) {
  const fullPath = /^[A-Za-z]:/.test(targetDir) || targetDir.includes("\\")
    ? win32Path.normalize(targetDir)
    : resolve(targetDir);
  const chain = ancestorDirs(fullPath, { includeSelf: true });
  /** @type {string} */
  let userSid;
  /** @type {Array<{ path: string, sddl: string, isReparse: boolean }>} */
  let entries;
  if (ops.readChainAndSid) {
    const info = ops.readChainAndSid(chain);
    if (typeof info?.userSid !== "string" || !SID_RE.test(info.userSid)) {
      throw new Error("Could not determine current Windows user SID");
    }
    userSid = info.userSid;
    if (ops === defaultAclOps) cachedUserSid = userSid;
    entries = info.entries;
  } else {
    userSid = ops.getUserSid();
    entries = ops.readChainInfo
      ? ops.readChainInfo(chain)
      : readWindowsChainAndSid(chain).entries;
  }
  if (!Array.isArray(entries) || entries.length !== chain.length) {
    throw new Error("could not inspect full ancestor chain; set SFD_RUNTIME_DIR to a private user-owned directory");
  }
  const byPath = new Map(entries.map(e => [e.path, e]));
  for (let i = 0; i < chain.length; i++) {
    const dir = chain[i];
    const entry = byPath.get(dir) ?? entries[i];
    if (!entry) throw new Error(`could not inspect directory ${dir}`);
    if (entry.isReparse) {
      throw new Error(`ancestor ${dir} is a symbolic link or reparse point; set SFD_RUNTIME_DIR to a private user-owned directory`);
    }
    if (i < chain.length - 1) {
      const issues = findUnsafeAncestorAclEntries(entry.sddl, userSid);
      if (issues.missingOwner) {
        throw new Error(`ancestor ${dir} has no recognizable owner; set SFD_RUNTIME_DIR to a private user-owned directory`);
      }
      if (issues.unsafeOwner) {
        throw new Error(`ancestor ${dir} is owned by ${issues.unsafeOwner}; set SFD_RUNTIME_DIR to a private user-owned directory`);
      }
      if (issues.malformed) {
        throw new Error(`ancestor ${dir} has a malformed security descriptor; set SFD_RUNTIME_DIR to a private user-owned directory`);
      }
      if (issues.missingDacl) {
        throw new Error(`ancestor ${dir} has a missing or null DACL; set SFD_RUNTIME_DIR to a private user-owned directory`);
      }
      if (issues.unsupportedAceTypes.length > 0) {
        throw new Error(`ancestor ${dir} has unsupported ACE types (${issues.unsupportedAceTypes.join(", ")}); set SFD_RUNTIME_DIR to a private user-owned directory`);
      }
      if (issues.unsafeTrustees.length > 0) {
        throw new Error(`ancestor ${dir} allows replacement or ACL changes by other principals (${issues.unsafeTrustees.join(", ")}); set SFD_RUNTIME_DIR to a private user-owned directory`);
      }
    } else {
      // Reuse the leaf SDDL we already fetched unless tightening is required.
      /** @type {string | undefined} */
      let leafSddl = entry.sddl;
      ensurePrivateWindowsAcl(dir, {
        isDir: true,
        ops: {
          getUserSid: () => userSid,
          readSddl: p => {
            if (leafSddl !== undefined) {
              const s = leafSddl;
              leafSddl = undefined;
              return s;
            }
            return ops.readSddl(p);
          },
          applyAcl: ops.applyAcl
        }
      });
    }
  }
}

/**
 * Tighten (if needed) and verify that a Windows file or directory is owned by an
 * allowed principal and has a valid DACL granting access only to the current user,
 * SYSTEM, and Administrators. Fails closed on missing/unrecognized owner, missing
 * or null DACL, malformed descriptors, unsupported ACE types, or unprotected file DACLs.
 * @param {string} targetPath
 * @param {{ isDir?: boolean, ops?: AclOps, tighten?: boolean, requireProtected?: boolean }} [options]
 */
export function ensurePrivateWindowsAcl(targetPath, { isDir = false, ops = defaultAclOps, tighten = true, requireProtected = !isDir } = {}) {
  const userSid = ops.getUserSid();
  /** @param {ReturnType<typeof findUnsafeAclEntries>} issues */
  const assertOwner = issues => {
    if (issues.missingOwner) {
      throw new Error("has no recognizable owner; remove it or set SFD_RUNTIME_DIR");
    }
    if (issues.unsafeOwner) {
      throw new Error(`is owned by ${issues.unsafeOwner}; remove it or set SFD_RUNTIME_DIR`);
    }
  };
  /** @param {ReturnType<typeof findUnsafeAclEntries>} issues */
  const needsTighten = issues =>
    issues.malformed ||
    issues.missingDacl ||
    issues.unsupportedAceTypes.length > 0 ||
    issues.unsafeTrustees.length > 0 ||
    (requireProtected && !issues.protected);

  let sddl = ops.readSddl(targetPath);
  let issues = findUnsafeAclEntries(sddl, userSid);
  assertOwner(issues);
  if (needsTighten(issues) && tighten) {
    ops.applyAcl(targetPath, isDir, userSid);
    sddl = ops.readSddl(targetPath);
    issues = findUnsafeAclEntries(sddl, userSid);
    assertOwner(issues);
  }
  if (issues.malformed) {
    throw new Error("has a malformed security descriptor; restrict its ACL or set SFD_RUNTIME_DIR");
  }
  if (issues.missingDacl) {
    throw new Error("has a missing or null DACL; restrict its ACL or set SFD_RUNTIME_DIR");
  }
  if (issues.unsupportedAceTypes.length > 0) {
    throw new Error(`has unsupported ACE types (${issues.unsupportedAceTypes.join(", ")}); restrict its ACL or set SFD_RUNTIME_DIR`);
  }
  if (issues.unsafeTrustees.length > 0) {
    throw new Error(`grants access to other principals (${issues.unsafeTrustees.join(", ")}); restrict its ACL or set SFD_RUNTIME_DIR`);
  }
  if (requireProtected && !issues.protected) {
    throw new Error("does not have a protected DACL; restrict its ACL or set SFD_RUNTIME_DIR");
  }
}

/**
 * Reset internal caches (for tests).
 */
export function resetPipeAuthCache() {
  cachedUserSid = undefined;
  verifiedFileCache.clear();
}

/**
 * Read and validate the daemon pipe endpoint file while holding a single open
 * file descriptor so ACL verification and reading observe the same file object.
 * Throws `ENOENT` when the file does not exist so callers can auto-start.
 * @param {string} pipeFile
 * @param {{ allowUnix?: boolean, checkAcl?: boolean, aclOps?: AclOps }} [options]
 * @returns {PipeEndpoint}
 */
export function readPipeEndpoint(pipeFile, { allowUnix = false, checkAcl = process.platform === "win32", aclOps } = {}) {
  /** @type {number | undefined} */
  let fd;
  /** @type {string} */
  let text;
  try {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    /** @type {import("node:fs").BigIntStats | undefined} */
    let preStat;
    if (!noFollow) {
      preStat = lstatSync(pipeFile, { bigint: true });
      if (preStat.isSymbolicLink() || !preStat.isFile()) {
        throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: is not a regular file`);
      }
    }
    try {
      fd = openSync(pipeFile, fsConstants.O_RDONLY | noFollow);
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e)?.code === "ELOOP") {
        throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: is not a regular file`);
      }
      throw e;
    }
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: is not a regular file`);
    }
    if (preStat && (st.dev !== preStat.dev || st.ino !== preStat.ino)) {
      throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: file changed while opening`);
    }
    if (st.size > BigInt(MAX_ENDPOINT_BYTES)) {
      throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: file is unexpectedly large`);
    }
    if (checkAcl) {
      const cacheKey = `${pipeFile}\0${st.dev}\0${st.ino}\0${st.ctimeMs}\0${st.size}`;
      if (verifiedFileCache.get(pipeFile) !== cacheKey) {
        const before = lstatSync(pipeFile, { bigint: true });
        if (before.isSymbolicLink() || !before.isFile() || before.dev !== st.dev || before.ino !== st.ino) {
          throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: file identity changed before ACL check`);
        }
        try {
          ensurePrivateWindowsAcl(pipeFile, { isDir: false, ops: aclOps, tighten: false });
        } catch (e) {
          throw new PipeAuthError(
            `sfd pipe endpoint ${pipeFile}: ${e instanceof Error ? e.message : String(e)}`,
            { cause: e, transient: e instanceof AclCommandError }
          );
        }
        const after = lstatSync(pipeFile, { bigint: true });
        if (after.isSymbolicLink() || !after.isFile() || after.dev !== st.dev || after.ino !== st.ino) {
          throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: file identity changed during ACL check`);
        }
        verifiedFileCache.set(pipeFile, cacheKey);
      }
    }
    text = readFileSync(fd, "utf8");
    if (Buffer.byteLength(text, "utf8") > MAX_ENDPOINT_BYTES) {
      throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: file is unexpectedly large`);
    }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: invalid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: malformed endpoint descriptor`);
  }
  const obj = /** @type {{ v?: unknown, pipe?: unknown, secret?: unknown }} */ (parsed);
  if (obj.v !== PIPE_AUTH_VERSION) {
    throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: unsupported version`);
  }
  const validPipe = typeof obj.pipe === "string" && (PIPE_NAME_RE.test(obj.pipe) || (allowUnix && !obj.pipe.startsWith("\\\\")));
  if (!validPipe) {
    throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: invalid pipe path`);
  }
  if (typeof obj.secret !== "string" || !HEX_64_RE.test(obj.secret)) {
    throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: invalid secret`);
  }
  return { v: PIPE_AUTH_VERSION, pipe: /** @type {string} */ (obj.pipe), secret: obj.secret };
}

/**
 * Atomically write a new pipe endpoint file while keeping the newly created
 * file descriptor open across ACL application/verification and secret writing,
 * verifying file identity before and after ACL checks and before rename.
 * @param {string} pipeFile
 * @param {PipeEndpoint} endpoint
 * @param {{ dir?: string, restrictAcl?: boolean, aclOps?: AclOps }} [options]
 */
export function writePipeEndpoint(pipeFile, endpoint, { dir, restrictAcl = process.platform === "win32", aclOps } = {}) {
  const parent = dir ?? dirname(pipeFile);
  const tmp = join(parent, `.sfd.pipe.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  /** @type {number | undefined} */
  let fd;
  /** @type {import("node:fs").BigIntStats | undefined} */
  let createdStat;
  const assertIdentity = (/** @type {string} */ stage) => {
    if (!createdStat) throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: missing file identity`);
    const cur = lstatSync(tmp, { bigint: true });
    if (cur.isSymbolicLink() || !cur.isFile() || cur.dev !== createdStat.dev || cur.ino !== createdStat.ino) {
      throw new PipeAuthError(`sfd pipe endpoint ${pipeFile}: temp file identity changed ${stage}`);
    }
  };
  try {
    fd = openSync(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR, 0o600);
    createdStat = fstatSync(fd, { bigint: true });
    if (restrictAcl) {
      assertIdentity("before ACL check");
      // The temp file was just created exclusively by this process: apply the
      // protected user-only ACL once, then verify the final SDDL once while the
      // file is still empty and held open.
      const ops = aclOps ?? defaultAclOps;
      const userSid = ops.getUserSid();
      ops.applyAcl(tmp, false, userSid);
      ensurePrivateWindowsAcl(tmp, {
        isDir: false,
        ops: { ...ops, getUserSid: () => userSid },
        tighten: false
      });
      assertIdentity("during ACL check");
    }
    const payload = Buffer.from(JSON.stringify(endpoint), "utf8");
    // Write directly into the same open file descriptor created above.
    ftruncateSync(fd, 0);
    writeSync(fd, payload, 0, payload.length, 0);
    closeSync(fd);
    fd = undefined;
    assertIdentity("before rename");
    renameSync(tmp, pipeFile);
    verifiedFileCache.delete(pipeFile);
  } catch (e) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try {
      if (createdStat) {
        const cur = lstatSync(tmp, { bigint: true });
        if (!cur.isSymbolicLink() && cur.dev === createdStat.dev && cur.ino === createdStat.ino) {
          unlinkSync(tmp);
        }
      }
    } catch {}
    throw e;
  }
}

/** @typedef {{ dev: bigint, ino: bigint, mtimeMs: number, raw: string, parsed: { pid?: unknown, token?: unknown, startedAt?: unknown } | null }} LockRecord */
/** @typedef {{ isHeld: () => boolean, release: () => void }} LockHandle */

/**
 * Return the per-runtime-dir start lock path associated with `pipeFile`.
 * @param {string} pipeFile
 * @returns {string}
 */
export function startLockPath(pipeFile) {
  return join(dirname(pipeFile), START_LOCK_FILE);
}

/** @param {number} pid */
function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return /** @type {NodeJS.ErrnoException} */ (e)?.code === "EPERM"; }
}

/**
 * Compute a stable key identifying one specific lock file instance.
 * Combines device/inode with the raw file digest to avoid ABA collisions.
 * @param {LockRecord} rec
 * @returns {string}
 */
function lockClaimKey(rec) {
  return createHash("sha256")
    .update(String(rec.dev))
    .update(":")
    .update(String(rec.ino))
    .update(":")
    .update(rec.raw)
    .digest("hex")
    .slice(0, 32);
}

/**
 * @param {string} lockPath
 * @returns {LockRecord | { transient: true } | null}
 */
function readLockRecord(lockPath) {
  /** @type {number | undefined} */
  let fd;
  try {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    /** @type {import("node:fs").BigIntStats | undefined} */
    let preStat;
    if (!noFollow) {
      preStat = lstatSync(lockPath, { bigint: true });
      if (preStat.isSymbolicLink() || !preStat.isFile()) {
        throw new Error(`sfd start lock ${lockPath}: is not a regular file`);
      }
    }
    fd = openSync(lockPath, fsConstants.O_RDONLY | noFollow);
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new Error(`sfd start lock ${lockPath}: is not a regular file`);
    }
    if (preStat && (st.dev !== preStat.dev || st.ino !== preStat.ino)) {
      return { transient: true };
    }
    const raw = readFileSync(fd, "utf8");
    /** @type {{ pid?: unknown, token?: unknown, startedAt?: unknown } | null} */
    let parsed = null;
    try {
      const val = JSON.parse(raw);
      if (val !== null && typeof val === "object" && !Array.isArray(val)) parsed = val;
    } catch {}
    return { dev: st.dev, ino: st.ino, mtimeMs: Number(st.mtimeMs), raw, parsed };
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e)?.code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new Error(`sfd start lock ${lockPath}: is not a regular file`);
    if (code === "EPERM" || code === "EBUSY" || code === "EACCES") return { transient: true };
    throw e;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * Only dead-owner locks or old corrupt/empty files are stale.
 * A lock held by a living process is never broken based on age.
 * @param {LockRecord} rec
 * @returns {boolean}
 */
function isStaleLock(rec) {
  const pid = rec.parsed?.pid;
  const startedAt = rec.parsed?.startedAt;
  if (typeof pid === "number" && typeof startedAt === "number") {
    return !isPidAlive(pid);
  }
  return Date.now() - rec.mtimeMs > EMPTY_LOCK_STALE_MS;
}

/**
 * Atomically publish a fully populated lock file via temp file + hard link.
 * Ensures the lock file is never observed empty or partially written.
 * @param {string} lockPath
 * @param {Buffer} payload
 * @returns {boolean}
 */
function tryCreateLockFile(lockPath, payload) {
  const tmp = `${lockPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  /** @type {number | undefined} */
  let fd;
  try {
    fd = openSync(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    writeSync(fd, payload, 0, payload.length, 0);
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(tmp, lockPath);
      return true;
    } catch (e) {
      const code = /** @type {NodeJS.ErrnoException} */ (e)?.code;
      if (code === "EEXIST" || code === "EPERM" || code === "EBUSY" || code === "EACCES") return false;
      throw e;
    }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmp); } catch {}
  }
}

/**
 * @param {string} lockPath
 * @param {string} token
 * @returns {LockHandle}
 */
function makeLockHandle(lockPath, token) {
  return {
    isHeld: () => {
      const current = readLockRecord(lockPath);
      return !!current && !("transient" in current) && current.parsed?.token === token;
    },
    release: () => {
      try {
        const current = readLockRecord(lockPath);
        if (current && !("transient" in current) && current.parsed?.token === token) {
          unlinkSync(lockPath);
        }
      } catch {}
    }
  };
}

/**
 * Try once to acquire `sfd.lock` synchronously without waiting or reclaiming stale locks.
 * Returns `null` if the lock is currently held or occupied by a stale lock file.
 * @param {string} lockPath
 * @returns {LockHandle | null}
 */
export function tryAcquireStartLock(lockPath) {
  const token = randomBytes(16).toString("hex");
  const payload = Buffer.from(JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), "utf8");
  if (!tryCreateLockFile(lockPath, payload)) return null;
  return makeLockHandle(lockPath, token);
}

/**
 * Acquire an atomic lock file with serialized, token-keyed stale recovery.
 * Two contenders seeing the same dead lock must first win its unique
 * `<claimBase>.reclaim.<claimKey>` claim before unlinking, preventing one
 * contender from deleting a successor's newly acquired lock.
 * @param {string} lockPath
 * @param {number} [timeoutMs]
 * @param {number} [depth]
 * @param {string} [claimBase]
 * @returns {Promise<LockHandle>}
 */
export async function acquireStartLock(lockPath, timeoutMs = START_LOCK_TIMEOUT_MS, depth = 0, claimBase = lockPath) {
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + timeoutMs;
  const payload = Buffer.from(JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), "utf8");
  for (;;) {
    if (tryCreateLockFile(lockPath, payload)) {
      return makeLockHandle(lockPath, token);
    }
    const rec = readLockRecord(lockPath);
    if (rec && !("transient" in rec) && isStaleLock(rec) && depth < MAX_RECLAIM_DEPTH) {
      const claimKey = lockClaimKey(rec);
      const claimPath = `${claimBase}.reclaim.${claimKey}`;
      /** @type {LockHandle | undefined} */
      let claim;
      try {
        claim = await acquireStartLock(claimPath, Math.max(25, deadline - Date.now()), depth + 1, claimBase);
        const current = readLockRecord(lockPath);
        if (current && !("transient" in current) && lockClaimKey(current) === claimKey && isStaleLock(current)) {
          try { unlinkSync(lockPath); } catch (e) {
            const code = /** @type {NodeJS.ErrnoException} */ (e)?.code;
            if (code !== "ENOENT" && code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw e;
          }
        }
        continue;
      } catch (e) {
        if (/** @type {NodeJS.ErrnoException} */ (e)?.code !== "ELOCKTIMEOUT") throw e;
      } finally {
        claim?.release();
      }
    }
    if (Date.now() >= deadline) {
      const err = /** @type {NodeJS.ErrnoException} */ (new Error(`Timed out waiting for sfd start lock ${lockPath}`));
      err.code = "ELOCKTIMEOUT";
      throw err;
    }
    await new Promise(r => setTimeout(r, 25));
  }
}

/**
 * Open `pipeFile` without following symlinks and return its `(dev, ino)` if its
 * JSON descriptor names `expectedPipe`.
 * @param {string} pipeFile
 * @param {string} expectedPipe
 * @returns {{ dev: bigint, ino: bigint } | null}
 */
function matchPipeEndpoint(pipeFile, expectedPipe) {
  /** @type {number | undefined} */
  let fd;
  try {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    /** @type {import("node:fs").BigIntStats | undefined} */
    let preStat;
    if (!noFollow) {
      preStat = lstatSync(pipeFile, { bigint: true });
      if (preStat.isSymbolicLink() || !preStat.isFile()) return null;
    }
    fd = openSync(pipeFile, fsConstants.O_RDONLY | noFollow);
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) return null;
    if (preStat && (st.dev !== preStat.dev || st.ino !== preStat.ino)) return null;
    if (st.size > BigInt(MAX_ENDPOINT_BYTES)) return null;
    const text = readFileSync(fd, "utf8");
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.pipe !== expectedPipe) return null;
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * Unlink `pipeFile` only if its current file identity still matches `expected`.
 * @param {string} pipeFile
 * @param {{ dev: bigint, ino: bigint }} expected
 * @returns {boolean}
 */
function unlinkMatchedEndpoint(pipeFile, expected) {
  try {
    const cur = lstatSync(pipeFile, { bigint: true });
    if (cur.isSymbolicLink() || !cur.isFile() || cur.dev !== expected.dev || cur.ino !== expected.ino) return false;
    unlinkSync(pipeFile);
    verifiedFileCache.delete(pipeFile);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the endpoint file only if it still names this daemon's pipe,
 * serialized against endpoint publication via `sfd.lock`.
 * When `lock` is omitted and another process holds `sfd.lock`, returns `false`
 * without unlinking so a live successor's endpoint cannot be deleted.
 * @param {string} pipeFile
 * @param {string} expectedPipe
 * @param {{ lock?: LockHandle, onBeforeUnlink?: () => void }} [options]
 * @returns {boolean}
 */
export function removePipeEndpoint(pipeFile, expectedPipe, { lock, onBeforeUnlink } = {}) {
  const ownedLock = lock ? null : tryAcquireStartLock(startLockPath(pipeFile));
  const activeLock = lock ?? ownedLock;
  if (!activeLock || !activeLock.isHeld()) return false;
  try {
    const matched = matchPipeEndpoint(pipeFile, expectedPipe);
    if (!matched) return false;
    onBeforeUnlink?.();
    if (!activeLock.isHeld()) return false;
    return unlinkMatchedEndpoint(pipeFile, matched);
  } finally {
    ownedLock?.release();
  }
}

/**
 * Remove the endpoint file only if it still names this daemon's pipe, waiting
 * for `sfd.lock` (including stale-lock recovery) so cleanup is strictly
 * serialized with `startServer()` publication.
 * @param {string} pipeFile
 * @param {string} expectedPipe
 * @param {{ lockTimeoutMs?: number, onBeforeUnlink?: () => void | Promise<void> }} [options]
 * @returns {Promise<boolean>}
 */
export async function removePipeEndpointAsync(pipeFile, expectedPipe, { lockTimeoutMs = START_LOCK_TIMEOUT_MS, onBeforeUnlink } = {}) {
  /** @type {LockHandle | undefined} */
  let lock;
  try {
    lock = await acquireStartLock(startLockPath(pipeFile), lockTimeoutMs);
    if (!lock.isHeld()) return false;
    const matched = matchPipeEndpoint(pipeFile, expectedPipe);
    if (!matched) return false;
    await onBeforeUnlink?.();
    if (!lock.isHeld()) return false;
    return unlinkMatchedEndpoint(pipeFile, matched);
  } catch {
    return false;
  } finally {
    lock?.release();
  }
}

/**
 * Verify a server hello message from the pipe challenge-response handshake.
 * @param {string} line
 * @param {string} secretHex
 * @param {string} clientNonce
 * @returns {string} The verified `serverNonce`.
 */
export function verifyServerHello(line, secretHex, clientNonce) {
  /** @type {unknown} */
  let msg;
  try { msg = JSON.parse(line); } catch { throw new PipeAuthError("sfd pipe authentication failed: invalid server challenge"); }
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
    throw new PipeAuthError("sfd pipe authentication failed: malformed server challenge");
  }
  const obj = /** @type {{ auth?: unknown, serverNonce?: unknown, serverProof?: unknown }} */ (msg);
  if (obj.auth !== PIPE_AUTH_VERSION || !isNonce(obj.serverNonce)) {
    throw new PipeAuthError("sfd pipe authentication failed: invalid server challenge");
  }
  const expected = serverProof(secretHex, clientNonce, obj.serverNonce);
  if (!safeHexEqual(obj.serverProof, expected)) {
    throw new PipeAuthError("sfd pipe authentication failed: server proof invalid");
  }
  return obj.serverNonce;
}

/**
 * Verify a client hello line on the server side.
 * @param {string} line
 * @returns {string | null} The validated `clientNonce`, or `null` if invalid.
 */
export function parseClientHello(line) {
  /** @type {unknown} */
  let msg;
  try { msg = JSON.parse(line); } catch { return null; }
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return null;
  const obj = /** @type {{ auth?: unknown, clientNonce?: unknown }} */ (msg);
  if (obj.auth !== PIPE_AUTH_VERSION || !isNonce(obj.clientNonce)) return null;
  return obj.clientNonce;
}

/**
 * Verify a client proof line on the server side.
 * @param {string} line
 * @param {string} secretHex
 * @param {string} clientNonce
 * @param {string} serverNonce
 * @returns {{ reqMac: string } | null} The expected request MAC if client proof is valid, else `null`.
 */
export function verifyClientProof(line, secretHex, clientNonce, serverNonce) {
  /** @type {unknown} */
  let msg;
  try { msg = JSON.parse(line); } catch { return null; }
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return null;
  const obj = /** @type {{ auth?: unknown, clientProof?: unknown, reqMac?: unknown }} */ (msg);
  if (obj.auth !== PIPE_AUTH_VERSION) return null;
  if (!safeHexEqual(obj.clientProof, clientProof(secretHex, clientNonce, serverNonce))) return null;
  if (typeof obj.reqMac !== "string" || !HEX_64_RE.test(obj.reqMac)) return null;
  return { reqMac: obj.reqMac };
}

/**
 * Build the client hello JSON line.
 * @param {string} clientNonce
 * @returns {string}
 */
export function formatClientHello(clientNonce) {
  return JSON.stringify({ auth: PIPE_AUTH_VERSION, clientNonce }) + "\n";
}

/**
 * Build the server challenge + proof JSON line.
 * @param {string} secretHex
 * @param {string} clientNonce
 * @param {string} serverNonce
 * @returns {string}
 */
export function formatServerHello(secretHex, clientNonce, serverNonce) {
  return JSON.stringify({
    auth: PIPE_AUTH_VERSION,
    serverNonce,
    serverProof: serverProof(secretHex, clientNonce, serverNonce)
  }) + "\n";
}

/**
 * Build the client proof + request MAC JSON line.
 * @param {string} secretHex
 * @param {string} clientNonce
 * @param {string} serverNonce
 * @param {string} requestLine
 * @returns {string}
 */
export function formatClientProof(secretHex, clientNonce, serverNonce, requestLine) {
  return JSON.stringify({
    auth: PIPE_AUTH_VERSION,
    clientProof: clientProof(secretHex, clientNonce, serverNonce),
    reqMac: requestMac(secretHex, clientNonce, serverNonce, requestLine)
  }) + "\n";
}

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_AUTH_LINE_BYTES,
  PIPE_AUTH_FILE,
  PIPE_AUTH_VERSION,
  PipeAuthError,
  acquireStartLock,
  ancestorDirs,
  clientProof,
  ensurePrivateWindowsAcl,
  ensureTrustedWindowsNamespace,
  findUnsafeAclEntries,
  findUnsafeAncestorAclEntries,
  formatClientHello,
  formatClientProof,
  generateNonce,
  generatePipeSecret,
  parseClientHello,
  parseIcaclsSave,
  parseSddlAcl,
  parseUserSid,
  randomPipeName,
  readPipeEndpoint,
  removePipeEndpoint,
  removePipeEndpointAsync,
  requestMac,
  resetPipeAuthCache,
  safeHexEqual,
  serverProof,
  startLockPath,
  verifyClientProof,
  verifyServerHello,
  windowsPowerShellEnv,
  writePipeEndpoint
} from "../src/pipe-auth.mjs";
import { AlreadyRunning, startServer } from "../src/server.mjs";
import { paths, socketPath } from "../src/paths.mjs";

const USER_SID = "S-1-5-21-111111111-222222222-333333333-1001";
const OTHER_SID = "S-1-5-21-111111111-222222222-333333333-1002";

function tempDir(t, prefix = "sfd-pipe-auth-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    resetPipeAuthCache();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function authSend(target, secret, req, { splitChunks = false, tamperRequest = false, wrongClientProof = false } = {}) {
  return new Promise((resolve, reject) => {
    const clientNonce = generateNonce();
    const conn = net.connect(target);
    conn.setEncoding("utf8");
    let buf = "";
    let phase = "challenge";
    let closedWithoutReply = false;
    conn.once("connect", () => {
      const hello = formatClientHello(clientNonce);
      if (splitChunks) {
        conn.write(hello.slice(0, 12));
        setTimeout(() => conn.write(hello.slice(12)), 10);
      } else {
        conn.write(hello);
      }
    });
    conn.on("data", chunk => {
      buf += chunk;
      if (phase === "challenge") {
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let serverNonce;
        try {
          serverNonce = verifyServerHello(line, secret, clientNonce);
        } catch (e) {
          conn.destroy();
          reject(e);
          return;
        }
        const requestLine = JSON.stringify(req);
        const sentLine = tamperRequest ? JSON.stringify({ ...req, tampered: true }) : requestLine;
        const proofLine = wrongClientProof
          ? JSON.stringify({ auth: PIPE_AUTH_VERSION, clientProof: "0".repeat(64), reqMac: requestMac(secret, clientNonce, serverNonce, requestLine) }) + "\n"
          : formatClientProof(secret, clientNonce, serverNonce, requestLine);
        conn.write(proofLine + sentLine + "\n");
        phase = "response";
      }
    });
    conn.on("end", () => {
      if (!buf.trim()) {
        closedWithoutReply = true;
        resolve({ closed: closedWithoutReply });
        return;
      }
      resolve(JSON.parse(buf));
    });
    conn.on("close", () => {
      if (phase === "response" && !buf.trim()) resolve({ closed: true });
    });
    conn.on("error", reject);
  });
}

test("HMAC proofs use domain separation and constant-time hex checks", () => {
  const secret = generatePipeSecret();
  const cNonce = generateNonce();
  const sNonce = generateNonce();
  const sp = serverProof(secret, cNonce, sNonce);
  const cp = clientProof(secret, cNonce, sNonce);
  const rm = requestMac(secret, cNonce, sNonce, '{"op":"ping","v":"1"}');

  assert.notEqual(sp, cp);
  assert.notEqual(sp, rm);
  assert.notEqual(cp, rm);
  assert.equal(safeHexEqual(sp, sp), true);
  assert.equal(safeHexEqual(sp.toUpperCase(), sp), false);
  assert.equal(safeHexEqual(sp.slice(0, -1), sp), false);
  assert.equal(safeHexEqual("z".repeat(64), sp), false);
  assert.equal(safeHexEqual(null, sp), false);
});

test("handshake message validators reject malformed inputs", () => {
  const secret = generatePipeSecret();
  const cNonce = generateNonce();
  const sNonce = generateNonce();

  assert.equal(parseClientHello(JSON.stringify({ auth: 1, clientNonce: cNonce })), cNonce);
  assert.equal(parseClientHello(JSON.stringify({ auth: 2, clientNonce: cNonce })), null);
  assert.equal(parseClientHello(JSON.stringify({ auth: 1, clientNonce: "short" })), null);
  assert.equal(parseClientHello("[]"), null);
  assert.equal(parseClientHello("{"), null);

  assert.throws(() => verifyServerHello("not-json", secret, cNonce), PipeAuthError);
  assert.throws(() => verifyServerHello(JSON.stringify({ auth: 1, serverNonce: sNonce, serverProof: "a".repeat(64) }), secret, cNonce), PipeAuthError);

  assert.equal(verifyClientProof(JSON.stringify({ auth: 1, clientProof: serverProof(secret, cNonce, sNonce), reqMac: "b".repeat(64) }), secret, cNonce, sNonce), null);
  assert.equal(verifyClientProof(JSON.stringify({ auth: 1, clientProof: clientProof(secret, cNonce, sNonce), reqMac: "bad" }), secret, cNonce, sNonce), null);
});

test("randomPipeName produces unique 128-bit Windows pipe names", () => {
  const a = randomPipeName();
  const b = randomPipeName();
  assert.match(a, /^\\\\\.\\pipe\\sfd-[0-9a-f]{32}$/);
  assert.match(b, /^\\\\\.\\pipe\\sfd-[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

test("Windows SDDL and whoami parsers handle locale-independent SIDs and fail closed", () => {
  assert.equal(parseUserSid('"DOM\\alice","S-1-5-21-111111111-222222222-333333333-1001"\r\n'), USER_SID);
  assert.equal(parseUserSid('S-1-5-21-999-888-777-1005'), "S-1-5-21-999-888-777-1005");
  assert.throws(() => parseUserSid("no sid here"), /SID/);

  const rawSave = Buffer.from(`\uFEFFsfd\r\nO:${USER_SID}D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})\r\n`, "utf16le");
  const sddl = parseIcaclsSave(rawSave);
  const parsed = parseSddlAcl(sddl);
  assert.equal(parsed.owner, USER_SID);
  assert.equal(parsed.hasDacl, true);
  assert.equal(parsed.nullDacl, false);
  assert.equal(parsed.protected, true);
  assert.equal(parsed.malformed, false);
  assert.deepEqual(parsed.allowTrustees, ["SY", "BA", USER_SID]);
  assert.deepEqual(parsed.unsupportedAceTypes, []);
  assert.deepEqual(findUnsafeAclEntries(sddl, USER_SID), {
    missingOwner: false,
    unsafeOwner: null,
    missingDacl: false,
    malformed: false,
    protected: true,
    unsupportedAceTypes: [],
    unsafeTrustees: []
  });

  // Actual `icacls /save` output contains DACL only (no O: owner section) and must fail closed.
  const daclOnlySave = Buffer.from(`\uFEFFsfd\r\nD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})\r\n`, "utf16le");
  const daclOnly = parseIcaclsSave(daclOnlySave);
  assert.equal(parseSddlAcl(daclOnly).owner, null);
  assert.deepEqual(findUnsafeAclEntries(daclOnly, USER_SID), {
    missingOwner: true,
    unsafeOwner: null,
    missingDacl: false,
    malformed: false,
    protected: true,
    unsupportedAceTypes: [],
    unsafeTrustees: []
  });

  assert.deepEqual(
    findUnsafeAclEntries(`O:SYD:AI(A;;FA;;;SY)(A;;FR;;;WD)(A;;FR;;;AN)(A;;FR;;;${OTHER_SID})(A;;FR;;;BU)`, USER_SID),
    {
      missingOwner: false,
      unsafeOwner: null,
      missingDacl: false,
      malformed: false,
      protected: false,
      unsupportedAceTypes: [],
      unsafeTrustees: ["WD", "AN", OTHER_SID, "BU"]
    }
  );
  assert.deepEqual(
    findUnsafeAclEntries(`O:${OTHER_SID}D:P(A;;FA;;;${OTHER_SID})`, USER_SID),
    {
      missingOwner: false,
      unsafeOwner: OTHER_SID,
      missingDacl: false,
      malformed: false,
      protected: true,
      unsupportedAceTypes: [],
      unsafeTrustees: [OTHER_SID]
    }
  );

  // Missing, null, empty, and NO_ACCESS_CONTROL DACLs must fail closed.
  for (const noDacl of [
    `O:${USER_SID}`,
    `O:${USER_SID}G:SY`,
    `O:${USER_SID}D:`,
    `O:${USER_SID}D:P`,
    `O:${USER_SID}D:NO_ACCESS_CONTROL`,
    `O:${USER_SID}D:S:(ML;;NW;;;LW)`
  ]) {
    assert.equal(findUnsafeAclEntries(noDacl, USER_SID).missingDacl, true, noDacl);
  }

  // Unsupported access-granting/callback ACE types and malformed descriptors fail closed.
  assert.deepEqual(
    findUnsafeAclEntries(`O:${USER_SID}D:P(A;;FA;;;${USER_SID})(XA;;FA;;;WD;TRUE)`, USER_SID).unsupportedAceTypes,
    ["XA"]
  );
  assert.deepEqual(
    findUnsafeAclEntries(`O:${USER_SID}D:P(ZA;;FA;;;SY;TRUE)`, USER_SID).unsupportedAceTypes,
    ["ZA"]
  );
  assert.equal(
    findUnsafeAclEntries(`O:${USER_SID}D:P(XA;;FA;;;WD;(WIN://SYSAPPID Contains "x"))`, USER_SID).malformed,
    true
  );
  assert.equal(findUnsafeAclEntries(`O:${USER_SID}D:BAD(A;;FA;;;${USER_SID})`, USER_SID).malformed, true);
  assert.equal(findUnsafeAclEntries(`O:${USER_SID}D:P(A;;FA;;;${USER_SID})D:(A;;FA;;;WD)`, USER_SID).malformed, true);
  assert.equal(findUnsafeAclEntries(`O:${USER_SID}D:P(A;;FA;;;${USER_SID};extra)`, USER_SID).malformed, true);
  assert.equal(findUnsafeAclEntries(`O:${USER_SID}D:P(A;;FA;;;${USER_SID}`, USER_SID).malformed, true);

  // Deny ACEs (D/OD) alongside safe Allow ACEs are permitted.
  assert.deepEqual(
    findUnsafeAclEntries(`O:${USER_SID}D:P(D;;FA;;;WD)(OD;;FA;;;AN)(A;;FA;;;${USER_SID})`, USER_SID),
    {
      missingOwner: false,
      unsafeOwner: null,
      missingDacl: false,
      malformed: false,
      protected: true,
      unsupportedAceTypes: [],
      unsafeTrustees: []
    }
  );
});

test("ensurePrivateWindowsAcl enforces owner, non-null valid DACL, ACE types, and protected endpoint DACLs", () => {
  let applied = 0;
  const privateSddl = `O:${USER_SID}D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;
  const inheritedPrivateSddl = `O:${USER_SID}D:AI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER_SID})`;
  const broadSddl = `O:${USER_SID}D:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;BU)`;

  ensurePrivateWindowsAcl("C:\\Users\\alice\\AppData\\Local\\sfd", {
    isDir: true,
    ops: { getUserSid: () => USER_SID, readSddl: () => privateSddl, applyAcl: () => { applied++; } }
  });
  assert.equal(applied, 0);

  // Inherited safe directory ACL is allowed without rewriting when requireProtected is false.
  ensurePrivateWindowsAcl("C:\\Users\\alice\\AppData\\Local\\sfd", {
    isDir: true,
    ops: { getUserSid: () => USER_SID, readSddl: () => inheritedPrivateSddl, applyAcl: () => { applied++; } }
  });
  assert.equal(applied, 0);

  // Unprotected endpoint file ACL must be tightened even if its inherited trustees look safe.
  let tightenedFile = false;
  ensurePrivateWindowsAcl("C:\\Users\\alice\\AppData\\Local\\sfd\\sfd.pipe.json", {
    isDir: false,
    ops: {
      getUserSid: () => USER_SID,
      readSddl: () => (tightenedFile ? privateSddl : inheritedPrivateSddl),
      applyAcl: () => { tightenedFile = true; applied++; }
    }
  });
  assert.equal(applied, 1);

  assert.throws(() => ensurePrivateWindowsAcl("C:\\Users\\alice\\AppData\\Local\\sfd\\sfd.pipe.json", {
    isDir: false,
    tighten: false,
    ops: { getUserSid: () => USER_SID, readSddl: () => inheritedPrivateSddl, applyAcl: () => { throw new Error("should not run"); } }
  }), /protected DACL/);

  let tightened = false;
  applied = 0;
  ensurePrivateWindowsAcl("C:\\Temp\\sfd", {
    isDir: true,
    ops: {
      getUserSid: () => USER_SID,
      readSddl: () => (tightened ? privateSddl : broadSddl),
      applyAcl: () => { tightened = true; applied++; }
    }
  });
  assert.equal(applied, 1);

  assert.throws(() => ensurePrivateWindowsAcl("C:\\Temp\\sfd", {
    isDir: true,
    tighten: false,
    ops: { getUserSid: () => USER_SID, readSddl: () => broadSddl, applyAcl: () => { throw new Error("should not run"); } }
  }), /grants access to other principals \(BU\)/);

  assert.throws(() => ensurePrivateWindowsAcl("C:\\Temp\\sfd", {
    isDir: true,
    ops: { getUserSid: () => USER_SID, readSddl: () => broadSddl, applyAcl: () => {} }
  }), /grants access to other principals \(BU\)/);

  // DACL-only output (missing owner) must fail closed without calling applyAcl.
  let applyCalledForMissingOwner = false;
  assert.throws(() => ensurePrivateWindowsAcl("C:\\Temp\\sfd", {
    isDir: true,
    ops: {
      getUserSid: () => USER_SID,
      readSddl: () => `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`,
      applyAcl: () => { applyCalledForMissingOwner = true; }
    }
  }), /no recognizable owner/);
  assert.equal(applyCalledForMissingOwner, false);

  assert.throws(() => ensurePrivateWindowsAcl("C:\\Temp\\sfd", {
    isDir: true,
    ops: { getUserSid: () => USER_SID, readSddl: () => `O:${OTHER_SID}D:P(A;;FA;;;${OTHER_SID})`, applyAcl: () => {} }
  }), new RegExp(`owned by ${OTHER_SID}`));

  // Null/missing DACL and unsupported ACE types fail closed when tightening does not fix them.
  assert.throws(() => ensurePrivateWindowsAcl("C:\\Temp\\sfd\\sfd.pipe.json", {
    isDir: false,
    tighten: false,
    ops: { getUserSid: () => USER_SID, readSddl: () => `O:${USER_SID}D:`, applyAcl: () => {} }
  }), /missing or null DACL/);

  assert.throws(() => ensurePrivateWindowsAcl("C:\\Temp\\sfd\\sfd.pipe.json", {
    isDir: false,
    tighten: false,
    ops: { getUserSid: () => USER_SID, readSddl: () => `O:${USER_SID}D:P(XA;;FA;;;${USER_SID};TRUE)`, applyAcl: () => {} }
  }), /unsupported ACE types \(XA\)/);
});

test("writePipeEndpoint restricts ACL before writing secret bytes and cleans up on failure", t => {
  const dir = tempDir(t);
  const pipeFile = join(dir, PIPE_AUTH_FILE);
  const endpoint = { v: /** @type {1} */ (1), pipe: randomPipeName(), secret: generatePipeSecret() };
  /** @type {Array<{ sizeAtAcl: number, path: string }>} */
  const aclCalls = [];

  writePipeEndpoint(pipeFile, endpoint, {
    dir,
    restrictAcl: true,
    aclOps: {
      getUserSid: () => USER_SID,
      readSddl: () => `O:${USER_SID}D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER_SID})`,
      applyAcl: () => {}
    }
  });
  assert.deepEqual(readdirSync(dir), [PIPE_AUTH_FILE]);
  assert.deepEqual(readPipeEndpoint(pipeFile, { checkAcl: false }), endpoint);

  // Verify ACL check runs while temp file is still empty (0 bytes).
  const pipeFile2 = join(dir, "sfd2.pipe.json");
  writePipeEndpoint(pipeFile2, endpoint, {
    dir,
    restrictAcl: true,
    aclOps: {
      getUserSid: () => USER_SID,
      readSddl: p => {
        aclCalls.push({ sizeAtAcl: readFileSync(p).length, path: p });
        return `O:${USER_SID}D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER_SID})`;
      },
      applyAcl: () => {}
    }
  });
  assert.equal(aclCalls[0].sizeAtAcl, 0);

  // On ACL failure, temp file is removed and target file is not created.
  const pipeFile3 = join(dir, "sfd3.pipe.json");
  assert.throws(() => writePipeEndpoint(pipeFile3, endpoint, {
    dir,
    restrictAcl: true,
    aclOps: {
      getUserSid: () => USER_SID,
      readSddl: () => `O:${OTHER_SID}D:P(A;;FA;;;${OTHER_SID})`,
      applyAcl: () => {}
    }
  }), new RegExp(`owned by ${OTHER_SID}`));
  assert.equal(existsSync(pipeFile3), false);
  assert.deepEqual(readdirSync(dir).sort(), [PIPE_AUTH_FILE, "sfd2.pipe.json"]);
});

test("writePipeEndpoint and readPipeEndpoint detect pathname substitution and preserve fd identity", t => {
  const dir = tempDir(t);
  const pipeFile = join(dir, PIPE_AUTH_FILE);
  const endpoint = { v: /** @type {1} */ (1), pipe: randomPipeName(), secret: generatePipeSecret() };
  const decoy = join(dir, "decoy.tmp");

  // Simulate an attacker with parent-dir control swapping the temp file during ACL verification.
  assert.throws(() => writePipeEndpoint(pipeFile, endpoint, {
    dir,
    restrictAcl: true,
    aclOps: {
      getUserSid: () => USER_SID,
      readSddl: p => {
        renameSync(p, join(dir, "moved-original.tmp"));
        writeFileSync(p, "attacker-decoy");
        return `O:${USER_SID}D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER_SID})`;
      },
      applyAcl: () => {}
    }
  }), /identity changed during ACL check/);
  assert.equal(existsSync(pipeFile), false);
  // Secret bytes were never written to the attacker's substituted file or moved original.
  assert.equal(readFileSync(join(dir, "moved-original.tmp"), "utf8"), "");
  const tmpLeftovers = readdirSync(dir).filter(f => f.startsWith(".sfd.pipe."));
  assert.equal(tmpLeftovers.length, 1);
  assert.equal(readFileSync(join(dir, tmpLeftovers[0]), "utf8"), "attacker-decoy");

  // Simulate pathname swap during readPipeEndpoint ACL verification.
  // On Windows the open read handle blocks replacing `pipeFile`, so the rename
  // itself fails with EPERM; either outcome must fail closed.
  writeFileSync(pipeFile, JSON.stringify(endpoint));
  writeFileSync(decoy, JSON.stringify({ v: 1, pipe: randomPipeName(), secret: generatePipeSecret() }));
  assert.throws(() => readPipeEndpoint(pipeFile, {
    checkAcl: true,
    aclOps: {
      getUserSid: () => USER_SID,
      readSddl: p => {
        renameSync(decoy, p);
        return `O:${USER_SID}D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER_SID})`;
      },
      applyAcl: () => {}
    }
  }), /identity changed during ACL check|EPERM/);
});

test("Windows ancestor namespace verification accepts standard roots and refuses replaceable parents or reparse points", () => {
  const TI = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
  assert.deepEqual(
    ancestorDirs("C:\\Users\\alice\\AppData\\Local\\sfd", { includeSelf: true }),
    [
      "C:\\",
      "C:\\Users",
      "C:\\Users\\alice",
      "C:\\Users\\alice\\AppData",
      "C:\\Users\\alice\\AppData\\Local",
      "C:\\Users\\alice\\AppData\\Local\\sfd"
    ]
  );

  // Typical Windows root / Users ACEs: TrustedInstaller owner, BU RX, CO inherit-only.
  const rootSddl = `O:${TI}D:(A;;FA;;;${TI})(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;BU)(A;OICIIO;GRGX;;;BU)`;
  const usersSddl = `O:${TI}D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;LA)(A;;FRFX;;;BU)(A;OICIIO;FA;;;CO)`;
  const leafPrivate = `O:${USER_SID}D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;
  assert.deepEqual(findUnsafeAncestorAclEntries(rootSddl, USER_SID), {
    missingOwner: false,
    unsafeOwner: null,
    missingDacl: false,
    malformed: false,
    unsupportedAceTypes: [],
    unsafeTrustees: []
  });
  assert.deepEqual(findUnsafeAncestorAclEntries(usersSddl, USER_SID).unsafeTrustees, []);

  // Replaceable parent (Modify 0x1301bf, DELETE SD, DELETE_CHILD DC, WRITE_DAC WD, WRITE_OWNER WO, GW, GA, FA) must fail.
  for (const sddl of [
    `O:${USER_SID}D:(A;;0x1301bf;;;AU)`,
    `O:${USER_SID}D:(A;;SD;;;BU)`,
    `O:${USER_SID}D:(A;;DC;;;WD)`,
    `O:${USER_SID}D:(A;;WD;;;BU)`,
    `O:${USER_SID}D:(A;;WO;;;BU)`,
    `O:${USER_SID}D:(A;;GW;;;AU)`,
    `O:${USER_SID}D:(A;;GA;;;BU)`,
    `O:${USER_SID}D:(A;;FA;;;BU)`
  ]) {
    const res = findUnsafeAncestorAclEntries(sddl, USER_SID);
    assert.equal(res.unsafeTrustees.length, 1, sddl);
  }

  // Foreign owner on an ancestor fails closed.
  assert.equal(findUnsafeAncestorAclEntries(`O:${OTHER_SID}D:(A;;FA;;;${OTHER_SID})`, USER_SID).unsafeOwner, OTHER_SID);

  // ensureTrustedWindowsNamespace accepts a clean chain and never calls applyAcl on ancestors.
  let applyCalls = 0;
  ensureTrustedWindowsNamespace("C:\\Users\\alice\\AppData\\Local\\sfd", {
    ops: {
      getUserSid: () => USER_SID,
      readSddl: () => leafPrivate,
      applyAcl: () => { applyCalls++; },
      readChainInfo: list => list.map((p, idx) => ({
        path: p,
        isReparse: false,
        sddl: idx === 0 ? rootSddl : idx === 1 ? usersSddl : leafPrivate
      }))
    }
  });
  assert.equal(applyCalls, 0);

  // Replaceable parent directory is refused without calling applyAcl.
  assert.throws(() => ensureTrustedWindowsNamespace("C:\\Shared\\sfd", {
    ops: {
      getUserSid: () => USER_SID,
      readSddl: () => leafPrivate,
      applyAcl: () => { applyCalls++; },
      readChainInfo: list => list.map((p, idx) => ({
        path: p,
        isReparse: false,
        sddl: idx === 0 ? rootSddl : idx === 1 ? `O:${USER_SID}D:(A;;0x1301bf;;;AU)` : leafPrivate
      }))
    }
  }), /ancestor C:\\Shared allows replacement or ACL changes/);
  assert.equal(applyCalls, 0);

  // Reparse point / junction in the ancestor chain is refused.
  assert.throws(() => ensureTrustedWindowsNamespace("C:\\Users\\alice\\link\\sfd", {
    ops: {
      getUserSid: () => USER_SID,
      readSddl: () => leafPrivate,
      applyAcl: () => { applyCalls++; },
      readChainInfo: list => list.map(p => ({
        path: p,
        isReparse: p === "C:\\Users\\alice\\link",
        sddl: p === "C:\\" ? rootSddl : leafPrivate
      }))
    }
  }), /ancestor C:\\Users\\alice\\link is a symbolic link or reparse point/);
  assert.equal(applyCalls, 0);
});

test("readPipeEndpoint rejects symlinks, oversized files, invalid pipe names, and bad secrets", t => {
  const dir = tempDir(t);
  const pipeFile = join(dir, PIPE_AUTH_FILE);
  assert.throws(() => readPipeEndpoint(pipeFile, { checkAcl: false }), e => e.code === "ENOENT");

  const target = join(dir, "target.json");
  const valid = { v: 1, pipe: randomPipeName(), secret: generatePipeSecret() };
  writeFileSync(target, JSON.stringify(valid));
  const link = join(dir, "link.json");
  symlinkSync(target, link);
  assert.throws(() => readPipeEndpoint(link, { checkAcl: false }), PipeAuthError);

  writeFileSync(pipeFile, "x".repeat(5000));
  assert.throws(() => readPipeEndpoint(pipeFile, { checkAcl: false }), PipeAuthError);

  for (const bad of [
    { v: 2, pipe: valid.pipe, secret: valid.secret },
    { v: 1, pipe: "\\\\attacker\\pipe\\relay", secret: valid.secret },
    { v: 1, pipe: "\\\\.\\pipe\\lsass", secret: valid.secret },
    { v: 1, pipe: "\\\\.\\pipe\\sfd-short", secret: valid.secret },
    { v: 1, pipe: "/tmp/unix.sock", secret: valid.secret },
    { v: 1, pipe: valid.pipe, secret: "not-hex" }
  ]) {
    writeFileSync(pipeFile, JSON.stringify(bad));
    assert.throws(() => readPipeEndpoint(pipeFile, { checkAcl: false }), PipeAuthError);
  }

  writeFileSync(pipeFile, JSON.stringify(valid));
  assert.deepEqual(readPipeEndpoint(pipeFile, { checkAcl: false }), valid);

  // removePipeEndpoint only deletes if the pipe name matches.
  removePipeEndpoint(pipeFile, randomPipeName());
  assert.equal(existsSync(pipeFile), true);
  removePipeEndpoint(pipeFile, valid.pipe);
  assert.equal(existsSync(pipeFile), false);
});

test("startServer refuses Windows pipe paths without pipeFile", async () => {
  await assert.rejects(
    startServer({ socket: "\\\\.\\pipe\\sfd-0123456789abcdef", version: "1", handlers: {} }),
    /pipeFile is required/
  );
});

test("mutual HMAC auth protects requests, blocks unauthenticated/read-only/tampered/squatter access, and handles AlreadyRunning", async t => {
  const dir = tempDir(t);
  const sock = process.platform === "win32" ? socketPath(dir) : join(dir, "sfd.sock");
  const pipeFile = join(dir, PIPE_AUTH_FILE);
  let handlerCalls = 0;
  const warnings = [];
  const log = {
    info() {},
    warn: (msg, fields) => warnings.push({ msg, ...fields }),
    child() { return this; }
  };

  const srv = await startServer({
    socket: sock,
    pipeFile,
    version: "1",
    idleMs: 5_000,
    readTimeoutMs: 80,
    log,
    handlers: { echo: async req => { handlerCalls++; return { got: req.msg }; } }
  });
  t.after(() => srv.drain("test"));

  const endpoint = readPipeEndpoint(pipeFile, { allowUnix: process.platform !== "win32", checkAcl: false });
  assert.equal(endpoint.pipe, srv.socket);
  if (process.platform === "win32") {
    assert.match(srv.socket, /^\\\\\.\\pipe\\sfd-[0-9a-f]{32}$/);
    assert.notEqual(srv.socket, sock);
  }

  // Starting another server with the same pipeFile sees the authenticated daemon.
  await assert.rejects(startServer({ socket: sock, pipeFile, version: "1", handlers: {} }), AlreadyRunning);

  // Legitimate client succeeds (including split-chunk hello).
  assert.deepEqual(await authSend(endpoint.pipe, endpoint.secret, { op: "echo", v: "1", msg: "hi" }, { splitChunks: true }), { status: 0, result: { got: "hi" } });
  assert.equal(handlerCalls, 1);

  // Direct unauthenticated request gets zero bytes and never invokes handler.
  const unauthBytes = await new Promise((resolve, reject) => {
    const conn = net.connect(endpoint.pipe, () => conn.write('{"op":"echo","v":"1","msg":"steal"}\n'));
    let data = "";
    conn.on("data", c => { data += c; });
    conn.on("close", () => resolve(data));
    conn.on("error", () => resolve(data));
  });
  assert.equal(unauthBytes, "");
  assert.equal(handlerCalls, 1);

  // Same-user silent client (writes nothing) receives zero bytes and times out.
  // Note: this only checks the protocol handshake; cross-account Windows GENERIC_READ
  // and DACL enforcement require scripts/verify-windows-pipe-security.ps1.
  const silentClientBytes = await new Promise(resolve => {
    const conn = net.connect(endpoint.pipe);
    let data = "";
    conn.on("data", c => { data += c; });
    conn.on("close", () => resolve(data));
    conn.on("error", () => resolve(data));
  });
  assert.equal(silentClientBytes, "");

  // Wrong secret fails serverProof before clientProof or request is sent.
  await assert.rejects(
    authSend(endpoint.pipe, generatePipeSecret(), { op: "echo", v: "1", msg: "secret" }),
    /server proof invalid/
  );
  assert.equal(handlerCalls, 1);

  // Wrong clientProof is rejected even with a pipelined request.
  const badProof = await authSend(endpoint.pipe, endpoint.secret, { op: "echo", v: "1", msg: "bad-proof" }, { wrongClientProof: true });
  assert.equal(badProof.closed, true);
  assert.equal(handlerCalls, 1);

  // Tampered request line fails reqMac verification.
  const tampered = await authSend(endpoint.pipe, endpoint.secret, { op: "echo", v: "1", msg: "tamper" }, { tamperRequest: true });
  assert.equal(tampered.closed, true);
  assert.equal(handlerCalls, 1);

  // Oversized auth line is rejected immediately.
  const oversized = await new Promise(resolve => {
    const conn = net.connect(endpoint.pipe, () => conn.write("x".repeat(MAX_AUTH_LINE_BYTES + 10) + "\n"));
    let data = "";
    conn.on("data", c => { data += c; });
    conn.on("close", () => resolve(data));
    conn.on("error", () => resolve(data));
  });
  assert.equal(oversized, "");
  assert.ok(warnings.some(w => w.error === "Unauthorized"));

  // Drain removes the endpoint file.
  srv.drain("test");
  assert.equal(existsSync(pipeFile), false);
});

test("Windows daemon pipe endpoint passes ACL verification", { skip: process.platform !== "win32" }, async t => {
  const dir = tempDir(t);
  const p = paths({ SFD_RUNTIME_DIR: dir });
  assert.equal(p.pipeFile, join(dir, PIPE_AUTH_FILE));
  const srv = await startServer({ socket: p.socket, pipeFile: p.pipeFile, version: "1", handlers: { ping: async () => "pong" } });
  t.after(() => srv.drain("test"));

  const endpoint = readPipeEndpoint(p.pipeFile, { checkAcl: true });
  assert.match(endpoint.pipe, /^\\\\\.\\pipe\\sfd-[0-9a-f]{32}$/);
  assert.deepEqual(await authSend(endpoint.pipe, endpoint.secret, { op: "ping", v: "1" }), { status: 0, result: "pong" });
});

test("startServer serializes concurrent election and recovers stale locks", async t => {
  const dir = tempDir(t);
  const pipeFile = join(dir, PIPE_AUTH_FILE);
  const sockA = process.platform === "win32" ? socketPath(dir) : join(dir, "a.sock");
  const sockB = process.platform === "win32" ? socketPath(dir) : join(dir, "b.sock");
  const results = await Promise.allSettled([
    startServer({ socket: sockA, pipeFile, version: "1", handlers: { ping: async () => "a" } }),
    startServer({ socket: sockB, pipeFile, version: "1", handlers: { ping: async () => "b" } })
  ]);
  const fulfilled = results.filter(r => r.status === "fulfilled");
  const rejected = results.filter(r => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof AlreadyRunning);
  const winner = fulfilled[0].value;
  t.after(() => winner.drain("test"));
  assert.equal(existsSync(join(dir, "sfd.lock")), false);
  const endpoint = readPipeEndpoint(pipeFile, { allowUnix: process.platform !== "win32", checkAcl: false });
  assert.equal(endpoint.pipe, winner.socket);
  assert.equal((await authSend(endpoint.pipe, endpoint.secret, { op: "ping", v: "1" })).status, 0);

  // Stop winner, leave a stale lock referencing a dead PID, and recover concurrently.
  winner.drain("test");
  writeFileSync(join(dir, "sfd.lock"), JSON.stringify({ pid: 999999999, token: "stale", startedAt: Date.now() - 60_000 }));
  const recResults = await Promise.allSettled([
    startServer({ socket: sockA, pipeFile, version: "1", handlers: { ping: async () => "r1" } }),
    startServer({ socket: sockB, pipeFile, version: "1", handlers: { ping: async () => "r2" } }),
    startServer({ socket: sockA, pipeFile, version: "1", handlers: { ping: async () => "r3" } })
  ]);
  const recFulfilled = recResults.filter(r => r.status === "fulfilled");
  const recRejected = recResults.filter(r => r.status === "rejected");
  assert.equal(recFulfilled.length, 1);
  assert.equal(recRejected.length, 2);
  for (const r of recRejected) assert.ok(r.reason instanceof AlreadyRunning);
  const recovered = recFulfilled[0].value;
  t.after(() => recovered.drain("test"));
  assert.deepEqual(readdirSync(dir).filter(f => f.startsWith("sfd.lock")), []);
  const ep2 = readPipeEndpoint(pipeFile, { allowUnix: process.platform !== "win32", checkAcl: false });
  assert.equal(ep2.pipe, recovered.socket);
  assert.equal((await authSend(ep2.pipe, ep2.secret, { op: "ping", v: "1" })).status, 0);

  // A lock held by a living PID is never broken based on age (> 30s).
  recovered.drain("test");
  writeFileSync(join(dir, "sfd.lock"), JSON.stringify({ pid: process.pid, token: "live-old", startedAt: Date.now() - 120_000 }));
  await assert.rejects(
    startServer({ socket: sockA, pipeFile, lockTimeoutMs: 120, version: "1", handlers: { ping: async () => "stolen" } }),
    /Timed out waiting for sfd start lock/
  );
  assert.equal(JSON.parse(readFileSync(join(dir, "sfd.lock"), "utf8")).token, "live-old");
  rmSync(join(dir, "sfd.lock"));
});

test("endpoint cleanup coordinates with sfd.lock across concurrent drain and start", async t => {
  const dir = tempDir(t);
  const pipeFile = join(dir, PIPE_AUTH_FILE);
  const lockPath = startLockPath(pipeFile);
  const sockOld = process.platform === "win32" ? socketPath(dir) : join(dir, "old.sock");
  const sockNew = process.platform === "win32" ? socketPath(dir) : join(dir, "new.sock");
  const serverUrl = new URL("../src/server.mjs", import.meta.url).href;

  // 1. Cleanup paused between read/compare and unlink holds sfd.lock so a
  // concurrent successor process cannot publish until cleanup finishes.
  const oldEndpoint = { v: PIPE_AUTH_VERSION, pipe: randomPipeName(), secret: generatePipeSecret() };
  writePipeEndpoint(pipeFile, oldEndpoint, { restrictAcl: false });
  let childErr = "";
  let childExit = -1;
  const removed = await removePipeEndpointAsync(pipeFile, oldEndpoint.pipe, {
    onBeforeUnlink: async () => {
      // Synchronous removePipeEndpoint must refuse to unlink while sfd.lock is held.
      assert.equal(removePipeEndpoint(pipeFile, oldEndpoint.pipe), false);
      assert.equal(existsSync(pipeFile), true);

      const childCode = `
        import { startServer } from ${JSON.stringify(serverUrl)};
        try {
          const srv = await startServer({
            socket: ${JSON.stringify(sockNew)},
            pipeFile: ${JSON.stringify(pipeFile)},
            lockTimeoutMs: 150,
            version: "1",
            handlers: { ping: async () => "new" }
          });
          srv.drain("test");
          process.exit(0);
        } catch (e) {
          process.stderr.write(String(e?.code || e?.message || e));
          process.exit(2);
        }
      `;
      const res = await new Promise(resolve => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
          stdio: ["ignore", "pipe", "pipe"]
        });
        let stderr = "";
        child.stderr.on("data", c => { stderr += c; });
        child.on("close", code => resolve({ code, stderr }));
      });
      childExit = res.code;
      childErr = res.stderr;
      // Still untouched until this cleanup step finishes.
      assert.equal(readPipeEndpoint(pipeFile, { checkAcl: false }).pipe, oldEndpoint.pipe);
    }
  });
  assert.equal(removed, true);
  assert.equal(childExit, 2);
  assert.equal(childErr, "ELOCKTIMEOUT");
  assert.equal(existsSync(pipeFile), false);
  assert.equal(existsSync(lockPath), false);

  // 2. Successor holds sfd.lock while old daemon drains, publishes its own
  // endpoint, and releases the lock: old daemon waits and leaves successor intact.
  let resolveOldExit;
  let oldExitedNow = false;
  const oldExited = new Promise(resolve => { resolveOldExit = resolve; });
  const srvOld = await startServer({
    socket: sockOld,
    pipeFile,
    version: "1",
    handlers: { ping: async () => "old" },
    onExit: reason => { oldExitedNow = true; resolveOldExit(reason); }
  });
  const epOld = readPipeEndpoint(pipeFile, { allowUnix: process.platform !== "win32", checkAcl: false });

  const succLock = await acquireStartLock(lockPath);
  let releaseSuccLock = true;
  t.after(() => { if (releaseSuccLock) succLock.release(); });
  srvOld.drain("version");
  await new Promise(r => setTimeout(r, 40));
  assert.equal(oldExitedNow, false);
  assert.equal(readPipeEndpoint(pipeFile, { allowUnix: process.platform !== "win32", checkAcl: false }).pipe, epOld.pipe);

  const succServer = net.createServer();
  const succPipe = process.platform === "win32" ? randomPipeName() : join(dir, "succ.sock");
  const succEndpoint = { v: PIPE_AUTH_VERSION, pipe: succPipe, secret: generatePipeSecret() };
  await new Promise((resolve, reject) => {
    succServer.once("error", reject);
    succServer.listen(succPipe, () => { succServer.off("error", reject); resolve(); });
  });
  t.after(() => succServer.close());
  writePipeEndpoint(pipeFile, succEndpoint, { restrictAcl: false });
  succLock.release();
  releaseSuccLock = false;

  assert.equal(await oldExited, "version");
  assert.equal(readPipeEndpoint(pipeFile, { allowUnix: process.platform !== "win32", checkAcl: false }).pipe, succPipe);
  assert.equal(existsSync(lockPath), false);

  await new Promise(resolve => succServer.close(resolve));
  rmSync(pipeFile, { force: true });

  // 3. Successor acquires sfd.lock, exits without replacing the endpoint, and
  // releases the lock: old daemon finishes draining and removes its own endpoint.
  let resolveOldExit2;
  const oldExited2 = new Promise(resolve => { resolveOldExit2 = resolve; });
  const srvOld2 = await startServer({
    socket: sockOld,
    pipeFile,
    version: "1",
    handlers: { ping: async () => "old2" },
    onExit: reason => resolveOldExit2(reason)
  });
  const failLock = await acquireStartLock(lockPath);
  srvOld2.drain("version");
  await new Promise(r => setTimeout(r, 40));
  assert.equal(existsSync(pipeFile), true);
  failLock.release();

  assert.equal(await oldExited2, "version");
  assert.equal(existsSync(pipeFile), false);
  assert.equal(existsSync(lockPath), false);
});

test("drain completes onExit exactly once when start lock acquisition fails", async t => {
  // 1. Deleted runtime dir causes synchronous tryAcquireStartLock() to throw ENOENT.
  const dir = tempDir(t);
  const pipeFile = join(dir, PIPE_AUTH_FILE);
  const sock = process.platform === "win32" ? socketPath(dir) : join(dir, "sfd.sock");
  /** @type {Array<{ msg: string, fields: Record<string, unknown> | undefined }>} */
  const warnings = [];
  const log = {
    info() {},
    warn(msg, fields) { warnings.push({ msg, fields }); },
    child() { return this; }
  };
  /** @type {string[]} */
  const exits = [];
  const srv = await startServer({
    socket: sock,
    pipeFile,
    version: "1",
    log,
    handlers: { ping: async () => "pong" },
    onExit: reason => exits.push(reason)
  });

  rmSync(dir, { recursive: true, force: true });
  assert.doesNotThrow(() => srv.drain("removed"));
  assert.doesNotThrow(() => srv.drain("retry"));
  assert.deepEqual(exits, ["removed"]);
  assert.ok(warnings.some(w => w.msg === "endpoint cleanup failed" && w.fields?.error === "ENOENT"));

  // 2. Deleted runtime dir while a request is in flight still exits once after completion.
  const dir2 = tempDir(t);
  const pipeFile2 = join(dir2, PIPE_AUTH_FILE);
  const sock2 = process.platform === "win32" ? socketPath(dir2) : join(dir2, "sfd.sock");
  /** @type {Array<{ msg: string, fields: Record<string, unknown> | undefined }>} */
  const warnings2 = [];
  const log2 = {
    info() {},
    warn(msg, fields) { warnings2.push({ msg, fields }); },
    child() { return this; }
  };
  /** @type {string[]} */
  const exits2 = [];
  let releaseHandler;
  let handlerStarted;
  const started = new Promise(resolve => { handlerStarted = resolve; });
  const gate = new Promise(resolve => { releaseHandler = resolve; });
  const srv2 = await startServer({
    socket: sock2,
    pipeFile: pipeFile2,
    version: "1",
    log: log2,
    handlers: {
      hold: async () => {
        handlerStarted();
        await gate;
        return "done";
      }
    },
    onExit: reason => exits2.push(reason)
  });
  const ep2 = readPipeEndpoint(pipeFile2, { allowUnix: process.platform !== "win32", checkAcl: false });
  const pending = authSend(ep2.pipe, ep2.secret, { op: "hold", v: "1" });
  await started;
  rmSync(dir2, { recursive: true, force: true });
  assert.doesNotThrow(() => srv2.drain("in-flight"));
  assert.deepEqual(exits2, []);
  releaseHandler();
  assert.deepEqual(await pending, { status: 0, result: "done" });
  assert.deepEqual(exits2, ["in-flight"]);
  assert.ok(warnings2.some(w => w.msg === "endpoint cleanup failed" && w.fields?.error === "ENOENT"));

  // 3. Async lock acquisition timeout logs failure, preserves endpoint without unlocked unlink, and exits once.
  const dir3 = tempDir(t);
  const pipeFile3 = join(dir3, PIPE_AUTH_FILE);
  const lockPath3 = startLockPath(pipeFile3);
  const sock3 = process.platform === "win32" ? socketPath(dir3) : join(dir3, "sfd.sock");
  /** @type {Array<{ msg: string, fields: Record<string, unknown> | undefined }>} */
  const warnings3 = [];
  const log3 = {
    info() {},
    warn(msg, fields) { warnings3.push({ msg, fields }); },
    child() { return this; }
  };
  /** @type {string[]} */
  const exits3 = [];
  let resolveExit3;
  const exited3 = new Promise(resolve => { resolveExit3 = resolve; });
  const srv3 = await startServer({
    socket: sock3,
    pipeFile: pipeFile3,
    lockTimeoutMs: 100,
    version: "1",
    log: log3,
    handlers: { ping: async () => "pong" },
    onExit: reason => { exits3.push(reason); resolveExit3(reason); }
  });
  const ep3 = readPipeEndpoint(pipeFile3, { allowUnix: process.platform !== "win32", checkAcl: false });
  const liveLock = await acquireStartLock(lockPath3);
  t.after(() => liveLock.release());
  srv3.drain("timeout");
  assert.equal(await exited3, "timeout");
  srv3.drain("retry");
  assert.deepEqual(exits3, ["timeout"]);
  assert.ok(warnings3.some(w => w.msg === "endpoint cleanup failed" && w.fields?.error === "ELOCKTIMEOUT"));
  assert.equal(readPipeEndpoint(pipeFile3, { allowUnix: process.platform !== "win32", checkAcl: false }).pipe, ep3.pipe);
  liveLock.release();
});

test("windows PowerShell child env strips PSModulePath case-insensitively", () => {
  assert.deepEqual(
    windowsPowerShellEnv({ PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules", psmodulepath: "x", SystemRoot: "C:\\Windows", Path: "C:\\Windows\\System32" }),
    { SystemRoot: "C:\\Windows", Path: "C:\\Windows\\System32" }
  );
});

test("Windows second-account verification script passes", {
  skip: process.platform !== "win32" || !process.env.SFD_WIN_TEST_USER || !process.env.SFD_WIN_TEST_PASSWORD
}, () => {
  const script = fileURLToPath(new URL("../scripts/verify-windows-pipe-security.ps1", import.meta.url));
  const ps = process.env.SystemRoot
    ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  const res = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
    encoding: "utf8",
    timeout: 60_000,
    env: process.env
  });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
});

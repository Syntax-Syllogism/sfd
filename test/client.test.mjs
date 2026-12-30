import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { call, drainLegacyPipe, ensureDaemon, isRunning, readEndpointRetrying, send, startDaemon, stopLegacyPipe, DaemonError, VersionMismatchError, SPAWN_LOCK_FILE } from "../src/client.mjs";
import { startServer } from "../src/server.mjs";
import { paths } from "../src/paths.mjs";
import {
  PIPE_AUTH_VERSION,
  PipeAuthError,
  acquireStartLock,
  formatServerHello,
  generateNonce,
  generatePipeSecret,
  parseClientHello,
  randomPipeName,
  verifyClientProof,
  writePipeEndpoint
} from "../src/pipe-auth.mjs";

const bin = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
function environment() {
  const dir = mkdtempSync(join(tmpdir(), "sfd-client-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@salesforce/cli", version: "test" }));
  return { ...process.env, SFD_RUNTIME_DIR: dir, SFD_SF_ROOT: dir,
    SFD_HANDLERS_MODULE: fileURLToPath(new URL("./fixtures/stub-handlers.mjs", import.meta.url)) };
}
async function mockServer(t, env, onRequest) {
  const p = paths(env);
  const secret = p.pipeFile ? generatePipeSecret() : undefined;
  const target = p.pipeFile ? randomPipeName() : p.socket;
  const connections = new Set();
  const server = net.createServer(conn => {
    connections.add(conn);
    conn.on("close", () => connections.delete(conn));
    if (!secret) {
      conn.once("data", () => onRequest(conn));
      return;
    }
    conn.setEncoding("utf8");
    let buf = "";
    let phase = "hello";
    let clientNonce, serverNonce;
    const onData = chunk => {
      buf += chunk;
      while (phase !== "done") {
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (phase === "hello") {
          clientNonce = parseClientHello(line);
          serverNonce = generateNonce();
          conn.write(formatServerHello(secret, clientNonce, serverNonce));
          phase = "proof";
        } else if (phase === "proof") {
          verifyClientProof(line, secret, clientNonce, serverNonce);
          phase = "request";
        } else {
          phase = "done";
          conn.off("data", onData);
          onRequest(conn);
        }
      }
    };
    conn.on("data", onData);
  });
  await new Promise(r => server.listen(target, r));
  if (p.pipeFile && secret) writePipeEndpoint(p.pipeFile, { v: PIPE_AUTH_VERSION, pipe: target, secret });
  t.after(() => { for (const conn of connections) conn.destroy(); server.close(); });
  return server;
}
function cli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env });
    let stdout = "", stderr = "";
    child.stdout.on("data", c => { stdout += c; });
    child.stderr.on("data", c => { stderr += c; });
    child.on("error", reject);
    child.on("close", status => resolve({ status, stdout, stderr }));
  });
}

test("client preserves a multibyte response split between writes", async t => {
  const env = environment();
  await mockServer(t, env, conn => {
    const bytes = Buffer.from(JSON.stringify({ status: 0, result: "café ☕" }));
    const split = bytes.indexOf(Buffer.from("é")) + 1;
    conn.write(bytes.subarray(0, split));
    setTimeout(() => conn.end(bytes.subarray(split)), 20);
  });
  assert.equal((await call("echo", {}, { env, autoStart: false })).result, "café ☕");
});

test("unresponsive sockets time out for operations, probes and CLI with exit 3", async t => {
  const env = { ...environment(), SFD_TIMEOUT_SECONDS: "0.05" };
  await mockServer(t, env, conn => { conn.on("data", () => {}); });
  await assert.rejects(call("query", {}, { env, autoStart: false }), DaemonError);
  await assert.rejects(isRunning(env), /timed out/);
  const result = await cli(["status"], env);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /timed out/);
});

for (const command of ["start", "reload", "stop"]) {
  test(`${command} handles a daemon with a different protocol`, async t => {
    const env = environment();
    const p = paths(env);
    const old = await startServer({ socket: p.socket, pipeFile: p.pipeFile, version: "old", handlers: {} });
    t.after(async () => { old.drain("test"); await cli(["stop"], env); });
    const result = await cli([command, "--json"], env);
    assert.equal(result.status, 0, result.stderr);
    // autoStart: false rejects a mismatch, so this passes only if a current daemon answers.
    if (command === "start") assert.equal((await call("ping", { passive: true }, { env, autoStart: false })).status, 0);
    if (command === "reload") assert.match(result.stdout, /reloaded/);
    if (command === "stop") assert.equal(await isRunning(env), false);
  });
}


/** An old-protocol daemon, plus whether anything tried to spawn a replacement. */
async function oldDaemon(t, { busy }) {
  const env = environment();
  const p = paths(env);
  const exits = [];
  const old = await startServer({ socket: p.socket, pipeFile: p.pipeFile, version: "old", handlers: {}, hasBackgroundWork: () => busy, onExit: reason => exits.push(reason) });
  t.after(async () => { old.drain("test"); await cli(["stop"], env); });
  // startDaemon() creates the boot log before it spawns.
  return { env, exits, spawned: () => existsSync(join(env.SFD_RUNTIME_DIR, "sfd.boot.log")) };
}

for (const busy of [true, false]) {
  test(`autoStart: false reports a version mismatch without spawning (${busy ? "jobs running" : "idle"})`, async t => {
    const { env, exits, spawned } = await oldDaemon(t, { busy });
    await assert.rejects(call("jobStatus", { id: "job-x" }, { env, autoStart: false }),
      e => e instanceof VersionMismatchError && /different version/.test(e.message) && /running jobs stay in the old daemon/.test(e.message));
    assert.equal(spawned(), false);
    assert.deepEqual(exits, busy ? [] : ["version"]);
    assert.equal(await isRunning(env), busy);
  });
}

for (const args of [["status"], ["job", "status", "job-x"], ["job", "wait", "job-x"], ["job", "list"], ["job", "cancel", "job-x"]]) {
  test(`${args.join(" ")} from a newer client leaves the job-owning daemon running`, async t => {
    const { env, exits, spawned } = await oldDaemon(t, { busy: true });
    const result = await cli(args, env);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /different version/);
    assert.equal(spawned(), false);
    assert.deepEqual(exits, []);
  });
}

test("stop from a newer client ends a daemon with running jobs without starting another", async t => {
  const { env, exits, spawned } = await oldDaemon(t, { busy: true });
  const result = await cli(["stop"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /sfd stopping/);
  assert.deepEqual(exits, ["stop"]);
  assert.equal(spawned(), false);
});

test("reload from a newer client leaves running jobs to finish", async t => {
  const { env, exits, spawned } = await oldDaemon(t, { busy: true });
  const result = await cli(["reload"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /draining/);
  assert.deepEqual(exits, []);
  assert.equal(spawned(), false);
});

for (const [command, code, output] of [["status", 3, /different version/], ["reload", 0, /^sfd not running$/], ["stop", 0, /^sfd stopping$/]]) {
  test(`${command} copes with an older daemon that drains on any mismatched request`, async t => {
    const env = environment();
    // Older daemons ignore `passive`: they ask for a restart and free the socket at once.
    const server = await mockServer(t, env, conn => {
      if (command === "stop") { conn.end(JSON.stringify({ status: 0, result: { stopping: true } }) + "\n"); return; }
      server.close();
      conn.end(JSON.stringify({ restart: true }) + "\n");
    });
    const result = await cli([command], env);
    assert.equal(result.status, code, result.stderr);
    assert.match((code ? result.stderr : result.stdout).trim(), output);
  });
}

test("start replaces an older daemon that drains on any mismatched request", async t => {
  const env = environment();
  const server = await mockServer(t, env, conn => {
    server.close();
    conn.end(JSON.stringify({ restart: true }) + "\n");
  });
  t.after(async () => { await cli(["stop"], env); });
  const result = await cli(["start"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^sfd started /);
  assert.equal((await call("ping", { passive: true }, { env, autoStart: false })).status, 0);
});

test("client parses fragmented NDJSON events and the final response", async t => {
  const env = environment();
  await mockServer(t, env, conn => {
    conn.write('{"event":"progress","phase":"sta');
    setTimeout(() => conn.end('rt"}\n{"event":"notice","message":"hi"}\n{"status":0,"result":"done"}\n'), 10);
  });
  const events = [];
  assert.equal((await call("stream", {}, {env, autoStart:false, onEvent:event => events.push(event)})).result, "done");
  assert.deepEqual(events, [{event:"progress",phase:"start"},{event:"notice",message:"hi"}]);
});


test("daemon spawn truncates the separate boot log", async t => {
  const env = environment();
  const p = paths(env);
  const boot = join(p.dir, "sfd.boot.log");
  writeFileSync(boot, "old startup error");
  startDaemon(env);
  t.after(async () => { await cli(["stop"], env); });
  assert.equal(readFileSync(boot, "utf8"), "");
});

test("unsafe runtime directory reports daemon error", { skip: process.platform === "win32" }, async () => {
  const env = environment();
  const link = `${env.SFD_RUNTIME_DIR}-link`;
  symlinkSync(env.SFD_RUNTIME_DIR, link);
  const result = await cli(["status"], { ...env, SFD_RUNTIME_DIR: link });
  assert.equal(result.status, 3);
  assert.match(result.stderr, /not a directory/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

test("call options set the timeouts for waits and health checks", async t => {
  const env = environment();
  delete env.SFD_TIMEOUT_SECONDS;
  await mockServer(t, env, conn => conn.end('{"status":0,"result":null}\n'));
  const timer = t.mock.method(globalThis, "setTimeout");
  const checkTimeout = async (args, options, timeoutMs) => {
    timer.mock.resetCalls();
    await call("probe", args, { env, autoStart: false, ...options });
    assert.equal(timer.mock.calls[0].arguments[1], timeoutMs);
  };

  await checkTimeout({}, {}, 120_000);
  await checkTimeout({}, { defaultWaitMinutes: 33 }, 2_040_000);
  await checkTimeout({}, { defaultWaitMinutes: 60 }, 3_660_000);
  await checkTimeout({ waitMinutes: 4 }, { defaultWaitMinutes: 60 }, 300_000);
  await checkTimeout({}, { health: true }, 3_000);
  await checkTimeout({}, { health: true, env: { ...env, SFD_TIMEOUT_SECONDS: "7" } }, 7_000);
  await checkTimeout({ waitMinutes: 4 }, { defaultWaitMinutes: 60, env: { ...env, SFD_TIMEOUT_SECONDS: "7" } }, 7_000);
});

test("production client sends no proof or request bytes to a pipe squatter", async t => {
  const env = environment();
  const p = paths(env);
  const target = p.pipeFile ? randomPipeName() : p.socket;
  const wrongSecret = generatePipeSecret();
  const realSecret = generatePipeSecret();
  let received = "";
  const squatter = net.createServer(conn => {
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", chunk => {
      received += chunk;
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const clientNonce = parseClientHello(buf.slice(0, nl));
        const serverNonce = generateNonce();
        conn.write(formatServerHello(wrongSecret, clientNonce, serverNonce));
      }
    });
  });
  await new Promise(r => squatter.listen(target, r));
  t.after(() => squatter.close());

  await assert.rejects(
    send(target, { op: "query", v: "1", q: "SELECT Id FROM Account", org: "secret-org" }, 1_000, undefined, { secret: realSecret }),
    err => err.name === "PipeAuthError" && /server proof invalid/.test(err.message)
  );
  // Give the squatter one tick to finish receiving any trailing bytes if there were a bug.
  await new Promise(r => setTimeout(r, 20));
  const lines = received.split("\n").filter(Boolean);
  assert.equal(lines.length, 1, `expected only clientHello, got: ${received}`);
  const hello = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(hello).sort(), ["auth", "clientNonce"]);
  assert.equal(hello.auth, PIPE_AUTH_VERSION);
  assert.doesNotMatch(received, /clientProof|reqMac|query|SELECT|secret-org/);
  assert.ok(!received.includes(realSecret));
});

test("client auth errors preserve DaemonError instances and wrap other thrown values", async t => {
  const env = environment();
  const p = paths(env);
  const target = p.pipeFile ? randomPipeName() : p.socket;
  const secret = generatePipeSecret();
  const connections = new Set();
  const squatter = net.createServer(conn => {
    connections.add(conn);
    conn.on("close", () => connections.delete(conn));
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", chunk => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const clientNonce = parseClientHello(buf.slice(0, nl));
      conn.write(formatServerHello(secret, clientNonce, generateNonce()));
    });
  });
  await new Promise(r => squatter.listen(target, r));
  t.after(() => { for (const conn of connections) conn.destroy(); squatter.close(); });

  const passthrough = new DaemonError("already wrapped");
  const daemonReq = { op: "query", v: "1", toJSON() { throw passthrough; } };
  await assert.rejects(
    send(target, daemonReq, 1_000, undefined, { secret }),
    err => {
      assert.equal(err, passthrough);
      assert.equal(err.name, "Error");
      return true;
    }
  );

  const plainReq = { op: "query", v: "1", toJSON() { throw "plain failure"; } };
  await assert.rejects(
    send(target, plainReq, 1_000, undefined, { secret }),
    err => {
      assert.ok(err instanceof DaemonError);
      assert.equal(err.name, "PipeAuthError");
      assert.equal(err.message, "plain failure");
      assert.equal(err.cause, "plain failure");
      return true;
    }
  );
});

test("Windows call() sends no proof or request bytes to a pipe squatter", { skip: process.platform !== "win32" }, async t => {
  const env = environment();
  const p = paths(env);
  const target = randomPipeName();
  const wrongSecret = generatePipeSecret();
  const realSecret = generatePipeSecret();
  let received = "";
  const squatter = net.createServer(conn => {
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", chunk => {
      received += chunk;
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const clientNonce = parseClientHello(buf.slice(0, nl));
        conn.write(formatServerHello(wrongSecret, clientNonce, generateNonce()));
      }
    });
  });
  await new Promise(r => squatter.listen(target, r));
  writePipeEndpoint(p.pipeFile, { v: PIPE_AUTH_VERSION, pipe: target, secret: realSecret });
  t.after(() => squatter.close());

  await assert.rejects(
    call("query", { q: "SELECT Id FROM Account", org: "secret-org" }, { env, autoStart: false }),
    err => err.name === "PipeAuthError" && /server proof invalid/.test(err.message)
  );
  await new Promise(r => setTimeout(r, 20));
  const lines = received.split("\n").filter(Boolean);
  assert.equal(lines.length, 1, `expected only clientHello, got: ${received}`);
  assert.deepEqual(Object.keys(JSON.parse(lines[0])).sort(), ["auth", "clientNonce"]);
  assert.doesNotMatch(received, /clientProof|reqMac|query|SELECT|secret-org/);
});

test("Windows legacy pipe migration handles status, auto-start, and stop without sending requests", { skip: process.platform !== "win32" }, async t => {
  const makeLegacy = async (env, { delayMs = 0, onRequest, onReply } = {}) => {
    const p = paths(env);
    const received = [];
    const server = net.createServer(conn => {
      conn.setEncoding("utf8");
      let buf = "";
      conn.on("data", chunk => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        const req = JSON.parse(line);
        received.push(req);
        onRequest?.(req, p);
        const reply = () => {
          onReply?.(req, p);
          if (req.op === "stop") {
            conn.end(JSON.stringify({ status: 0, result: { stopping: true } }) + "\n");
            server.close();
          } else {
            conn.end(JSON.stringify({ restart: true }) + "\n");
            server.close();
          }
        };
        if (delayMs > 0) setTimeout(reply, delayMs);
        else reply();
      });
    });
    await new Promise(r => server.listen(p.legacySocket, r));
    t.after(() => server.close());
    return { p, received };
  };

  // status reports not running and sends zero bytes to the legacy pipe.
  {
    const env = environment();
    const { received } = await makeLegacy(env);
    const res = await cli(["status", "--json"], env);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { running: false });
    assert.deepEqual(received, []);
  }

  // explicit start drains the legacy daemon strictly before spawning the new daemon
  // (even when legacy replies slowly and the new daemon publishes fast).
  {
    const env = environment();
    let bootLogExistedAtReply = true;
    let endpointExistedAtReply = true;
    const { p, received } = await makeLegacy(env, {
      delayMs: 150,
      onReply: (_req, pathsInfo) => {
        bootLogExistedAtReply = existsSync(join(pathsInfo.dir, "sfd.boot.log"));
        endpointExistedAtReply = existsSync(pathsInfo.pipeFile);
      }
    });
    t.after(async () => { await cli(["stop"], env); });
    const res = await cli(["start"], env);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(received, [{ op: "ping", v: "migration" }]);
    assert.equal(bootLogExistedAtReply, false);
    assert.equal(endpointExistedAtReply, false);
    const status = await cli(["status", "--json"], env);
    assert.equal(status.status, 0, status.stderr);
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.running, true);
    assert.match(parsed.socket, /^\\\\\.\\pipe\\sfd-[0-9a-f]{32}$/);
    assert.notEqual(parsed.socket, p.legacySocket);
  }

  // stop sends only {op: "stop"} to the legacy pipe.
  {
    const env = environment();
    const { received } = await makeLegacy(env);
    const res = await cli(["stop"], env);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "sfd stopping");
    assert.deepEqual(received, [{ op: "stop" }]);
  }
});

test("drainLegacyPipe is a no-op on POSIX", { skip: process.platform === "win32" }, async () => {
  assert.equal(await drainLegacyPipe(environment()), false);
});

let legacyControlId = 0;
async function legacyControlFixture(t, onRequest, { listen = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sfd-legacy-control-"));
  const posix = process.platform !== "win32";
  const previousCwd = process.cwd();
  if (posix) process.chdir(dir);
  const connections = new Set();
  const received = [];
  let server;
  t.after(async () => {
    for (const conn of connections) conn.destroy();
    if (server) await new Promise(resolve => server.close(resolve));
    if (posix) process.chdir(previousCwd);
    rmSync(dir, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    SFD_RUNTIME_DIR: posix ? `\\\\.\\pipe\\sfd-legacy-control-${process.pid}-${++legacyControlId}` : dir
  };
  const p = paths(env);
  if (listen) {
    server = net.createServer(conn => {
      connections.add(conn);
      conn.on("close", () => connections.delete(conn));
      conn.setEncoding("utf8");
      let buf = "";
      conn.on("data", chunk => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        received.push(req);
        onRequest?.(conn, req);
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(p.legacySocket, resolve);
    });
  }
  return { env, p, received };
}

test("legacy drain sends the migration ping and parses a fragmented reply", async t => {
  const { env, received } = await legacyControlFixture(t, conn => {
    conn.write('{"restart":');
    setTimeout(() => conn.write("true}\n"), 10);
  });
  assert.equal(await drainLegacyPipe(env), true);
  assert.deepEqual(received, [{ op: "ping", v: "migration" }]);
});

test("legacy stop parses a newline-terminated response and sends only stop", async t => {
  const { env, received } = await legacyControlFixture(t, conn => {
    conn.write(JSON.stringify({ status: 0, result: { stopping: true } }) + "\n");
  });
  assert.equal(await stopLegacyPipe(env), true);
  assert.deepEqual(received, [{ op: "stop" }]);
});

test("legacy control returns false for a malformed line reply", async t => {
  const { env } = await legacyControlFixture(t, conn => conn.write("not json\n"));
  assert.equal(await stopLegacyPipe(env), false);
});

test("legacy control returns false when the legacy pipe closes without data", async t => {
  const { env } = await legacyControlFixture(t, conn => conn.end());
  assert.equal(await stopLegacyPipe(env), false);
});

test("legacy control parses a complete reply when the legacy pipe closes", async t => {
  const { env } = await legacyControlFixture(t, conn => {
    conn.end(JSON.stringify({ status: 0, result: { stopping: true } }));
  });
  assert.equal(await stopLegacyPipe(env), true);
});

test("legacy control returns false when the legacy pipe closes with malformed data", async t => {
  const { env } = await legacyControlFixture(t, conn => conn.end("not json"));
  assert.equal(await drainLegacyPipe(env), false);
});

test("legacy control returns false when the legacy pipe is unavailable", async t => {
  const { env } = await legacyControlFixture(t, undefined, { listen: false });
  assert.equal(await drainLegacyPipe(env), false);
});

test("legacy control returns false after the response timeout", async t => {
  const { env } = await legacyControlFixture(t, () => {});
  assert.equal(await drainLegacyPipe(env), false);
});

test("legacy control rejects a leading blank line instead of parsing later JSON", async t => {
  const { env } = await legacyControlFixture(t, conn => {
    conn.end("\n" + JSON.stringify({ restart: true }));
  });
  assert.equal(await drainLegacyPipe(env), false);
});

test("readEndpointRetrying retries transient ACL failures and fails immediately on verdicts", async () => {
  const endpoint = { v: PIPE_AUTH_VERSION, pipe: randomPipeName(), secret: generatePipeSecret() };

  // Retries a transient error and then succeeds.
  {
    let attempts = 0;
    const got = await readEndpointRetrying("fake.pipe.json", {
      deadline: Date.now() + 5_000,
      readEndpoint: () => {
        attempts++;
        if (attempts < 3) throw new PipeAuthError("cmd failed", { transient: true });
        return endpoint;
      }
    });
    assert.deepEqual(got, endpoint);
    assert.equal(attempts, 3);
  }

  // Guarantees at least one retry even when deadline has already passed.
  {
    let attempts = 0;
    const got = await readEndpointRetrying("fake.pipe.json", {
      deadline: Date.now() - 1_000,
      readEndpoint: () => {
        attempts++;
        if (attempts === 1) throw new PipeAuthError("cmd failed", { transient: true });
        return endpoint;
      }
    });
    assert.deepEqual(got, endpoint);
    assert.equal(attempts, 2);
  }

  // Gives up after the guaranteed retry once past the deadline, throwing the last error.
  {
    let attempts = 0;
    await assert.rejects(
      readEndpointRetrying("fake.pipe.json", {
        deadline: Date.now() - 1_000,
        readEndpoint: () => {
          attempts++;
          throw new PipeAuthError(`cmd failed ${attempts}`, { transient: true });
        }
      }),
      err => err instanceof PipeAuthError && err.transient === true && err.message === "cmd failed 2"
    );
    assert.equal(attempts, 2);
  }

  // Gives up after the deadline when retries initially started within the deadline.
  {
    let attempts = 0;
    await assert.rejects(
      readEndpointRetrying("fake.pipe.json", {
        deadline: Date.now() + 80,
        readEndpoint: () => {
          attempts++;
          throw new PipeAuthError("still failing", { transient: true });
        }
      }),
      err => err instanceof PipeAuthError && err.transient === true
    );
    assert.ok(attempts >= 2);
  }

  // Does not retry a non-transient ACL verdict.
  {
    let attempts = 0;
    await assert.rejects(
      readEndpointRetrying("fake.pipe.json", {
        deadline: Date.now() + 5_000,
        readEndpoint: () => {
          attempts++;
          throw new PipeAuthError("grants access to other principals", { transient: false });
        }
      }),
      err => err instanceof PipeAuthError && err.transient === false
    );
    assert.equal(attempts, 1);
  }
});

test("readEndpointRetrying does not start an optional retry when the backoff crosses the deadline", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  let attempts = 0;
  await assert.rejects(
    readEndpointRetrying("fake.pipe.json", {
      deadline: 100,
      readEndpoint: () => {
        attempts++;
        // Fires during the 50 ms backoff that follows this attempt.
        if (attempts === 2) setTimeout(() => { now = 200; }, 0);
        throw new PipeAuthError(`cmd failed ${attempts}`, { transient: true });
      }
    }),
    err => err instanceof PipeAuthError && err.message === "cmd failed 2"
  );
  assert.equal(attempts, 2);
});

test("ensureDaemon still pings with 3000 ms when endpoint read finishes after deadline", async t => {
  const env = environment();
  const p = paths(env);
  const secret = generatePipeSecret();
  const target = p.pipeFile ? randomPipeName() : p.socket;
  const server = net.createServer(conn => {
    conn.setEncoding("utf8");
    let buf = "";
    let phase = "hello";
    let clientNonce, serverNonce;
    conn.on("data", chunk => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (phase === "hello") {
          clientNonce = parseClientHello(line);
          serverNonce = generateNonce();
          conn.write(formatServerHello(secret, clientNonce, serverNonce));
          phase = "proof";
        } else if (phase === "proof") {
          verifyClientProof(line, secret, clientNonce, serverNonce);
          phase = "request";
        } else {
          conn.end(JSON.stringify({ status: 0, result: "pong" }) + "\n");
          return;
        }
      }
    });
  });
  await new Promise(r => server.listen(target, r));
  t.after(() => server.close());

  const timer = t.mock.method(globalThis, "setTimeout");
  let spawns = 0;
  let observedPingTimeoutMs;
  const res = await ensureDaemon({ ...p, pipeFile: join(p.dir, "sfd.pipe.json") }, 20, {
    env,
    spawnDaemon: () => { spawns++; },
    readEndpoint: async () => {
      await new Promise(r => setTimeout(r, 80));
      return { v: PIPE_AUTH_VERSION, pipe: target, secret };
    },
    ping: (socket, req, timeoutMs, auth) => {
      observedPingTimeoutMs = timeoutMs;
      return send(socket, req, timeoutMs, undefined, auth);
    }
  });
  assert.deepEqual(res, { status: 0, result: "pong" });
  assert.equal(spawns, 0);
  assert.equal(observedPingTimeoutMs, 3000, "ping must get its own 3000 ms budget");
  assert.ok(timer.mock.calls.some(c => c.arguments[1] === 3000), "send must arm its 3000 ms timer");
});

test("ensureDaemon single-flights ten concurrent cold starts through sfd.spawn.lock", async () => {
  const env = environment();
  const p = paths(env);
  const lockPath = join(p.dir, SPAWN_LOCK_FILE);
  let spawns = 0;
  let daemonUp = false;
  let resolveStarted;
  const started = new Promise(r => { resolveStarted = r; });

  const results = await Promise.all(Array.from({ length: 10 }, () =>
    ensureDaemon(p, 5_000, {
      env,
      pollMs: 10,
      spawnDaemon: () => {
        spawns++;
        setTimeout(() => { daemonUp = true; resolveStarted(); }, 40);
      },
      readEndpoint: () => {
        if (!daemonUp) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return { v: PIPE_AUTH_VERSION, pipe: randomPipeName(), secret: generatePipeSecret() };
      },
      ping: async () => {
        if (!daemonUp) throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" });
        return { status: 0, result: "pong" };
      }
    })
  ));

  await started;
  assert.equal(spawns, 1);
  assert.equal(existsSync(lockPath), false);
  for (const r of results) assert.deepEqual(r, { status: 0, result: "pong" });
});

test("ensureDaemon waiter takes over after a dead owner or failed start, and times out without spawning on a live owner", async () => {
  // Dead owner lock is reclaimed and the daemon is spawned once.
  {
    const env = environment();
    const p = paths(env);
    const lockPath = join(p.dir, SPAWN_LOCK_FILE);
    writeFileSync(lockPath, JSON.stringify({ pid: 999999999, token: "dead", startedAt: Date.now() - 60_000 }));
    let spawns = 0;
    let daemonUp = false;
    const res = await ensureDaemon(p, 5_000, {
      env,
      pollMs: 10,
      spawnDaemon: () => { spawns++; daemonUp = true; },
      readEndpoint: () => {
        if (!daemonUp) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return { v: PIPE_AUTH_VERSION, pipe: randomPipeName(), secret: generatePipeSecret() };
      },
      ping: async () => {
        if (!daemonUp) throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" });
        return { status: 0, result: "recovered" };
      }
    });
    assert.deepEqual(res, { status: 0, result: "recovered" });
    assert.equal(spawns, 1);
    assert.equal(existsSync(lockPath), false);
  }

  // Failed start releases the lock so a waiter takes over and spawns.
  {
    const env = environment();
    const p = paths(env);
    const lockPath = join(p.dir, SPAWN_LOCK_FILE);
    let spawns = 0;
    let daemonUp = false;
    let firstSpawnStarted;
    const failEntered = new Promise(r => { firstSpawnStarted = r; });

    const first = ensureDaemon(p, 5_000, {
      env,
      pollMs: 10,
      spawnDaemon: () => {
        spawns++;
        firstSpawnStarted();
        throw new Error("spawn failed");
      },
      readEndpoint: () => {
        if (!daemonUp) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return { v: PIPE_AUTH_VERSION, pipe: randomPipeName(), secret: generatePipeSecret() };
      },
      ping: async () => {
        if (!daemonUp) throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" });
        return { status: 0, result: "ok" };
      }
    });

    await failEntered;
    const waiter = ensureDaemon(p, 5_000, {
      env,
      pollMs: 10,
      spawnDaemon: () => { spawns++; daemonUp = true; },
      readEndpoint: () => {
        if (!daemonUp) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return { v: PIPE_AUTH_VERSION, pipe: randomPipeName(), secret: generatePipeSecret() };
      },
      ping: async () => {
        if (!daemonUp) throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" });
        return { status: 0, result: "taken-over" };
      }
    });

    await assert.rejects(first, /spawn failed/);
    assert.deepEqual(await waiter, { status: 0, result: "taken-over" });
    assert.equal(spawns, 2);
    assert.equal(existsSync(lockPath), false);
  }

  // Waiter gives up at its deadline without spawning while a live owner holds the lock.
  {
    const env = environment();
    const p = paths(env);
    const lockPath = join(p.dir, SPAWN_LOCK_FILE);
    const liveLock = await acquireStartLock(lockPath);
    let spawns = 0;
    try {
      await assert.rejects(
        ensureDaemon(p, 80, {
          env,
          pollMs: 10,
          spawnDaemon: () => { spawns++; },
          readEndpoint: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
          ping: async () => { throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" }); }
        }),
        err => err instanceof DaemonError && /sfd did not start within 80 ms/.test(err.message)
      );
      assert.equal(spawns, 0);
      assert.equal(liveLock.isHeld(), true);
    } finally {
      liveLock.release();
    }
  }
});

test("ensureDaemon does not treat a restart response as a started daemon", async () => {
  const env = environment();
  const p = paths(env);
  let spawns = 0;
  let version = "old";

  const res = await ensureDaemon(p, 5_000, {
    env,
    pollMs: 10,
    spawnDaemon: () => {
      spawns++;
      setTimeout(() => { version = "new"; }, 30);
    },
    readEndpoint: () => ({ v: PIPE_AUTH_VERSION, pipe: randomPipeName(), secret: generatePipeSecret() }),
    ping: async () => version === "old" ? { restart: true } : { status: 0, result: "fresh" }
  });

  assert.equal(spawns, 1);
  assert.deepEqual(res, { status: 0, result: "fresh" });
});

test("ensureDaemon skips spawning when the daemon starts answering before the lock is won", async () => {
  const env = environment();
  const p = paths(env);
  let spawns = 0;
  const res = await ensureDaemon(p, 5_000, {
    env,
    pollMs: 10,
    spawnDaemon: () => { spawns++; },
    readEndpoint: () => ({ v: PIPE_AUTH_VERSION, pipe: randomPipeName(), secret: generatePipeSecret() }),
    ping: async () => ({ status: 0, result: "already-up" })
  });
  assert.equal(spawns, 0);
  assert.deepEqual(res, { status: 0, result: "already-up" });
});

// Windows runtime paths name an endpoint file, so tests with a mocked ping must
// also stub the read or the probe fails with ENOENT before reaching the ping.
const readyEndpoint = () => ({ v: PIPE_AUTH_VERSION, pipe: randomPipeName(), secret: generatePipeSecret() });

test("ensureDaemon releases the spawn lock on early child exit or error so a polling waiter takes over", async () => {
  // Waiter is already polling when the holder's spawned child exits non-zero.
  {
    const env = environment();
    const p = paths(env);
    const lockPath = join(p.dir, SPAWN_LOCK_FILE);
    const firstChild = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    let spawns = 0;
    let daemonUp = false;
    let resolveHolderSpawned;
    const holderSpawned = new Promise(r => { resolveHolderSpawned = r; });
    let resolveWaiterPolled;
    const waiterPolled = new Promise(r => { resolveWaiterPolled = r; });

    const holder = ensureDaemon(p, 5_000, {
      env,
      readEndpoint: readyEndpoint,
      pollMs: 2_000,
      spawnDaemon: () => {
        spawns++;
        resolveHolderSpawned();
        return firstChild;
      },
      ping: async () => {
        if (!daemonUp) throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" });
        return { status: 0, result: "ok" };
      }
    });

    await holderSpawned;
    assert.equal(existsSync(lockPath), true);

    const waiter = ensureDaemon(p, 5_000, {
      env,
      readEndpoint: readyEndpoint,
      pollMs: 15,
      spawnDaemon: () => {
        spawns++;
        daemonUp = true;
      },
      ping: async () => {
        if (!daemonUp) {
          resolveWaiterPolled();
          throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" });
        }
        return { status: 0, result: "taken-over-after-exit" };
      }
    });

    await waiterPolled;
    firstChild.exitCode = 1;
    firstChild.emit("exit", 1, null);

    await assert.rejects(holder, err => err instanceof DaemonError && /exited before starting \(code 1\)/.test(err.message));
    assert.deepEqual(await waiter, { status: 0, result: "taken-over-after-exit" });
    assert.equal(spawns, 2);
    assert.equal(existsSync(lockPath), false);
    assert.equal(firstChild.listenerCount("error"), 0);
    assert.equal(firstChild.listenerCount("exit"), 0);
  }

  // Async child startup error releases the lock immediately.
  {
    const env = environment();
    const p = paths(env);
    const lockPath = join(p.dir, SPAWN_LOCK_FILE);
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    const startedAt = Date.now();
    const holder = ensureDaemon(p, 5_000, {
      env,
      readEndpoint: readyEndpoint,
      pollMs: 2_000,
      spawnDaemon: () => {
        setTimeout(() => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })), 10);
        return child;
      },
      ping: async () => { throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" }); }
    });

    await assert.rejects(holder, err => err instanceof DaemonError && /failed to start \(spawn ENOENT\)/.test(err.message));
    assert.ok(Date.now() - startedAt < 1_000, "holder must not wait for its poll sleep or deadline after spawn error");
    assert.equal(existsSync(lockPath), false);
    assert.equal(child.listenerCount("error"), 0);
    assert.equal(child.listenerCount("exit"), 0);
  }

  // Exit code 0 probes again, so a daemon that won election (AlreadyRunning) succeeds.
  {
    const env = environment();
    const p = paths(env);
    const lockPath = join(p.dir, SPAWN_LOCK_FILE);
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    let daemonUp = false;
    const res = await ensureDaemon(p, 5_000, {
      env,
      readEndpoint: readyEndpoint,
      pollMs: 2_000,
      spawnDaemon: () => {
        setTimeout(() => {
          daemonUp = true;
          child.exitCode = 0;
          child.emit("exit", 0, null);
        }, 10);
        return child;
      },
      ping: async () => {
        if (!daemonUp) throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" });
        return { status: 0, result: "already-running" };
      }
    });
    assert.deepEqual(res, { status: 0, result: "already-running" });
    assert.equal(existsSync(lockPath), false);
    assert.equal(child.listenerCount("error"), 0);
    assert.equal(child.listenerCount("exit"), 0);
  }
});

test("ensureDaemon spawns again when a daemon exits 0 and nothing answers, until the deadline", async () => {
  const env = environment();
  const p = paths(env);
  const lockPath = join(p.dir, SPAWN_LOCK_FILE);
  const children = [];
  const exitZero = () => {
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    children.push(child);
    setTimeout(() => {
      child.exitCode = 0;
      child.emit("exit", 0, null);
    }, 5);
    return child;
  };
  let daemonUp = false;
  const ping = async () => {
    if (!daemonUp) throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" });
    return { status: 0, result: "second-daemon" };
  };

  // The first daemon is gone before this caller reaches it; the second answers.
  const res = await ensureDaemon(p, 5_000, {
    env,
    readEndpoint: readyEndpoint,
    ping,
    pollMs: 5,
    spawnDaemon: () => {
      if (children.length === 0) return exitZero();
      daemonUp = true;
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
      children.push(child);
      return child;
    }
  });
  assert.deepEqual(res, { status: 0, result: "second-daemon" });
  assert.equal(children.length, 2);
  assert.equal(existsSync(lockPath), false);

  // Every daemon exits 0 and none answers: keep trying, then report the timeout.
  children.length = 0;
  daemonUp = false;
  await assert.rejects(
    ensureDaemon(p, 200, { env, readEndpoint: readyEndpoint, ping, pollMs: 5, spawnDaemon: exitZero }),
    err => err instanceof DaemonError && /did not start within 200 ms \(ECONNREFUSED\)/.test(err.message)
  );
  assert.ok(children.length > 1, `spawned ${children.length}`);
  assert.equal(existsSync(lockPath), false);
  for (const child of children) assert.equal(child.listenerCount("exit"), 0);
});

test("ensureDaemon interrupts a pending readiness probe when the spawned child fails, so a waiter takes over", { timeout: 15_000 }, async () => {
  const failures = [
    {
      message: /exited before starting \(code 1\)/,
      fail: child => { child.exitCode = 1; child.emit("exit", 1, null); }
    },
    {
      message: /failed to start \(spawn ENOENT\)/,
      fail: child => { child.emit("error", new Error("spawn ENOENT")); }
    }
  ];
  for (const { message, fail } of failures) {
    const env = environment();
    const p = paths(env);
    const lockPath = join(p.dir, SPAWN_LOCK_FILE);
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    const notUp = () => Object.assign(new Error("not up"), { code: "ECONNREFUSED" });
    let spawned = false;
    let daemonUp = false;
    let markProbePending;
    const probePending = new Promise(r => { markProbePending = r; });
    let markWaiterPolled;
    const waiterPolled = new Promise(r => { markWaiterPolled = r; });

    const holder = ensureDaemon(p, 5_000, {
      env,
      readEndpoint: readyEndpoint,
      pollMs: 15,
      spawnDaemon: () => { spawned = true; return child; },
      ping: () => {
        if (!spawned) return Promise.reject(notUp());
        markProbePending();
        return new Promise(() => {}); // the readiness probe never settles
      }
    });
    await probePending;

    const waiter = ensureDaemon(p, 5_000, {
      env,
      readEndpoint: readyEndpoint,
      pollMs: 15,
      spawnDaemon: () => { daemonUp = true; },
      ping: async () => {
        if (!daemonUp) {
          markWaiterPolled();
          throw notUp();
        }
        return { status: 0, result: "taken-over" };
      }
    });
    await waiterPolled;
    fail(child);

    await assert.rejects(holder, err => err instanceof DaemonError && message.test(err.message));
    assert.deepEqual(await waiter, { status: 0, result: "taken-over" });
    assert.equal(existsSync(lockPath), false);
    assert.equal(child.listenerCount("error"), 0);
    assert.equal(child.listenerCount("exit"), 0);
  }
});

test("ensureDaemon does not start a fresh endpoint check when poll sleep crosses the deadline", async t => {
  // Waiter path.
  {
    const env = environment();
    const p = paths(env);
    const lockPath = join(p.dir, SPAWN_LOCK_FILE);
    const liveLock = await acquireStartLock(lockPath);
    let now = 0;
    const nowMock = t.mock.method(Date, "now", () => now);
    let readAttempts = 0;
    try {
      await assert.rejects(
        ensureDaemon({ ...p, pipeFile: join(p.dir, "sfd.pipe.json") }, 100, {
          env,
          pollMs: 20,
          readEndpoint: () => {
            readAttempts++;
            // Advance clock past deadline during the poll sleep that follows this attempt.
            if (readAttempts === 1) setTimeout(() => { now = 150; }, 0);
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          },
          ping: async () => { throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" }); }
        }),
        err => err instanceof DaemonError && /sfd did not start within 100 ms/.test(err.message)
      );
      assert.equal(readAttempts, 1);
    } finally {
      nowMock.mock.restore();
      liveLock.release();
    }
  }

  // Holder path.
  {
    const env = environment();
    const p = paths(env);
    let now = 0;
    t.mock.method(Date, "now", () => now);
    let readAttempts = 0;
    let spawns = 0;
    await assert.rejects(
      ensureDaemon({ ...p, pipeFile: join(p.dir, "sfd.pipe.json") }, 100, {
        env,
        pollMs: 20,
        spawnDaemon: () => { spawns++; },
        readEndpoint: () => {
          readAttempts++;
          // Advance clock past deadline during the poll sleep after the first post-spawn probe.
          if (readAttempts === 2) setTimeout(() => { now = 150; }, 0);
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
        ping: async () => { throw Object.assign(new Error("not up"), { code: "ECONNREFUSED" }); }
      }),
      err => err instanceof DaemonError && /sfd did not start within 100 ms/.test(err.message)
    );
    assert.equal(spawns, 1);
    assert.equal(readAttempts, 2);
  }
});

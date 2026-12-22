import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { call, drainLegacyPipe, isRunning, send, startDaemon, DaemonError } from "../src/client.mjs";
import { startServer } from "../src/server.mjs";
import { paths } from "../src/paths.mjs";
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

for (const command of ["status", "start", "reload", "stop"]) {
  test(`${command} handles a daemon with a different protocol`, async t => {
    const env = environment();
    const p = paths(env);
    const old = await startServer({ socket: p.socket, pipeFile: p.pipeFile, version: "old", handlers: {} });
    t.after(async () => { old.drain("test"); await cli(["stop"], env); });
    const result = await cli([command, "--json"], env);
    assert.equal(result.status, 0, result.stderr);
    if (command === "status") assert.equal(JSON.parse(result.stdout).running, true);
    if (command === "start") assert.equal(await isRunning(env), true);
    if (command === "reload") assert.match(result.stdout, /reloaded/);
    if (command === "stop") assert.equal(await isRunning(env), false);
  });
}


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

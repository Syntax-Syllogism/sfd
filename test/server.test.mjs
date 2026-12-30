import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlreadyRunning, startServer } from "../src/server.mjs";
import { createJobStore } from "../src/jobs.mjs";
import { socketPath as socketFor } from "../src/paths.mjs";
import {
  PIPE_AUTH_FILE,
  formatClientHello,
  formatClientProof,
  generateNonce,
  readPipeEndpoint,
  verifyServerHello
} from "../src/pipe-auth.mjs";

const windows = process.platform === "win32";
const makeRuntime = () => mkdtempSync(join(tmpdir(), "sfd-srv-"));
const socketPath = () => socketFor(makeRuntime());

function authOf(target) {
  if (!windows) return undefined;
  return typeof target === "string" ? undefined : target.auth;
}

function rawSend(target, line, { split = false, onReady } = {}) {
  const socket = typeof target === "string" ? target : target.socket;
  const auth = authOf(target);
  return new Promise((resolve, reject) => {
    const conn = net.connect(socket);
    conn.setEncoding("utf8");
    const writeLine = () => {
      if (onReady) { onReady(conn); return; }
      if (split) {
        const bytes = Buffer.from(line + "\n");
        const at = bytes.indexOf(Buffer.from("é")) + 1;
        conn.write(bytes.subarray(0, at));
        setTimeout(() => conn.write(bytes.subarray(at)), 20);
      } else {
        conn.write(line + "\n");
      }
    };
    let buf = "";
    let phase = auth ? "challenge" : "response";
    const clientNonce = auth ? generateNonce() : undefined;
    conn.on("connect", () => {
      if (auth && clientNonce) conn.write(formatClientHello(clientNonce));
      else writeLine();
    });
    conn.on("data", c => {
      buf += c;
      if (phase === "challenge") {
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const challenge = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const serverNonce = verifyServerHello(challenge, auth.secret, clientNonce);
        conn.write(formatClientProof(auth.secret, clientNonce, serverNonce, line));
        phase = "response";
        writeLine();
      }
    });
    conn.on("end", () => resolve(buf));
    conn.on("error", reject);
  });
}

async function send(target, req) {
  return JSON.parse(await rawSend(target, JSON.stringify(req)));
}

function connectAndSend(target, line) {
  const socket = typeof target === "string" ? target : target.socket;
  const auth = authOf(target);
  const conn = net.connect(socket);
  conn.setEncoding("utf8");
  if (!auth) {
    conn.once("connect", () => conn.write(line + "\n"));
    return conn;
  }
  const clientNonce = generateNonce();
  let buf = "";
  let done = false;
  conn.once("connect", () => conn.write(formatClientHello(clientNonce)));
  conn.on("data", c => {
    if (done) return;
    buf += c;
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    done = true;
    const serverNonce = verifyServerHello(buf.slice(0, nl), auth.secret, clientNonce);
    conn.write(formatClientProof(auth.secret, clientNonce, serverNonce, line) + line + "\n");
  });
  return conn;
}

async function server(t, opts = {}) {
  const dir = makeRuntime();
  const socket = socketFor(dir);
  const pipeFile = windows ? join(dir, PIPE_AUTH_FILE) : undefined;
  const exits = [];
  const s = await startServer({ socket, pipeFile, version: "1", handlers: {}, onExit: r => exits.push(r), ...opts });
  t.after(() => s.drain("test"));
  const auth = pipeFile ? readPipeEndpoint(pipeFile, { checkAcl: false }) : undefined;
  return { socket: s.socket, pipeFile, auth, exits, ...s };
}

test("dispatches to handlers and reports their errors", async t => {
  const handlers = {
    echo: async req => ({ got: req.x }),
    boom: async () => { throw Object.assign(new Error("bad"), { name: "BadThing", errorCode: "E1" }); }
  };
  const srv = await server(t, { handlers });
  if (!windows) assert.equal(statSync(srv.socket).mode & 0o777, 0o600);
  assert.deepEqual(await send(srv, { op: "echo", v: "1", x: 5 }), { status: 0, result: { got: 5 } });
  assert.deepEqual(await send(srv, { op: "boom", v: "1" }), { status: 1, name: "BadThing", message: "bad", errorCode: "E1" });
  assert.equal((await send(srv, { op: "nope", v: "1" })).name, "UnknownOperation");
});

test("a version mismatch asks for a restart and drains the server", async t => {
  const srv = await server(t);
  assert.deepEqual(await send(srv, { op: "echo", v: "2" }), { restart: true });
  if (!windows) assert.equal(existsSync(srv.socket), false);
  assert.deepEqual(srv.exits, ["version"]);
});

test("stop drains, and an in-flight request finishes before exit", async t => {
  let release;
  const handlers = { slow: () => new Promise(r => (release = r)) };
  const srv = await server(t, { handlers });
  const slow = send(srv, { op: "slow", v: "1" });
  while (!release) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(await send(srv, { op: "stop" }), { status: 0, result: { stopping: true } });
  assert.deepEqual(srv.exits, []);
  release("done");
  assert.deepEqual(await slow, { status: 0, result: "done" });
  assert.deepEqual(srv.exits, ["stop"]);
});

test("a stale install drains after the current request", async t => {
  const srv = await server(t, { handlers: { ping: async () => "pong" }, isStale: () => true });
  assert.deepEqual(await send(srv, { op: "ping", v: "1" }), { status: 0, result: "pong" });
  assert.deepEqual(srv.exits, ["stale"]);
});

test("idle timeout drains", async t => {
  const { exits } = await server(t, { idleMs: 20 });
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(exits, ["idle"]);
});

test("idle timeout re-arms while background work remains and drains after it clears", async t => {
  let background = true;
  let checks = 0;
  const srv = await server(t, { idleMs: 20, hasBackgroundWork: () => { checks++; return background; } });
  for (let i = 0; i < 200 && checks < 2; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(checks >= 2, `expected the idle timer to re-arm, saw ${checks} check(s)`);
  assert.deepEqual(srv.exits, []);
  background = false;
  for (let i = 0; i < 200 && srv.exits.length === 0; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(srv.exits, ["idle"]);
});

test("refuses a live socket and replaces a dead one", async t => {
  const { socket, pipeFile } = await server(t);
  await assert.rejects(startServer({ socket, pipeFile, version: "1", handlers: {} }), AlreadyRunning);
  // Named pipes vanish with their owner, so there is no stale file to replace on Windows.
  if (windows) return;

  const dead = socketPath();
  writeFileSync(dead, "");
  const s = await startServer({ socket: dead, version: "1", handlers: { ping: async () => 1 } });
  t.after(() => s.drain("test"));
  assert.deepEqual(await send(dead, { op: "ping", v: "1" }), { status: 0, result: 1 });
});

test("server preserves a multibyte request split between writes", async t => {
  const srv = await server(t, { handlers: { echo: async req => req.body } });
  const response = JSON.parse(await rawSend(srv, JSON.stringify({ op: "echo", v: "1", body: "café ☕" }), { split: true }));
  assert.equal(response.result, "café ☕");
});


test("server emits event lines before the final response", async t => {
  const srv = await server(t, { handlers: { stream: async (req, { emit }) => {
    emit({ event: "progress", phase: "start" }); return "done";
  } } });
  const body = await rawSend(srv, '{"op":"stream","v":"1"}');
  const lines = body.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(lines, [{event:"progress",phase:"start"},{status:0,result:"done"}]);
});

test("client disconnect aborts an active handler", async t => {
  let entered, aborted;
  const started = new Promise(r => { entered = r; });
  const cancelled = new Promise(r => { aborted = r; });
  const srv = await server(t, { handlers: { slow: async (req, { signal }) => {
    entered(); await new Promise(r => signal.addEventListener("abort", () => { aborted(); r(); }, {once:true}));
    return "cancelled";
  } } });
  const conn = connectAndSend(srv, '{"op":"slow","v":"1"}');
  await started; conn.destroy(); await cancelled;
});


test("disconnecting an abortable handler releases active work and permits idle drain", async t => {
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const srv = await server(t, { idleMs: 40, handlers: { slow: async (_req, { signal }) => {
    entered();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("disconnected")), { once: true }));
  } } });
  const conn = connectAndSend(srv, '{"op":"slow","v":"1"}');
  await started;
  conn.destroy();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(srv.exits, ["idle"]);
});

test("malformed requests and prototype keys cannot drain or dispatch", async t => {
  const srv = await server(t, { handlers: { echo: async () => "ok" } });
  for (const line of ["null", "1", '"x"', "[]", "{}", '{"op":null}', '{"op":1}', '{"op":"echo"}', '{"op":"echo","v":1}', '{"op":"echo","v":null}', '{"op":"stop","v":1}', "{", ""]) {
    assert.equal(JSON.parse(await rawSend(srv, line)).name, "BadRequest");
    assert.equal((await send(srv, { op: "echo", v: "1" })).result, "ok");
  }
  for (const op of ["constructor", "__proto__"]) assert.equal((await send(srv, { op, v: "1" })).name, "UnknownOperation");
  assert.deepEqual(srv.exits, []);
});

test("serialization failure releases the active request and idles", async t => {
  const circular = {}; circular.self = circular;
  const srv = await server(t, { idleMs: 50, handlers: { circular: async () => circular } });
  assert.equal((await send(srv, { op: "circular", v: "1" })).name, "SerializeError");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(srv.exits, ["idle"]);
});

test("oversized and incomplete frames do not prevent idle", async t => {
  const srv = await server(t, { maxRequestBytes: 1024, readTimeoutMs: 30, idleMs: 150, handlers: { echo: async () => "ok" } });
  assert.equal((await send(srv, { op: "echo", v: "1", body: "x".repeat(1024) })).message, "Request too large");
  assert.equal((await send(srv, { op: "echo", v: "1" })).result, "ok");
  await new Promise((resolve, reject) => {
    const conn = net.connect(srv.socket, () => conn.write("partial"));
    conn.on("close", resolve); conn.on("error", reject);
  });
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.deepEqual(srv.exits, ["idle"]);
});


test("access logs contain timing and errors without request payloads", async t => {
  const records = [];
  const log = { info: (msg, fields) => records.push({ msg, ...fields }), warn: (msg, fields) => records.push({ msg, ...fields }), child: fields => ({ info: (msg, more) => records.push({ msg, ...fields, ...more }) }) };
  const srv = await server(t, { log, handlers: {
    query: async (_req, transport) => { transport.log.info("handler"); return 1; },
    boom: async () => { throw new TypeError("secret error message"); }
  } });
  await send(srv, { op: "query", v: "1", org: "alias", q: "secret query", body: "secret body" });
  await send(srv, { op: "boom", v: "1" });
  const access = records.filter(record => record.msg === "request");
  assert.equal(access.length, 2); assert.equal(access[0].status, 0);
  assert.equal(access[0].qLen, 12); assert.equal(access[0].op, "query");
  assert.equal(typeof access[0].ms, "number");
  // Named-pipe daemons log their election first, so find the handler line by message.
  assert.equal(records.find(record => record.msg === "handler").reqId, access[0].reqId);
  assert.equal(access[1].status, 1); assert.equal(access[1].error, "TypeError");
  assert.doesNotMatch(JSON.stringify(records), /secret/);
});

const until = async predicate => {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(predicate(), "condition not reached");
};
const settle = () => new Promise(r => setTimeout(r, 150));

for (const reason of ["version", "stale"]) {
  test(`a ${reason} drain waits for running jobs`, async t => {
    let running = true;
    const srv = await server(t, { handlers: { echo: async () => "ok" }, hasBackgroundWork: () => running, isStale: () => reason === "stale" });
    await send(srv, { op: "echo", v: reason === "version" ? "2" : "1" });
    // The endpoint is free at once, so a replacement can bind while the jobs finish.
    if (!windows) assert.equal(existsSync(srv.socket), false);
    await settle();
    assert.deepEqual(srv.exits, []);
    running = false;
    await until(() => srv.exits.length > 0);
    assert.deepEqual(srv.exits, [reason]);
  });
}

test("the drain cap answers a job wait before exit, even if the job ignores the abort", { timeout: 10_000 }, async t => {
  const jobs = createJobStore();
  const { jobId } = jobs.start({ op: "deploy", org: "dev", run: () => new Promise(() => {}) });
  let waiting = false;
  const srv = await server(t, { drainCapMs: 200,
    hasBackgroundWork: () => jobs.activeCount() > 0,
    onDrainDeadline: () => jobs.shutdown(),
    handlers: { jobWait: () => { waiting = true; return jobs.wait(jobId); } } });
  const wait = send(srv, { op: "jobWait", v: "1" });
  await until(() => waiting);
  await send(srv, { op: "echo", v: "2" });
  assert.deepEqual(srv.exits, []);
  assert.equal((await wait).name, "Aborted");
  await until(() => srv.exits.length > 0);
  assert.deepEqual(srv.exits, ["version"]);
});

test("the drain cap aborts running jobs while an in-flight request goes on to finish", async t => {
  const jobs = createJobStore();
  let aborted = false;
  const { jobId } = jobs.start({ op: "deploy", org: "dev", run: ctx => new Promise((_resolve, reject) => {
    ctx.signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }, { once: true });
  }) });
  let release;
  let waiting = false;
  const srv = await server(t, { drainCapMs: 200,
    hasBackgroundWork: () => jobs.activeCount() > 0,
    onDrainDeadline: () => jobs.shutdown(),
    handlers: {
      slow: () => new Promise(r => (release = r)),
      jobWait: () => { waiting = true; return jobs.wait(jobId); }
    } });
  const slow = send(srv, { op: "slow", v: "1" });
  const wait = send(srv, { op: "jobWait", v: "1" });
  await until(() => release && waiting);
  await send(srv, { op: "echo", v: "2" });
  assert.equal(aborted, false);
  await until(() => aborted);
  assert.equal((await wait).name, "Aborted");
  await settle();
  assert.deepEqual(srv.exits, []);
  release("done");
  assert.deepEqual(await slow, { status: 0, result: "done" });
  await until(() => srv.exits.length > 0);
  assert.deepEqual(srv.exits, ["version"]);
});

for (const jobAtDrain of [false, true]) {
  test(`a job submitted after the drain cap is rejected (${jobAtDrain ? "last job ended before the cap" : "no job at drain"})`, { timeout: 10_000 }, async t => {
    const jobs = createJobStore();
    let finish;
    if (jobAtDrain) jobs.start({ op: "deploy", org: "dev", run: () => new Promise(r => (finish = r)) });
    let approve;
    let ran = false;
    let capped = false;
    const srv = await server(t, { drainCapMs: 200,
      hasBackgroundWork: () => jobs.activeCount() > 0,
      onDrainDeadline: () => { capped = true; jobs.shutdown(); },
      handlers: { deploy: async () => {
        await new Promise(r => (approve = r)); // stands in for a slow policy check
        return jobs.start({ op: "deploy", org: "dev", run: async () => { ran = true; } });
      } } });
    t.after(() => approve?.()); // so a failed assertion cannot leave the request open
    const late = send(srv, { op: "deploy", v: "1" });
    await until(() => approve);
    await send(srv, { op: "echo", v: "2" });
    finish?.();
    await until(() => capped);
    assert.deepEqual(srv.exits, []);
    approve();
    assert.equal((await late).name, "Aborted");
    assert.equal(ran, false);
    await until(() => srv.exits.length > 0);
    assert.deepEqual(srv.exits, ["version"]);
  });
}

for (const reason of ["stop", "signal"]) {
  test(`${reason} ends a drain that is waiting for jobs`, async t => {
    const srv = await server(t, { hasBackgroundWork: () => true });
    await send(srv, { op: "echo", v: "2" });
    assert.deepEqual(srv.exits, []);
    srv.drain(reason);
    assert.deepEqual(srv.exits, [reason]);
  });
}

for (const stale of [false, true]) {
  test(`looking at jobs does not drain a daemon that has running jobs (${stale ? "stale install" : "version mismatch"})`, async t => {
    let drained = false;
    const ops = ["jobStatus", "jobWait", "jobList", "jobCancel", "status"];
    const handlers = Object.fromEntries([...ops, "ping"].map(op => [op, async () => op]));
    const srv = await server(t, { handlers, hasBackgroundWork: () => true, isStale: () => stale, onDrain: () => { drained = true; } });
    const v = stale ? "1" : "2";
    for (const req of [...ops.map(op => ({ op })), { op: "ping", passive: true }]) {
      const res = await send(srv, { ...req, v });
      assert.deepEqual(res, stale ? { status: 0, result: req.op } : { restart: true });
    }
    assert.equal(drained, false);
    await send(srv, { op: "ping", v });
    assert.equal(drained, true);
  });
}

test("a passive ping never drains an idle daemon, and a malformed request never drains a stale one", async t => {
  let drained = false;
  const srv = await server(t, { isStale: () => true, onDrain: () => { drained = true; } });
  assert.deepEqual(await send(srv, { op: "ping", v: "2", passive: true }), { restart: true });
  assert.equal(JSON.parse(await rawSend(srv, "{")).name, "BadRequest");
  assert.equal(drained, false);
});

test("a parseable request without a usable protocol version never drains a daemon running a job", async t => {
  let drained = false;
  const srv = await server(t, { isStale: () => true, hasBackgroundWork: () => true, onDrain: () => { drained = true; } });
  for (const line of ['{"op":"ping"}', '{"op":"deploy","v":2}', '{"op":"jobStatus","v":null}', '{"op":"stop","v":{}}']) {
    assert.equal(JSON.parse(await rawSend(srv, line)).name, "BadRequest", line);
  }
  assert.equal(drained, false);
  assert.deepEqual(srv.exits, []);
});

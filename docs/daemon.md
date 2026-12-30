---
title: Daemon
description: "The sfd daemon: its socket protocol, request limits, shutdown and crash safety."
---

The sfd daemon is a long-lived process that answers client requests over a local
socket. The client starts it detached on first use. This guide covers how it
frames and validates requests, how it counts work and drains, how it handles
signals and unexpected errors, and what an agent must keep true when changing it.
The user-facing lifecycle (when the daemon exits, how auth changes are picked
up) is in the README's "Daemon lifecycle" section.

Source: `src/server.mjs` (socket server: framing, envelope validation, dispatch,
the active count, the per-connection abort signal, idle and drain), `src/daemon.mjs` (entry point: process error
handlers, handler and supervisor wiring, logger, signal drain, pid file), `src/client.mjs`
(writes one request line, the cold-start coordination in `ensureDaemon()` and the
endpoint read retry), `src/paths.mjs` (runtime directory, socket, pid and log
locations), `src/pipe-auth.mjs` (Windows named pipe mutual authentication, endpoint
file handling and ACL checks), and the worker eviction in `src/plugin/supervisor.mjs`. Tests:
`test/server.test.mjs` (protocol, against an in-process server), `test/cli.test.mjs`
(end to end, including a SIGTERM drain), `test/plugin-worker.test.mjs` (worker
replacement), `test/paths.test.mjs` (runtime directory checks and memoization),
`test/pipe-auth.test.mjs` (mutual HMAC auth, SDDL/ACL parsing and endpoint file checks) and
`test/client.test.mjs` (boot log truncation at spawn, client single-flight coordination). The daemon log, its access
records and rotation are in [logging.md](logging.md).

## Files and runtime state

| File | Location | Notes |
| --- | --- | --- |
| Socket `sfd.sock` | `$XDG_RUNTIME_DIR/sfd-<uid>/` or the system temp directory | Directory mode `0700`, socket mode `0600`. Removed when the server drains. A dead socket left by a crash is replaced on the next start. |
| Named pipe | `\\.\pipe\sfd-<32-hex>` on Windows | Generated randomly per daemon start (128 bits) and recorded in `sfd.pipe.json`. Disappears with its owner, so it is never unlinked. Protected by mutual HMAC-SHA256 authentication because libuv creates pipes with Windows' default DACL (see [Windows named pipe security](#windows-named-pipe-security)). |
| Pipe endpoint `sfd.pipe.json` | Runtime directory on Windows (`%LOCALAPPDATA%\sfd\`) | Holds `{v: 1, pipe, secret}` (random pipe name and 256-bit IPC secret, never a Salesforce token). Created via temp file with a protected user-only ACL applied and verified before writing secret bytes, then atomically renamed. Removed on exit under `sfd.lock` only if it still names this daemon's pipe. |
| Start lock `sfd.lock` | Runtime directory when `sfd.pipe.json` is used | Transient atomic lock (temp file + hard link) holding `{pid, token, startedAt}` (no secrets) that serializes daemon election, bind, endpoint publication, and endpoint removal on drain. Stale dead-owner locks are reclaimed only via token-keyed `sfd.lock.reclaim.<key>` claims; live owners are never broken by age, and publication checks lock ownership. Removed immediately once the endpoint is published or cleaned up. |
| Spawn lock `sfd.spawn.lock` | Runtime directory (all platforms) | Transient atomic lock (temp file + hard link) holding `{pid, token, startedAt}` (no secrets) that coordinates auto-start cold starts via `ensureDaemon()`, which `call()` (and so `sfd start`) uses. Separate from `sfd.lock`: one caller spawns the daemon (and truncates `sfd.boot.log`) while waiters poll the endpoint concurrently without queuing on the lock, taking over only if the lock is freed or its owner dies. A spawned daemon that exits 0 (it lost the election, or idle-exited before the caller reached it) does not end the start: the caller releases the lock and keeps trying, spawning again if nothing answers, until its start deadline. A spawn error, signal or non-zero exit fails the caller at once. Removed in `finally`. |
| Pid file `sfd.pid` | Runtime directory (`%LOCALAPPDATA%\sfd\` on Windows) | Written after the server listens. Removed on exit only if it still holds this process's pid. |
| Jobs snapshot `jobs.json` | Same directory | Token-free snapshot of active and recent completed jobs (metadata, status and latest progress event, tagged with an opaque `owner` ID; expires 24 h after completion). Jobs do not survive a daemon restart; only the elected daemon clears stale snapshots, publishes updates, or removes its own snapshot on drain. |
| Log `sfd.log` | Same directory | JSON lines written by the daemon's logger (`src/log.mjs`). Rotated to `sfd.log.1` while running. See [logging.md](logging.md). |
| Boot log `sfd.boot.log` | Same directory | The spawned daemon's stdout and stderr, truncated by `startDaemon()` at each spawn (serialized across callers by `sfd.spawn.lock`). Holds startup failures that happen before the logger opens. See [logging.md](logging.md#the-boot-log). |

`SFD_RUNTIME_DIR` moves the socket, pid and log files and, on Windows, the
`sfd.pipe.json` endpoint file. Access tokens are never written to these files.

## Runtime directory

`runtimeDir()` in `src/paths.mjs` creates the runtime directory and checks it once
per process for each combination of `SFD_RUNTIME_DIR`, `XDG_RUNTIME_DIR` and
`LOCALAPPDATA` (and the platform). Later calls return the cached path with no
filesystem calls. Tests pass custom environments, so the cache key includes them.

On POSIX, a directory you own is always reset to mode `0700` first, so a
group- or world-readable runtime dir (for example `chmod 0750`) is tightened and
used, not refused. The check refuses a directory that:

- is a symbolic link or is not a directory;
- is owned by another uid;
- still has group or other permission bits after that `chmod 0700`.

The refusal is a `RuntimeDirError` that names the directory. The CLI exits with code 3.
Without `--sf-json`, the CLI prints it as `sfd daemon error: ...` on stderr with no
log line. With `--sf-json` it prints the sf-style error envelope instead. Beyond that mode
reset, a refused directory is not repaired automatically, because silently
fixing a symlink or a directory another user owns would hide the problem. Remove the directory or point `SFD_RUNTIME_DIR` at one you own. A
refused directory is checked again on the next call. On Windows,
`ensureTrustedWindowsNamespace()` reads the current user SID
(`[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value`) and
inspects the entire ancestor chain from the drive root down to the runtime
directory in a single PowerShell call. A missing or non-`S-1-...` SID fails
closed; a valid SID is cached for the process so no separate `whoami` call
follows. Every
ancestor must not be a symbolic link or reparse point, must be owned by the
current user, `BUILTIN\Administrators`, `NT AUTHORITY\SYSTEM`, or
`NT SERVICE\TrustedInstaller`, must have a valid non-null DACL with supported
ACE types only, and must not grant non-inherit-only replacement or ACL-hijack
rights (`DELETE`, `FILE_DELETE_CHILD`, `WRITE_DAC`, `WRITE_OWNER`,
`GENERIC_WRITE`, `GENERIC_ALL`, or `FILE_ALL_ACCESS`) to other principals.
Ancestors are never modified automatically; any unsafe ancestor (such as a
shared or replaceable parent under a custom `SFD_RUNTIME_DIR`) is refused with
`RuntimeDirError` (exit 3). On the leaf directory itself, the owner must be the
current user, `BUILTIN\Administrators` or `NT AUTHORITY\SYSTEM`; if inherited
ACEs grant access to other principals, `icacls /inheritance:r /grant:r` restricts
the leaf directory to those three SIDs, and any remaining unsafe explicit ACE,
invalid descriptor, or foreign owner fails closed with `RuntimeDirError`
(exit 3).

## Windows named pipe security

libuv calls `CreateNamedPipeW` with `lpSecurityAttributes = NULL`, so Windows
assigns the default security descriptor, which grants full control to
`LocalSystem`, `Administrators` and the creator-owner, and **read access** to
`Everyone` and the anonymous account. Because Node.js has no built-in way to pass
custom `SECURITY_ATTRIBUTES` without a native addon or a post-`listen()` race,
`sfd` protects the Windows IPC channel with defense in depth:

1. **Unpredictable pipe name and serialized election.** Each daemon start listens
   on a fresh 128-bit random pipe name (`\\.\pipe\sfd-<32-hex>`), preventing
   pre-start pipe squatting against the legacy predictable name
   (`\\.\pipe\sfd-<16-hex>`, exposed as `legacyPipePath()` / `paths().legacySocket`
   for migration only). Because `\\.\pipe\` is enumerable by local users on
   Windows, the name is never relied on as a secret. Election, bind,
   `sfd.pipe.json` publication, and endpoint removal during `drain()` are
   serialized per runtime directory via `sfd.lock` (atomically published via
   temp file + hard link) with token-keyed `sfd.lock.reclaim.<key>`
   stale-recovery claims so concurrent recoverers cannot delete a successor's
   lock and a draining daemon cannot unlink a replacement endpoint. Locks held
   by a living PID are never broken based on age, and `startServer()` re-checks
   lock ownership before publishing `sfd.pipe.json`. On Windows the election
   lock wait defaults to 30 s (matching the client start timeout), while drain
   cleanup keeps 10 s (matching the signal drain deadline). If election times
   out on `sfd.lock`, it reads the published endpoint (retrying a transient ACL
   command failure once after 50 ms). If that endpoint answers an authenticated
   probe, the losing contender throws `AlreadyRunning` and exits 0. In every
   other case, including an endpoint that still cannot be read, it rethrows the
   lock timeout. Under the lock, election reads the existing endpoint. A transient
   read failure is retried once after 50 ms; if it persists, the daemon exits
   non-zero and leaves `sfd.pipe.json` unchanged. Any other read failure (a
   missing file or an ACL verdict), and an endpoint that does not answer the
   probe, is treated as no live endpoint, and the daemon publishes its own.
   When `sfd.lock` is contended during `drain()`, the draining daemon waits for
   the lock before checking/removing `sfd.pipe.json` (and delays `onExit` until
   cleanup completes) rather than performing an unlocked read/compare/unlink. If
   lock acquisition or cleanup fails (for example, the runtime directory was
   removed), the failure is logged (`endpoint cleanup failed`) without unlinking
   unlocked files and drain still completes. Each daemon that publishes a named
   pipe endpoint logs `daemon elected` with `lockWaitMs` and `publishMs`. `sfd
   start`, `sfd status --json`, and the daemon startup log report the active
   random pipe.
2. **Private endpoint file (`sfd.pipe.json`).** The daemon writes
   `{v: 1, pipe, secret}` (a 256-bit CSPRNG secret for local IPC only, never a
   Salesforce access token) to an exclusively created empty temp file, keeps
   the file descriptor open while applying a **protected** (`D:P`) user-only
   Windows DACL (`SYSTEM`, `Administrators`, and the current user SID) and then
   verifying its final SDDL once **before** writing any secret bytes (no
   pre-apply read, because this process just created the temp file; other
   callers of `ensurePrivateWindowsAcl()` still read first and tighten only when
   needed), verifies `(dev, ino)` file identity
   before and after ACL checks and before rename, and atomically renames it into
   place. The verifier reads full Owner+DACL SDDL via `Get-Acl` and fails closed
   on missing/unrecognized owner, missing/null/empty/malformed DACL, unsupported
   ACE types (allowing only `A`, `OA`, `D`, `OD`), or unprotected endpoint
   DACLs. On read, `readPipeEndpoint()` holds a single open file descriptor
   across identity checks, ACL verification, and reading, rejecting symlinks,
   oversized files, identity changes, unsafe ACLs, and any pipe path that does
   not match `\\.\pipe\sfd-<32-hex>` (preventing SMB/NTLM relay redirection such
   as `\\attacker\pipe\...`). If an ACL helper command (`whoami` or
   `Get-Acl`) fails to run, `readPipeEndpoint()` marks the `PipeAuthError` as
   `transient: true` so the client retries with a fresh check (guaranteeing one
   retry even if its start deadline has passed, and continuing while inside the
   deadline), and election retries once after 50 ms on both the lock-timeout
   probe and the under-lock read. ACL verdicts stay non-transient; in the
   client they fail immediately.
3. **Mutual HMAC-SHA256 challenge-response.** Before any request or response
   travels over the pipe, client and server authenticate each other with fresh
   32-byte per-connection nonces and domain-separated HMAC-SHA256 proofs
   (`timingSafeEqual`). The raw secret never crosses the pipe:
   - The server sends **zero bytes** until it receives a valid client hello, so
     a read-only (`GENERIC_READ`) local account cannot receive responses or
     challenges.
   - The client verifies `serverProof` **before** sending `clientProof`,
     `reqMac`, or the request JSON, so a pipe squatter cannot steal requests or
     impersonate the client.
   - `clientProof` and `reqMac` (binding the exact request line bytes) are
     verified before the server parses, logs, dispatches, or counts the request.
     Invalid or oversized auth frames (over 1024 bytes or 5 s) close silently
     without touching `active` or the idle timer.
4. **Threat assessment.** This design blocks unauthorized request execution,
   response disclosure to read-only accounts, pre-start pipe squatting, request
   tampering, and SMB/NTLM relay via the endpoint file. It does not defend
   against an already-compromised current-user account, `SYSTEM`, or local
   `Administrators`, which can read `sfd.pipe.json` and daemon memory directly.
   A local user who cannot write to the pipe may still attempt read-only
   connections to exhaust pipe instances briefly; the 5-second handshake timeout
   reclaims those slots.
5. **Migration from pre-upgrade daemons.** Older sfd versions listened on the
   legacy predictable pipe `\\.\pipe\sfd-<16-hex>` without `sfd.pipe.json`. When
   `sfd.pipe.json` is absent:
   - Requests are **never** sent unauthenticated to the legacy pipe.
   - Auto-starting commands and explicit `sfd start` send a single content-free
     `{op: "ping", v: "migration"}` to the legacy pipe (500 ms timeout) **before**
     spawning a new daemon so a pre-upgrade daemon drains on version mismatch
     even if the replacement publishes `sfd.pipe.json` immediately.
   - `sfd status` reports `sfd not running` until an authenticated daemon starts.
   - `sfd stop` sends `{op: "stop"}` to the legacy pipe (500 ms timeout) to shut
     down a pre-upgrade daemon if one is still running.

To reproduce cross-account verification on a Windows host with a second local
account, run `scripts/verify-windows-pipe-security.ps1` (either with
`-UserName`/`-Password`, `SFD_WIN_TEST_USER`/`SFD_WIN_TEST_PASSWORD`, or
elevated with `-CreateTempUser`).

## Logging

The daemon log format, access records, rotation at 5 MiB, the shutdown flush,
plugin worker stderr capture and the boot log are described in
[logging.md](logging.md). The socket-level rules that the log depends on (one
access record per valid request, rejected frames logged as warnings, no payloads)
are set here: see [Request framing](#request-framing) and
[Envelope validation and dispatch](#envelope-validation-and-dispatch).

## Request framing

- One connection carries one request: a single JSON object on one line, ended
  by `\n`. The client writes it at once.
- The reply is one JSON line, `{status: 0, result}`, `{status: 1, name, message, ...}`
  or `{restart: true}`. Progress and notice events are NDJSON lines written
  before the reply (`emit`), and the server then closes the connection.
- **Size cap.** A request line may be `maxRequestBytes` bytes long, 8 MiB by
  default. `SFD_MAX_REQUEST_BYTES` overrides it (a positive integer; tests use it
  to make the cap small). The check runs on every chunk, so a line over the cap is
  refused before its newline arrives. The client gets
  `{status: 1, name: "BadRequest", message: "Request too large"}` and the
  connection closes. The request never counts as active and does not touch the
  idle timer.
- **Read deadline.** A connection has `readTimeoutMs` (30 s) from the moment it
  opens to deliver its first complete line. The deadline is absolute, so
  trickling bytes do not extend it. Once the line is complete the timer is
  cleared, so a long-running operation is never cut off by it. A connection that
  misses the deadline is destroyed.
- Multibyte characters split across chunks are safe because the socket uses
  `setEncoding("utf8")`.

## Envelope validation and dispatch

`respond()` in `src/server.mjs` checks the request in this order. The order is
part of the contract:

1. **Shape.** Anything that is not a non-array object with a string `op` returns
   `BadRequest` ("Malformed sfd request"). That covers invalid JSON (the parse
   failure leaves `req` undefined, not `{}`), an empty line, `null`, numbers,
   strings, arrays, and objects whose `op` is missing or not a string (such as
   `{"op":null}` or `{"op":1}`). A malformed request never drains the server.
2. **`stop`.** `{op: "stop"}` replies `{stopping: true}` whatever its version, so
   `sfd stop` works across a version mismatch. The server then drains with reason
   `stop`.
3. **Version.** A request whose `v` is not the daemon's `PROTOCOL` returns
   `{restart: true}`. The server drains with reason `version`, and the next call
   starts a fresh daemon. Two kinds of request get the same reply but leave the
   daemon listening: a `ping` with `passive: true`, which `isRunning()` sends,
   and `jobStatus`, `jobWait`, `jobList`, `jobCancel` or `status` while
   background jobs are running. On the client, `call()` with `autoStart: false`
   never spawns a daemon in response; it throws `VersionMismatchError`. `PROTOCOL` includes the newest recursive source mtime
   (`src/version.mjs`), so any edit to sfd code replaces the daemon. The envelope
   shape has not changed.
4. **Dispatch.** The handler is looked up with `Object.hasOwn(handlers, op)`. A
   missing or non-function entry returns `UnknownOperation`. Inherited names such
   as `constructor` and `__proto__` never dispatch.
5. **Handler.** A thrown error becomes `{status: 1, name, message, ...}`, with the
   approval fields for exit 4 and the trace when present. A result that cannot be
   serialized (circular, BigInt) becomes `{status: 1, name: "SerializeError"}`.

## Active count, idle and drain

- `active` counts requests from the first complete line until the reply has been
  written. It is incremented before the request runs and decremented in a
  `finally`, so an error during serialization or reply cannot leak it. A leaked
  count would keep the idle timer from ever re-arming.
- After every counted request, the `finally` block decides the next state: `stop`
  drains with reason `stop`; a version restart drains with `version`; `isStale()`
  (the `sf` install's `package.json` mtime changed) drains with `stale`. The
  passive `ping` and busy job-control exceptions above apply to `stale` too, and
  a malformed request decides neither. Otherwise the daemon re-arms the idle
  timer when no request is active.
- A client disconnect aborts built-in deploy, retrieve and test waits and releases
  the active count. Their org jobs continue; the daemon log records the job ID
  when known. The library poll is not cancelled and can keep running after the
  reply is gone. Queue and tracking effects are in
  [source-tracking.md](source-tracking.md#serialization). A `--async` job is not
  tied to its request: the disconnect does not stop it (see [jobs.md](jobs.md)).
- The idle timer (`SFD_IDLE_MINUTES`, default 60) drains with reason `idle` only
  when `active` is zero and no background jobs are running (`hasBackgroundWork`).
  If background jobs are still running when the timer fires, the idle timer
  re-arms instead of draining.
- `drain(reason)` stops accepting connections, removes the socket file and calls
  `onExit` once `active` reaches zero. In-flight requests finish first. `onExit`
  in `src/daemon.mjs` shuts down the job store and the plugin supervisor (all
  workers), logs `exiting (<reason>)`, removes the pid file and flushes the log
  before exit, with a one-second deadline.
- Background jobs do not count toward `active`. `version` and `stale` drains also
  wait until no job is running (`hasBackgroundWork`), polling on a timer that
  keeps the process alive, for at most `DRAIN_CAP_MS` (60 minutes). At the
  cap, `onDrainDeadline` shuts down the job store, which aborts the jobs still
  running, even while requests are in flight. Those requests finish before the
  daemon exits. Shutting down the store also ends each pending `jobWait` with an
  `Aborted` reply, even if the aborted job never settles. A `stop` or `signal`
  that arrives during the wait ends it.
- `stop` and `signal` drains do not wait for jobs. `jobs.shutdown()` aborts each
  running job locally and clears the store, but it does not cancel org-side work:
  a deploy or test keeps running in Salesforce. See
  [jobs.md](jobs.md#daemon-lifecycle).

## Signals

`SIGTERM` and `SIGINT` are registered after the server listens. Before that point
the default signal action applies, so a signal during startup ends the process at
once.

- **First signal:** log `<SIG>: draining`, call `drain("signal")`, and arm a
  10-second deadline. The timer is unref'd, so it does not keep the process
  alive. Requests in flight may finish within the deadline. Then the daemon exits
  as above.
- **Deadline passed:** log `drain deadline passed; exiting`, remove the pid file
  and exit with status 0. Work still in flight is dropped.
- **Second signal:** log `<SIG> again; exiting now`, remove the pid file and flush the log before exiting with status 1.
- On Windows `process.kill` does not deliver `SIGTERM`; `SIGINT` still works. The
  registration is harmless where it does not fire.

`cleanupPid()` is shared by `onExit`, the deadline and the second-signal paths.

## Unexpected errors

`src/daemon.mjs` installs `unhandledRejection` and `uncaughtException` handlers
after startup. Each logs an `error` entry (`unhandled rejection` or `uncaught
exception`) with the error and its stack, and the daemon keeps running. Keeping
the daemon up is deliberate: exiting would drop every in-flight request on every
connection, which is the failure these handlers prevent.
Startup exceptions, before the logger opens, retain Node's non-zero failure exit
and their output goes to `sfd.boot.log`.

- The handlers live in `src/daemon.mjs`, not in `src/server.mjs`, because tests
  import the server into the test process.
- Never log request bodies or auth fields. The stack is enough.
- Worker errors are handled separately; see [Plugins](plugins.md).

## Plugin worker eviction

`stop()` in `src/plugin/supervisor.mjs` removes the worker from the pool before
its pending calls fail and before its child exits. A worker stopped after a start
timeout, an ignored cancellation, a plugin change, an idle exit or a shutdown is therefore never handed to
a new request, and the next call spawns a fresh worker. A worker that exits on its
own is removed by its exit handler. See [Plugins](plugins.md) for the worker
lifecycle.

## Changing this area

- Keep the shape check before the version check. A garbage writer must not be able
  to make the daemon restart or drain.
- Dispatch only through `Object.hasOwn`. Do not read handlers from a prototype.
- Keep the `active--` and the drain, stale and idle decisions in the `finally`
  block. Add new early returns only after `active++` if they run that `finally`.
- Do not install process-level handlers in `src/server.mjs`.
- `src/server.mjs` aborts a per-connection `AbortSignal` when the client closes
  before replying, and passes it to the handler in the `{ signal }` option.
  Built-in deploy, retrieve and test honour it; read
  [source-tracking.md](source-tracking.md#serialization) before changing that
  path, because an orphaned library poll keeps running.
- Hook code never contacts the daemon. Only `src/client.mjs` and the tests speak
  the envelope, so a shape change needs the client, the envelope types in
  `src/types.d.ts` and `test/server.test.mjs` updated together.
- Keep the limits (`maxRequestBytes`, `readTimeoutMs`, the 10-second drain
  deadline) in step with this guide and the README environment table.
- Keep the runtime directory checks in `src/paths.mjs` and the README's daemon
  lifecycle section in step. Any new check needs a case in `test/paths.test.mjs`.
- Start the daemon through `ensureDaemon()` so concurrent callers single-flight
  on `sfd.spawn.lock`. A new call to `startDaemon()` outside it bypasses that
  coordination. Keep the election's 30 s and 10 s lock waits, the 50 ms retry, and the
  `AlreadyRunning` exit 0 in step with the Windows section.

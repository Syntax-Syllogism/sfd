---
title: Background jobs
description: "sfd --async and sfd job: starting deploy, test and plugin operations in the background, polling and waiting for them, cancelling them, and what the daemon does with running jobs."
---

`--async` starts a `deploy`, `test` or `sfd op` plugin operation in the daemon
and returns a job ID at once. `sfd job` inspects those jobs. Job records live in the
daemon's memory. A token-free snapshot is also kept in the runtime directory,
and a daemon restart drops every job record. A restart for a new version lets
running jobs finish first; see [Daemon lifecycle](#daemon-lifecycle).

```bash
sfd deploy -d force-app --async -o my-org        # started job <id>
sfd job status <id>                              # current state and latest progress
sfd job wait <id> --timeout 30                   # block until done, print the result
sfd job cancel <id>                              # stop waiting, cancel org work where supported
sfd job list                                     # all jobs the daemon still remembers
```

## Commands

| Command | Behaviour |
| --- | --- |
| `sfd deploy ... --async` | Runs the deploy as a job. |
| `sfd test ... --async` | Runs the test run as a job. Same flags as `sfd test`. |
| `sfd op <id> ... --async` | Runs a plugin operation as a job. `--async` with `--plan` is a usage error (exit 2). Direct plugin commands accept `--async` too. |
| `sfd job status <id>` | Prints the job's status, org, op and latest progress event. Exit 0 when the job is found, whatever its status. |
| `sfd job wait <id> [--timeout <minutes>]` | Blocks until the job finishes, then prints its result. Exit codes are listed below. |
| `sfd job cancel <id> [--confirm <hash>]` | Cancels a running job. A finished job is reported as already done. Canceling a deploy job is [gated by policy](#policy-and-approval). |
| `sfd job list` | Lists the jobs the daemon holds. Takes no arguments. |

`--json` prints the job record or the command's result as JSON. The shape
follows the command that started the job: `sfd deploy --async --json` and
`sfd test --async --json` print the usual `{status, result}` envelope with
`result.jobId`, while `sfd op --async --json` (and direct plugin commands with
`--async --json`) print the bare job object (`{jobId, op, org, status, ...}`).
Parse `result.jobId` for the first two and `jobId` for plugin commands.

## Lifecycle

A job is `running`, then one of `succeeded`, `failed` or `canceled`.

- **Progress.** Each job keeps its latest progress event and a bounded list of
  the most recent 50 events. Deploy and test emit their Salesforce progress
  (deploy status and component counts, test run status); plugin operations emit
  what the plugin reports. `job status` shows the latest event.
- **Completion.** A job's terminal status matches the operation's result
  contract: a deploy with `success: false`, a test run with failing tests or
  setup failures, or a plugin result with `ok: false` or `failures > 0`
  finishes as `failed` with a summary `error`, while keeping its full `result`
  for `job wait`. A job that was cancelled finishes as `canceled` unless the
  cancel hook failed or remote state is uncertain, in which case it finishes as
  `failed` with `remoteState: "uncertain"` and a `cancelWarning`.
- **Expiry.** A finished job stays for 24 hours, then is pruned from memory and
  from the snapshot by a scheduled `unref()` timer even when no job commands
  run (and lazily on job commands). `job list` and `job status` report
  `job-not-found` after that.
- **Snapshot.** The daemon writes `jobs.json` in its runtime directory, with
  an opaque per-daemon `owner` ID, an allowlist of safe metadata (ID, op,
  operation, org, status, timestamps, `eventCount`, `cancelRequested`,
  `cancelFailed`, `remoteState`, known error categories/codes and `exitCode`)
  and sanitized progress fields (`event`, `phase`, `done`, `total`, `at`, plus
  `deployId` only for `deploy` and `testRunId` only for `test`). Untrusted error
  names/codes are replaced with a generic name and omitted from disk. It never
  writes tokens, results, event histories, free-form messages, approval plans,
  trace flags or raw cancel warnings. Only the elected daemon publishes or
  removes `jobs.json`: a losing startup leaves the live snapshot untouched, and
  a draining predecessor releases ownership immediately (removing only its own
  snapshot before freeing the socket, or under `sfd.lock` when `sfd.pipe.json`
  is used) so it never overwrites or removes a successor's snapshot. Other
  tools may read it; the daemon does not reload it. See
  [daemon.md](daemon.md#files-and-runtime-state).

### Exit codes of `job wait`

| Exit | Meaning |
| --- | --- |
| 0 | Succeeded. A deploy must report `success`. A test run must have no failing tests and no setup failures. A plugin result must report `ok` with no failures. |
| 1 | Still running at `--timeout`, canceled, deploy or test not successful, or a plugin result with non-usage error or failures. The message says which. |
| 2 | The job failed with a usage error (including a plugin result with `code: "usage"` in both plain and `--json` modes). |
| 4 | The job failed with an approval or denial. The job's error carries the approval hash. |
| other | Failed with the error's own exit code, or 1 when it has none. |

`job status`, `job list` and `job cancel` do not map status to exit codes,
except that `job cancel` exits 4 when policy asks for approval or denies it.
If the daemon is not running, `job status`, `job wait` and `job cancel` print
`Job not found (daemon not running)` and exit 1. `job list` prints `No jobs.`
and exits 0.

If the daemon is a different version from the client, these commands do not
start or replace a daemon. They report the mismatch and exit 3. A daemon with
running jobs keeps listening; one without drains. Use the version that started
the job to inspect it, or `sfd stop` to end the daemon and abort its jobs. The
next command that starts a daemon (such as a query or a deploy) replaces it, and
its jobs can no longer be looked up.

### Timeouts

`job wait` without `--timeout` waits for the job without a limit in the daemon,
but the client's socket gives up after about 61 minutes. The job keeps running
after the client gives up; `job wait` then exits with a socket timeout, and the
job can be read again with `job status` or `job wait` until it expires. Pass
`--timeout <minutes>` to return earlier with a "still running" message and
exit 1; the job is not affected.

## Policy and approval

Policy is evaluated where the operation starts, and no org change happens
before that check.

- `deploy --async` and `test --async` run the policy gate before the job is
  created. A refusal or an approval request returns immediately, as with a
  synchronous run.
- `job cancel` of a running deploy job is an `org-write` against the org the job
  was started for, so production and unknown orgs ask for approval (exit 4)
  before `cancelDeploy` is called. The approval request leaves the job running,
  so it can finish while you decide. Repeating the command with
  `--confirm <hash>` cancels it if it is still running. If an alias is spelled
  like the job's recorded username and points to another org, `job cancel` exits
  1 with `org-changed` and leaves the job running; remove the alias and run it
  again. Canceling any other job is not checked.
- `sfd op --async` skips the gate at start. The plugin's own policy check runs
  inside the job. An approval request or denial then makes the job `failed`
  with exit code 4 at `job wait`, not at the `--async` call. Run
  `sfd op --plan` first when you need the plan before a write.

See [safety.md](safety.md) for the effects model and the org-type rules.

## Cancellation

`job cancel` requests cancellation on the job. What happens next depends on the operation:

- **Deploy** calls the Metadata API's `cancelDeploy` for the deploy ID before
  aborting the poll, so the job and project queue stay active until the cancel
  attempt settles. If `cancelDeploy` fails (or a deploy was submitted during
  cancellation with no cancel hook), the job finishes as `failed` with
  `remoteState: "uncertain"`, `cancelFailed: true` and `cancelWarning`, and
  `job cancel` exits 1.
- **Test** and **plugin** jobs stop waiting locally. The signal reaches the test
  or plugin code, but nothing tells Salesforce to stop a running test run. A
  plugin worker that ignores the signal is handled as in
  [plugins.md](plugins.md).

A client disconnect does not cancel a job. Only `job cancel`, or the daemon
ending while the job runs, stops it. A deploy job may ask for
[approval](#policy-and-approval) before it is canceled.

## Daemon lifecycle

- **Idle timer.** `SFD_IDLE_MINUTES` does not drain the daemon while any job is
  running. The timer re-arms instead.
- **Version and stale restarts.** A protocol change or a changed `sf` install
  drains the daemon, and the drain waits for running jobs for up to 60 minutes.
  The daemon frees its endpoint at once, so a new daemon can start beside it.
  The new daemon does not take over or re-query the old one's jobs: once it is
  running, `job status`, `wait`, `list` and `cancel` cannot see them, and their
  results cannot be read. The old daemon still completes them, including a
  deploy's source-tracking update. The two daemons do not share the
  [project queue](#queue-and-source-tracking), so avoid another deploy or
  retrieve in the same project until the job has finished in Salesforce.
- **Looking does not restart.** `job status`, `wait`, `list`, `cancel` and
  `sfd status` never drain a daemon that has running jobs.
- **First upgrade.** The guarantee above comes from the daemon, so it does not
  cover one started by an sfd version without it. Such a daemon drains on the
  first request from a different version, including a `job` command or
  `sfd status`, and can lose track of its jobs. Let running jobs finish before
  you upgrade, or keep using the matching older client until they have.
- **Drain cap.** Jobs still running after 60 minutes are aborted as for `stop`,
  even if other requests are still in flight; those requests finish before the
  daemon exits. A `job wait` still open on an aborted job fails with an `Aborted`
  error saying the daemon exited before the job finished (exit 1). Work already
  submitted to the org may still be running. The cap also applies when no job is
  running but a request is still in flight: after it, that request cannot start
  a job and fails with `Aborted`.
- **Stop.** `sfd stop` does not wait for jobs. It aborts their signals and drops
  them, and the daemon does not call the org-side cancel. A deploy or test run
  keeps going in the org, and the daemon no longer tracks it. Check its status
  in Salesforce.
- **Signals.** `SIGTERM` and `SIGINT` behave as for `stop`, and also end a drain
  that is waiting for jobs. A draining daemon is no longer reachable by `sfd
  stop` once a new one has started; signal its process ID, which the daemon log
  records at startup. The 10-second deadline in [daemon.md](daemon.md#signals)
  applies to requests, not to jobs.
- **`sfd start`** leaves a daemon of the same version alone. It replaces a
  different-version daemon, which drains as for any version restart.
- **`sfd reload`** drops cached orgs and auth state. Against a daemon of the
  same version it does not drain, so running jobs continue. Against a different
  version it drains the old daemon, which waits for its jobs up to the drain cap.

## Queue and source tracking

An async `deploy` is queued like its synchronous form. It holds the project
queue from when it starts until it finishes or its cancellation settles, so a
later `retrieve` or `sfd tracking` in the same project waits behind it. A client
disconnect does not release the queue. `test` is not queued (`project: false`)
and does not hold the project queue in either synchronous or `--async` mode.
See [source-tracking.md](source-tracking.md#serialization).

## Changing this area

- The job store is in-memory. A job must be started only through
  `jobStore.start`, and the start must happen after the policy gate for
  deploy and test (see `src/handlers.mjs`).
- A new built-in operation that should run as a job needs an entry in `ASYNC_OPS` in
  `src/handlers.mjs` and a `run` that honours the job context's `signal`,
  `emit` and `onCancel`. Only deploy registers an org-side cancel today.
  `cancelTarget` in the store treats a deploy, or any job with a cancel hook, as
  reaching an org, so registering a hook puts `job cancel` behind the policy.
  Pass the approved `username` to `jobStore.start` for such a job.
- Changing the statuses, the expiry, the event cap or the snapshot shape changes
  what `job` commands print and what other tools may read. Update this guide, the
  `job` adapters and `test/jobs.test.mjs` together.
- The `--json` shape difference between `deploy`/`test` and `op` is kept on
  purpose: each keeps the envelope its command already uses. Changing it is a
  breaking change for scripts.

Source: `src/jobs.mjs` (the store), `src/ops/job-status.mjs`,
`src/ops/job-list.mjs`, `src/ops/job-wait.mjs`, `src/ops/job-cancel.mjs`,
`src/cli/job-status.mjs`, `src/cli/job-list.mjs`, `src/cli/job-wait.mjs`,
`src/cli/job-cancel.mjs`, `ASYNC_OPS` and the job path in `src/handlers.mjs`,
the `--async` option in `src/cli/deploy.mjs`, `src/cli/test.mjs`, `src/cli/op.mjs`
and `src/cli/plugin-direct.mjs`, `src/daemon.mjs` (`hasBackgroundWork`, `onExit`)
and `src/ops/deploy.mjs` (`onCancel`). Tests: `test/jobs.test.mjs`.

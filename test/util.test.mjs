import test from "node:test";
import assert from "node:assert/strict";
import { formatJobSummary } from "../src/cli/util.mjs";

test("formatJobSummary renders optional operation, event, error, remote state and cancel warning", () => {
  assert.equal(
    formatJobSummary({
      id: "job-1",
      op: "deploy",
      status: "running",
      createdAt: "2026-01-01T00:00:00.000Z"
    }),
    "job-1  running  deploy  -  2026-01-01T00:00:00.000Z"
  );

  assert.equal(
    formatJobSummary({
      id: "job-2",
      op: "deploy",
      operation: "write",
      status: "running",
      cancelRequested: true,
      org: "dev",
      createdAt: "2026-01-02T03:04:05.000Z",
      latestEvent: { phase: "InProgress", done: 2, total: 5, message: "working" },
      error: { message: "boom" },
      remoteState: "uncertain",
      cancelWarning: "hook timed out"
    }),
    "job-2  canceling  deploy:write  dev  2026-01-02T03:04:05.000Z  [InProgress 2/5 working]  error: boom  remote-state: uncertain  cancel-warning: hook timed out"
  );

  assert.equal(
    formatJobSummary({
      id: "job-3",
      op: "test",
      operation: "apex",
      status: "failed",
      cancelRequested: true,
      org: "prod",
      createdAt: "2026-01-03T00:00:00.000Z",
      latestEvent: null,
      error: { name: "TestsFailed", message: "" },
      remoteState: "safe"
    }),
    "job-3  failed  test:apex  prod  2026-01-03T00:00:00.000Z"
  );

  assert.equal(
    formatJobSummary({
      id: "job-4",
      op: "plugin",
      operation: "echo.say",
      status: "succeeded",
      org: "dev",
      createdAt: "2026-01-04T00:00:00.000Z",
      latestEvent: { phase: "Pending" },
      error: { message: "ignored" }
    }),
    "job-4  succeeded  plugin:echo.say  dev  2026-01-04T00:00:00.000Z  [Pending]  error: ignored"
  );
});

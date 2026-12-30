import test from "node:test";
import assert from "node:assert/strict";
import { complete } from "../src/discover/shared.mjs";

test("complete records finite non-negative durations and output lengths", () => {
  const record = { ts: "2026-01-01T00:00:00.000Z", agent: "claude", command: "sf org list" };
  assert.deepEqual(
    complete(record, "2026-01-01T00:00:01.500Z", { ok: true }),
    { ts: "2026-01-01T00:00:00.000Z", agent: "claude", command: "sf org list", durationMs: 1500, outputChars: 11 }
  );
  assert.deepEqual(record, { ts: "2026-01-01T00:00:00.000Z", agent: "claude", command: "sf org list" });
  assert.deepEqual(
    complete({ ts: new Date("2026-01-01T00:00:00.000Z") }, new Date("2026-01-01T00:00:02.000Z"), "hello"),
    { ts: new Date("2026-01-01T00:00:00.000Z"), durationMs: 2000, outputChars: 5 }
  );
});

test("complete omits unavailable, invalid and negative values and keeps zero values", () => {
  const record = { ts: "2026-01-01T00:00:00.000Z" };
  assert.deepEqual(complete(record, "2026-01-01T00:00:00.000Z", undefined), { ts: record.ts, durationMs: 0 });
  assert.deepEqual(complete(record, "2025-12-31T23:59:59.000Z", null), { ts: record.ts });
  assert.deepEqual(complete(record, "2026-01-01T00:00:00.000Z", ""), { ts: record.ts, durationMs: 0, outputChars: 0 });
  assert.deepEqual(complete({ agent: "codex" }, 123, "out"), { agent: "codex", outputChars: 3 });
  assert.deepEqual(complete({ agent: "codex", ts: "not-a-date" }, "2026-01-01T00:00:00.000Z", 0), { agent: "codex", ts: "not-a-date", outputChars: 1 });
});

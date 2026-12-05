// Parser definitions reused by commands that accept the same flag.
/** @type {import("node:util").ParseArgsOptionsConfig} */
export const sharedOptions = {
  "no-trace": { type: "boolean" },
  "sf-json": { type: "boolean" },
  "source-dir": { type: "string", short: "d", multiple: true },
  "test-level": { type: "string", short: "l" },
  all: { type: "boolean" },
  fresh: { type: "boolean" },
  limit: { type: "string" },
  metadata: { type: "string", short: "m", multiple: true },
  raw: { type: "boolean" },
  tests: { type: "string", short: "t", multiple: true },
  tooling: { type: "boolean" },
  wait: { type: "string", short: "w" }
};

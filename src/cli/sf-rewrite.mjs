/**
 * Shared sf-to-sfd flag tuples for adapter `sf` rewrite metadata.
 * Shape: [sfNames, sfdFlag (empty drops), takesValue, repeatable?]
 * Keep this module free of rewriter/client imports so hook consumers stay light.
 * @type {Record<string, import("./types.js").SfFlagSpec>}
 */
export const SF_FLAG = {
  org: ["o target-org", "-o", true],
  json: ["json", "", false],
  tooling: ["t use-tooling-api", "--tooling", false],
  format: ["r result-format", "", true],
  wait: ["w wait", "-w", true],
  level: ["l test-level", "-l", true],
  tests: ["t tests", "-t", true, true]
};

/** @typedef {import("./model.js").Dml} Dml */
/** @typedef {import("./model.js").Finding} Finding */
/** @typedef {import("./model.js").Phase} Phase */
export const SAVE_OPS = /** @type {Dml[]} */ (["insert", "update"]);
export const ALL_OPS = /** @type {Dml[]} */ ([...SAVE_OPS, "delete"]);

export const SAVE_PHASES = [
  ["before-save-flows", "Before-save flows"],
  ["before-triggers", "Before triggers"],
  ["validation", "Validation"],
  ["duplicate-rules", "Duplicate rules", "placeholder"],
  ["after-triggers", "After triggers"],
  ["assignment-autoresponse-workflow", "Assignment, auto-response and workflow rules", "placeholder"],
  ["escalation-rules", "Escalation rules", "placeholder"],
  ["processes", "Processes (Process Builder)", "unordered"],
  ["after-save-flows", "After-save flows"],
  ["entitlement-rules", "Entitlement rules", "placeholder"],
  ["parent-rollups", "Parent roll-ups"],
  ["post-commit", "Post-commit"],
  ["on-read", "Formula fields (on read)"]
];
export const DELETE_PHASES = [
  ["before-delete-flows", "Before-delete flows"],
  ["before-delete-triggers", "Before-delete triggers"],
  ["after-delete-triggers", "After-delete triggers"],
  ["parent-rollups", "Parent roll-ups"],
  ["post-commit", "Post-commit"]
];
export const NOT_INSPECTED = [
  ...SAVE_PHASES.filter(([, , kind]) => kind === "placeholder").map(([id]) => id),
  "approval-processes", "reports", "agentforce"
];

/** @param {Finding[]} findings @param {Dml | "all"} op @returns {Phase[]} */
export function phasesFor(findings, op) {
  /** @param {string[][]} definitions @param {"save" | "delete"} group @param {Dml[]} ops */
  const phases = (definitions, group, ops) => definitions.map(([id, label, kind], index) => {
    const items = findings.filter(finding => finding.phase === id && finding.ops.some(dml => ops.includes(dml)))
      .map(({ item, ops: appliesTo }) => ({ ...item, operations: appliesTo.filter(dml => ops.includes(dml)) }))
      .sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.name.localeCompare(b.name));
    return { id, label, number: index + 1, group, inspected: kind !== "placeholder",
      unordered: kind === "unordered" || id.endsWith("triggers") || items.some(item => item.type === "Flow" && item.order === undefined),
      items };
  });
  const save = op === "delete" ? [] : phases(SAVE_PHASES, "save", op === "all" ? SAVE_OPS : [op]);
  const remove = op === "all" || op === "delete" ? phases(DELETE_PHASES, "delete", ["delete"]) : [];
  return [...save, ...remove];
}

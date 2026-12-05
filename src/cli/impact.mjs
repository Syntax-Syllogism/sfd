import { sharedOptions } from "./shared-options.mjs";
import { isDml, parseTarget } from "../impact/target.mjs";
import { isGraphFormat } from "../impact/graph.mjs";
import { renderImpactGraph } from "../impact/graph-render.mjs";
import { formatImpact } from "../format.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "impact",
  op: "impact",
  options: {
    op: { type: "string" },
    inactive: { type: "boolean" },
    fresh: sharedOptions.fresh,
    graph: { type: "string" }
  },
  args: "<Object>[.<Field>]",
  summary: "What a save sets off: flows, triggers, validation rules, formulas and roll-ups, in run order. --op insert|update|delete, --inactive, --fresh, --graph mermaid|dot",
  agentTip: "<Object.Field>: flows/triggers/VRs/roll-ups a save sets off, in order",
  docs: [{ file: "impact.md" }],
  agentGroup: "describe",
  request({ values, rest, org }) {
    if (rest.length !== 1) throw new UsageError("impact needs exactly one target (Object or Object.Field).");
    parseTarget(rest[0]);
    if (values.op !== undefined && !isDml(values.op)) throw new UsageError("--op must be insert, update or delete.");
    const graph = values.graph;
    if (graph !== undefined && !isGraphFormat(graph)) throw new UsageError("--graph must be mermaid or dot.");
    if (graph && values.json) throw new UsageError("--graph and --json cannot be combined.");
    return { org: org(), target: rest[0], dml: values.op, inactive: values.inactive, fresh: values.fresh, graph };
  },
  render: (result, { values }) => values.graph ? renderImpactGraph(result.graph, values.graph) : formatImpact(result),
  after(result) {
    for (const warning of result.warnings) process.stderr.write(`warning: ${warning}\n`);
  }
};

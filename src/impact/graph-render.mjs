/** @typedef {import("./model.js").ImpactGraph} ImpactGraph */

/** @param {string} label */
function dotLabel(label) {
  return `"${label.replace(/["\\]/g, "\\$&").replace(/\r\n?|\n/g, "\\n").replace(/[\u0000-\u001f\u007f]/g, " ")}"`;
}

/** @param {string} label */
function mermaidLabel(label) {
  // Mermaid uses #decimal; entities inside quoted flowchart labels.
  return `"${label.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[^\p{L}\p{N} ._-]/gu, char => `#${char.codePointAt(0)};`)}"`;
}

/** @param {ImpactGraph} graph @param {import("./model.js").GraphFormat} format */
export function renderImpactGraph({ nodes, edges, coverage }, format) {
  if (format === "dot") {
    return ["digraph impact {", `  coverage [shape=note, label=${dotLabel(coverage.join("\n"))}];`,
      ...nodes.map(({ id, label }) => `  ${id} [label=${dotLabel(label)}];`),
      ...edges.map(({ from, to, label }) => `  ${from} -> ${to} [label=${dotLabel(label)}];`),
      "}"].join("\n");
  }
  return ["flowchart LR", `  coverage[${mermaidLabel(coverage.join(" | "))}]`,
    ...nodes.map(({ id, label }) => `  ${id}[${mermaidLabel(label)}]`),
    ...edges.map(({ from, to, label }) => `  ${from} -->|${mermaidLabel(label)}| ${to}`)].join("\n");
}

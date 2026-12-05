import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { findProjectDir } from "../project.mjs";
import { UsageError } from "../usage-error.mjs";
import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "agents-snippet",
  options: {
    write: { type: "boolean" }
  },
  args: "[--write [file]]",
  summary: "Print agent instructions, or update AGENTS.md / CLAUDE.md",
  agentTip: "[--write [file]]: print or update agent instructions",
  docs: [{ file: "agents-snippet.md" }],
  agentGroup: "agents",
  targetOrg: false,
  json: false,
  async run({ values, rest, cwd }) {
    const { snippet, upsertSnippet } = await import("../snippet.mjs");
    const { loadTable } = await import("../plugin/table-cache.mjs");
    if (rest.length > 1 || (rest.length && !values.write)) {
      throw new UsageError("agents-snippet accepts --write [file].");
    }
    const block = snippet(loadTable());
    if (!values.write) { print(block); return 0; }
    const root = findProjectDir(cwd) ?? cwd;
    const file = rest[0] ?? ["AGENTS.md", "CLAUDE.md"].find(name => existsSync(resolve(root, name))) ?? "AGENTS.md";
    const target = resolve(rest[0] ? cwd : root, file);
    let original;
    try { original = readFileSync(target, "utf8"); }
    catch (e) {
      if (e.code !== "ENOENT") throw new UsageError(`Cannot read target file ${target}: ${e.message}`);
    }
    let updated;
    try { updated = upsertSnippet(original ?? "", block); }
    catch (e) { throw new UsageError(`Malformed sfd block in ${file}: ${e.message}`); }
    if (updated === original) print(`${file} already up to date`);
    else {
      try { writeFileSync(target, updated); }
      catch (e) { throw new UsageError(`Cannot write target file ${target}: ${e.message}`); }
      print(`${original === undefined ? "Created" : "Updated"} ${file}`);
    }
    return 0;
  }
};

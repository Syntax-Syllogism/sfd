import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findProjectDir } from "../project.mjs";
import { UsageError } from "../usage-error.mjs";
import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "agents install",
  options: {
    agent: { type: "string", multiple: true },
    yes: { type: "boolean" }
  },
  args: "[--agent <id>] [--yes]",
  summary: "Install sfd agent instructions and skill in the project",
  agentTip: "[--agent <id>] [--yes]: set up project agent guidance",
  agentGroup: "agents",
  docs: [{ file: "agents-snippet.md", heading: "Installing project guidance" }],
  subcommandError: "Use sfd agents install [--agent <id>] [--yes].",
  targetOrg: false,
  json: false,
  async run({ values, rest, cwd }) {
    const agents = values.agent ?? [];
    if (rest.length || agents.length > 1 || (agents.length && !/^[a-z0-9][a-z0-9-]*$/.test(agents[0]))) {
      throw new UsageError("Use sfd agents install [--agent <id>] [--yes]. Pass one agent ID, for example codex.");
    }
    const { installSkill } = await import("../agents-install.mjs");
    const { snippet } = await import("../snippet.mjs");
    const { prepareSnippet, writeSnippet } = await import("../snippet-file.mjs");
    const { loadTable } = await import("../plugin/table-cache.mjs");
    const root = findProjectDir(cwd) ?? cwd;
    const file = "AGENTS.md";
    const target = join(root, file);
    const block = snippet(loadTable());
    const source = fileURLToPath(new URL("../../skills/sfd/", import.meta.url));

    prepareSnippet(target, file, block, true);
    try { await installSkill(root, source, agents[0], values.yes === true); }
    catch (e) {
      const ErrorType = e instanceof UsageError ? UsageError : Error;
      throw new ErrorType(`${e.message} sfd did not write ${target}.`);
    }
    try {
      print(writeSnippet(prepareSnippet(target, file, block, true)));
    } catch (e) {
      throw new Error(`Installed the sfd skill, but could not update ${target}. ${e.message} Fix the file and rerun sfd agents install.`);
    }
    return 0;
  }
};

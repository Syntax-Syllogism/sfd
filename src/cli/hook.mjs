/** @type {import("../types.js").CliCommand} */
export default {
  name: "hook",
  args: "<agent|check|install|uninstall>",
  summary: "Integrate with Claude Code, Codex CLI or Gemini CLI",
  agentTip: "install --agent <claude|codex|gemini>: install rewrite hook",
  docs: [{ file: "agent-hooks.md" }],
  agentGroup: "agents",
  rejectEarlySfJson: true,
  async runEarly(args) {
    const { runHook } = await import("../hooks.mjs");
    return runHook(args);
  }
};

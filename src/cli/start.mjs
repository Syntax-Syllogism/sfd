import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "start",
  op: "ping",
  args: "",
  summary: "Start the daemon",
  agentTip: ": start the daemon",
  agentGroup: "lifecycle",
  targetOrg: false,
  json: false,
  health: true,
  async run() {
    const { call, isRunning, startDaemon } = await import("../client.mjs");
    const { paths } = await import("../paths.mjs");
    if (await isRunning()) { print("sfd already running"); return 0; }
    startDaemon();
    await call(this.op, {}, { health: this.health });
    print(`sfd started (${paths().socket})`);
    return 0;
  }
};

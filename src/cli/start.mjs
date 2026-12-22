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
    const { call, drainLegacyPipe, isRunning, startDaemon } = await import("../client.mjs");
    const { paths } = await import("../paths.mjs");
    if (await isRunning()) { print("sfd already running"); return 0; }
    await drainLegacyPipe();
    startDaemon();
    await call(this.op, {}, { health: this.health, migrateLegacy: false });
    const p = paths();
    const endpoint = p.pipeFile ? (await import("../pipe-auth.mjs")).readPipeEndpoint(p.pipeFile).pipe : p.socket;
    print(`sfd started (${endpoint})`);
    return 0;
  }
};

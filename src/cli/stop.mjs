import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "stop",
  op: "stop",
  args: "",
  summary: "Stop the daemon",
  agentTip: ": stop the daemon",
  agentGroup: "lifecycle",
  targetOrg: false,
  json: false,
  health: true,
  async run() {
    const { call, isRunning, stopLegacyPipe } = await import("../client.mjs");
    if (!(await isRunning())) {
      if (await stopLegacyPipe()) { print("sfd stopping"); return 0; }
      print("sfd not running");
      return 0;
    }
    await call(this.op, {}, { autoStart: false, health: this.health });
    print("sfd stopping");
    return 0;
  }
};

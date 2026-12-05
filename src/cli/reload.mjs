import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "reload",
  op: "reload",
  args: "",
  summary: "Restart the daemon and drop cached orgs and auth state",
  agentTip: ": restart daemon and drop cached orgs and auth state",
  agentGroup: "lifecycle",
  targetOrg: false,
  json: false,
  health: true,
  async run() {
    const { call, isRunning } = await import("../client.mjs");
    if (!(await isRunning())) { print("sfd not running"); return 0; }
    await call(this.op, {}, { autoStart: false, health: this.health });
    print("sfd reloaded");
    return 0;
  }
};

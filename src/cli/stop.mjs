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
    const { call, stopLegacyPipe } = await import("../client.mjs");
    try {
      // `stop` is honoured whatever the version, so it needs no probe first.
      await call(this.op, {}, { autoStart: false, health: this.health });
    } catch (e) {
      if (!["ENOENT", "ECONNREFUSED"].includes(/** @type {any} */ (e)?.code)) throw e;
      if (!(await stopLegacyPipe())) { print("sfd not running"); return 0; }
    }
    print("sfd stopping");
    return 0;
  }
};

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
    const { call, isRunning, VersionMismatchError } = await import("../client.mjs");
    if (!(await isRunning())) { print("sfd not running"); return 0; }
    try {
      await call(this.op, {}, { autoStart: false, health: this.health });
    } catch (e) {
      // A daemon that predates passive pings drained when probed, so it is gone by now.
      if (["ENOENT", "ECONNREFUSED"].includes(/** @type {any} */ (e)?.code)) { print("sfd not running"); return 0; }
      if (!(e instanceof VersionMismatchError)) throw e;
      // The request drained the old daemon, so its caches go with it.
      print("sfd reloaded: the old-version daemon is draining, and the next command starts a new one");
      return 0;
    }
    print("sfd reloaded");
    return 0;
  }
};

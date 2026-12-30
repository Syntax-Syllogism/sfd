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
    const { call, drainLegacyPipe, VersionMismatchError } = await import("../client.mjs");
    const { paths } = await import("../paths.mjs");
    try {
      await call(this.op, { passive: true }, { autoStart: false, health: this.health });
      print("sfd already running");
      return 0;
    } catch (e) {
      // Nothing answers, or an old-version daemon does: both need a daemon of this version.
      if (!(e instanceof VersionMismatchError) && !["ENOENT", "ECONNREFUSED"].includes(/** @type {any} */ (e)?.code)) throw e;
    }
    await drainLegacyPipe();
    // Starts the daemon, first draining an old-version one that still answers.
    await call(this.op, {}, { health: this.health, migrateLegacy: false });
    const p = paths();
    const endpoint = p.pipeFile ? (await import("../pipe-auth.mjs")).readPipeEndpoint(p.pipeFile).pipe : p.socket;
    print(`sfd started (${endpoint})`);
    return 0;
  }
};

import { print } from "./util.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "status",
  op: "status",
  args: "",
  summary: "Show daemon status",
  agentTip: ": daemon status",
  agentGroup: "lifecycle",
  targetOrg: false,
  health: true,
  async run({ values }) {
    const { call, VERSION } = await import("../client.mjs");
    const { paths } = await import("../paths.mjs");
    const p = paths();
    const stopped = () => { print(values.json ? { running: false } : "sfd not running"); return 0; };
    // No probe first: a daemon that predates passive pings drains on the first mismatched
    // request, so that request has to be the one whose mismatch is reported.
    /** @type {any} */
    let res;
    try {
      res = await call(this.op, {}, { autoStart: false, health: this.health });
    } catch (e) {
      if (["ENOENT", "ECONNREFUSED"].includes(/** @type {any} */ (e)?.code)) return stopped();
      throw e;
    }
    const endpoint = typeof res.result?.socket === "string"
      ? res.result.socket
      : p.pipeFile ? (await import("../pipe-auth.mjs")).readPipeEndpoint(p.pipeFile).pipe : p.socket;
    const s = { running: true, version: VERSION, socket: endpoint, log: p.log, ...res.result };
    print(values.json ? s : `sfd ${VERSION} running (pid ${s.pid}, up ${s.uptimeSeconds}s), orgs: ${s.orgs.join(", ") || "none"}\nlog: ${s.log}${Object.keys(s.apiUsage ?? {}).length ? `\nAPI usage: ${Object.entries(s.apiUsage).map(([org, usage]) => `${org} ${usage.used}/${usage.limit}`).join(", ")}` : ""}${s.plugins?.length ? `\nplugins: ${s.plugins.map((/** @type {any} */ p) => `${p.name} ${p.worker}${p.rss ? ` ${Math.round(p.rss / 1024 / 1024)} MiB` : ""}`).join(", ")}` : ""}`);
    return 0;
  }
};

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
    const { call, isRunning, VERSION } = await import("../client.mjs");
    const { paths } = await import("../paths.mjs");
    if (!(await isRunning())) { print(values.json ? { running: false } : "sfd not running"); return 0; }
    /** @type {any} */
    const res = await call(this.op, {}, { autoStart: false, health: this.health });
    const s = { running: true, version: VERSION, socket: paths().socket, log: paths().log, ...res.result };
    print(values.json ? s : `sfd ${VERSION} running (pid ${s.pid}, up ${s.uptimeSeconds}s), orgs: ${s.orgs.join(", ") || "none"}\nlog: ${s.log}${Object.keys(s.apiUsage ?? {}).length ? `\nAPI usage: ${Object.entries(s.apiUsage).map(([org, usage]) => `${org} ${usage.used}/${usage.limit}`).join(", ")}` : ""}${s.plugins?.length ? `\nplugins: ${s.plugins.map((/** @type {any} */ p) => `${p.name} ${p.worker}${p.rss ? ` ${Math.round(p.rss / 1024 / 1024)} MiB` : ""}`).join(", ")}` : ""}`);
    return 0;
  }
};

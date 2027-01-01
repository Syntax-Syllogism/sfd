// agent preview start, send, end and sessions.
import { agentCommand, exactlyOne, projectArgs, required } from "./agent-common.mjs";
import { contextVariables } from "./context-variables.mjs";
import { UsageError } from "../usage-error.mjs";

const agentFlags = /** @type {import("./types.js").SfFlagSpec[]} */ ([["n api-name", "--api-name", true], ["authoring-bundle", "--authoring-bundle", true]]);
const agentOptions = /** @type {const} */ ({ "api-name": { type: "string", short: "n" }, "authoring-bundle": { type: "string" } });
const agentRef = (/** @type {Record<string, any>} */ values) => ({ apiName: values["api-name"], authoringBundle: values["authoring-bundle"] });

export const start = agentCommand({
  name: "agent preview start",
  op: "agentPreviewStart",
  flags: [...agentFlags, ["use-live-actions", "--use-live-actions", false], ["simulate-actions", "--simulate-actions", false],
    ["context-variables", "--context-variables", true, true], ["context-variables-json", "--context-variables-json", true]],
  oneOf: ["api-name", "authoring-bundle"],
  options: {
    ...agentOptions,
    "use-live-actions": { type: "boolean" },
    "simulate-actions": { type: "boolean" },
    "context-variables": { type: "string", multiple: true },
    "context-variables-json": { type: "string" }
  },
  args: "-n <agent> | --authoring-bundle <name>",
  summary: "Start an agent preview session. -n/--api-name or --authoring-bundle (needs\n--use-live-actions or --simulate-actions), --context-variables Name=Value, --context-variables-json",
  agentTip: "-n <agent>: start preview",
  confirm: true,
  defaultWaitMinutes: 10,
  request(ctx) {
    const { values, org } = ctx;
    exactlyOne(values, ["api-name", "authoring-bundle"], "agent preview start");
    const live = values["use-live-actions"], simulated = values["simulate-actions"];
    if (live && simulated) throw new UsageError("Use either --use-live-actions or --simulate-actions.");
    if (values["authoring-bundle"] && !live && !simulated) throw new UsageError("--authoring-bundle needs --use-live-actions or --simulate-actions.");
    return {
      ...projectArgs(ctx), ...agentRef(values), useLiveActions: live, simulateActions: simulated,
      contextVariables: contextVariables(values["context-variables"], values["context-variables-json"]), org: org()
    };
  },
  show: ({ data }) => `started preview session ${data.sessionId} for ${data.agentApiName}`
});

export const send = agentCommand({
  name: "agent preview send",
  op: "agentPreviewSend",
  flags: [...agentFlags, ["session-id", "--session-id", true], ["u utterance", "--utterance", true]],
  requiredFlags: ["utterance"],
  oneOf: ["api-name", "authoring-bundle"],
  options: { ...agentOptions, "session-id": { type: "string" }, utterance: { type: "string", short: "u" } },
  args: "-u <text> -n <agent>",
  summary: "Send a message to a preview session. -u/--utterance, -n/--api-name or\n--authoring-bundle, --session-id (needed with several sessions)",
  agentTip: "-u <text> -n <agent>: chat",
  confirm: true,
  defaultWaitMinutes: 10,
  request(ctx) {
    const { values, org } = ctx;
    const utterance = required(values, "utterance", "agent preview send");
    exactlyOne(values, ["api-name", "authoring-bundle"], "agent preview send");
    return { ...projectArgs(ctx), ...agentRef(values), sessionId: values["session-id"], utterance, org: org() };
  },
  show: ({ data }) => data.messages.map((/** @type {any} */ m) => m.message).filter(Boolean).join("\n")
});

export const end = agentCommand({
  name: "agent preview end",
  op: "agentPreviewEnd",
  flags: [...agentFlags, ["session-id", "--session-id", true], ["all", "--all", false], ["p no-prompt", "--no-prompt", false]],
  options: { ...agentOptions, "session-id": { type: "string" }, all: { type: "boolean" }, "no-prompt": { type: "boolean", short: "p" } },
  args: "-n <agent> | --all -p",
  summary: "End preview sessions. -n/--api-name or --authoring-bundle, --session-id,\n--all -p (every cached session, or every session of the named agent)",
  agentTip: "-n <agent> | --all -p: end preview",
  confirm: true,
  defaultWaitMinutes: 10,
  request(ctx) {
    const { values, org } = ctx;
    if (values.all && values["session-id"]) throw new UsageError("Use either --session-id or --all.");
    if (values["api-name"] && values["authoring-bundle"]) throw new UsageError("Use either --api-name or --authoring-bundle.");
    if (!values.all) exactlyOne(values, ["api-name", "authoring-bundle"], "agent preview end");
    // sf asks before ending several sessions; sfd never prompts.
    else if (!values["no-prompt"]) throw new UsageError("agent preview end --all needs -p/--no-prompt.");
    return { ...projectArgs(ctx), ...agentRef(values), sessionId: values["session-id"], all: values.all, org: org() };
  },
  show: ({ data }) => (data.ended ?? [data]).map((/** @type {any} */ s) => `ended session ${s.sessionId}; traces: ${s.tracesPath}`).join("\n") || "no preview sessions to end"
});

export const sessions = agentCommand({
  name: "agent preview sessions",
  op: "agentPreviewSessions",
  targetOrg: false,
  options: {},
  args: "",
  summary: "List the project's cached preview sessions (local)",
  agentTip: ": preview sessions",
  request({ values, projectDir }) {
    if (values["target-org"] !== undefined) throw new UsageError("agent preview sessions accepts no target org.");
    return { projectDir: projectDir() };
  },
  show: ({ data }) => data.map((/** @type {any} */ s) => `${s.displayName ?? s.agentId}  ${s.sessionId}  ${s.sessionType}  ${s.timestamp}`).join("\n") || "no preview sessions"
});

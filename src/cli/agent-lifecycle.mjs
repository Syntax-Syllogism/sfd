// agent activate, deactivate, create and the authoring bundle commands.
import { agentCommand, existingFile, projectArgs, required } from "./agent-common.mjs";
import { UsageError } from "../usage-error.mjs";

const apiNameOption = /** @type {const} */ ({ type: "string", short: "n" });

export const activate = agentCommand({
  name: "agent activate",
  op: "agentActivate",
  subcommandError: "agent needs activate, deactivate, create, validate authoring-bundle, publish authoring-bundle, test or preview. Run sfd --help.",
  flags: [["n api-name", "--api-name", true], ["version", "--version", true]],
  requiredFlags: ["api-name"],
  options: { "api-name": apiNameOption, version: { type: "string" } },
  args: "-n <api-name>",
  summary: "Activate an agent. -n/--api-name; --version <n> (default: the latest inactive one)",
  agentTip: "-n <name>: activate",
  confirm: true,
  request({ values, org }) {
    const apiName = required(values, "api-name", "agent activate");
    const version = values.version === undefined ? undefined : Number(values.version);
    if (version !== undefined && !(Number.isSafeInteger(version) && version > 0)) throw new UsageError("--version must be a positive integer.");
    return { apiName, version, org: org() };
  },
  show: ({ agent, data }) => `${agent} v${data.version} activated.`
});

export const deactivate = agentCommand({
  name: "agent deactivate",
  op: "agentDeactivate",
  flags: [["n api-name", "--api-name", true]],
  requiredFlags: ["api-name"],
  options: { "api-name": apiNameOption },
  args: "-n <api-name>",
  summary: "Deactivate an agent's active version. -n/--api-name",
  agentTip: "-n <name>: deactivate",
  confirm: true,
  request: ({ values, org }) => ({ apiName: required(values, "api-name", "agent deactivate"), org: org() }),
  show: ({ agent, data }) => `${agent} v${data.version} deactivated.`
});

export const create = agentCommand({
  name: "agent create",
  op: "agentCreate",
  flags: [["name", "--name", true], ["api-name", "--api-name", true], ["spec", "--spec", true], ["preview", "--preview", false]],
  // sf does not require --api-name: it prompts for one, even under --json. The
  // rewriter leaves that call to sf rather than save under a generated name.
  requiredFlags: ["name", "spec", "api-name"],
  options: { name: { type: "string" }, "api-name": apiNameOption, spec: { type: "string" }, preview: { type: "boolean" } },
  args: "--name <label> --spec <yaml>",
  summary: "Create an agent from an agent spec. --name, --spec <yaml>, --api-name,\n--preview (write the generated definition to a JSON file; save nothing)",
  agentTip: "--name <n> --spec <yaml>: create",
  confirm: true,
  defaultWaitMinutes: 30,
  request(ctx) {
    const { values, cwd, org } = ctx;
    const name = required(values, "name", "agent create");
    const spec = existingFile(cwd, required(values, "spec", "agent create"));
    const apiName = values["api-name"];
    if (apiName !== undefined && !(apiName.length <= 80 && /^[A-Za-z][A-Za-z0-9_]*[A-Za-z0-9]+$/.test(apiName))) {
      throw new UsageError("--api-name must start with a letter, hold only letters, numbers and underscores, and be at most 80 characters.");
    }
    return { ...projectArgs(ctx), name, apiName, spec, preview: values.preview, org: org() };
  },
  show: ({ agent, data }) => data.previewFilePath ? `preview written to ${data.previewFilePath}`
    : data.isSuccess === false ? `failed to create ${agent}: ${data.errorMessage}`
      : `created agent ${agent}`,
  // As sf does, the JSON envelope reports a refused create as a result, not an error.
  okStatus: result => result.data.isSuccess === false ? 1 : 0
});

export const validate = agentCommand({
  name: "agent validate authoring-bundle",
  op: "agentValidateBundle",
  flags: [["n api-name", "--api-name", true]],
  requiredFlags: ["api-name"],
  options: { "api-name": apiNameOption },
  args: "-n <api-name>",
  summary: "Compile an agent authoring bundle without publishing it. -n/--api-name",
  agentTip: "-n <name>: compile bundle",
  defaultWaitMinutes: 10,
  request: ctx => ({ apiName: required(ctx.values, "api-name", "agent validate authoring-bundle"), ...projectArgs(ctx), org: ctx.org() }),
  show: ({ agent, data }) => data.success ? `${agent} compiled successfully.` : undefined
});

export const publish = agentCommand({
  name: "agent publish authoring-bundle",
  op: "agentPublishBundle",
  flags: [["n api-name", "--api-name", true], ["skip-retrieve", "--skip-retrieve", false], ["v verbose", "--verbose", false], ["concise", "--concise", false]],
  requiredFlags: ["api-name"],
  options: { "api-name": apiNameOption, "skip-retrieve": { type: "boolean" }, verbose: { type: "boolean", short: "v" }, concise: { type: "boolean" } },
  args: "-n <api-name>",
  summary: "Publish an agent authoring bundle. -n/--api-name, --skip-retrieve,\n-v/--verbose or --concise",
  agentTip: "-n <name>: publish bundle",
  confirm: true,
  defaultWaitMinutes: 33,
  request(ctx) {
    const { values, org } = ctx;
    const apiName = required(values, "api-name", "agent publish authoring-bundle");
    if (values.verbose && values.concise) throw new UsageError("Use either --verbose or --concise.");
    return { ...projectArgs(ctx), apiName, skipRetrieve: values["skip-retrieve"], verbose: values.verbose, org: org() };
  },
  show({ data }, { values }) {
    if (!data.success) return undefined;
    const head = `published ${data.botDeveloperName}`;
    if (values.concise) return head;
    return [`${head}; retrieved ${data.summary.retrieved}, deployed ${data.summary.deployed}`,
      ...(data.retrievedComponents ?? []).map((/** @type {string} */ c) => `retrieved ${c}`),
      ...(data.deployedComponents ?? []).map((/** @type {string} */ c) => `deployed ${c}`)].join("\n");
  }
});

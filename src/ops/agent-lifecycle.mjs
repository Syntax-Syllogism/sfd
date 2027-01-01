// agent activate, deactivate and create.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EFFECTS } from "./effects.mjs";
import { agentConnection, clearMetadataCaches, failedCall, inProject, namedError } from "./agent-util.mjs";
import { soqlString } from "../sf-util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @typedef {import("../types.js").OpContext} OpContext */

// plugin-agent's agentActivation helper is not exported by @salesforce/agents.
const UNSUPPORTED_AGENTS = ["Copilot_for_Salesforce"];

/** @param {OpContext} ctx @param {any} connection @param {string} apiName */
async function findAgent(ctx, connection, apiName) {
  const { Agent } = ctx.agents();
  const found = (await Agent.listRemote(connection)).find((/** @type {any} */ a) => a.DeveloperName === apiName);
  if (!found) throw namedError("AgentNotFound", `Agent '${apiName}' not found in the org. Check that the API name is correct and that the agent exists.`);
  if (found.IsDeleted) throw namedError("AgentIsDeletedError", `Agent ${apiName} has been deleted and can't be activated.`);
  if (UNSUPPORTED_AGENTS.includes(found.DeveloperName)) throw namedError("AgentIsDefaultError", `Agent ${apiName} is the default Agentforce agent in your org and you can't change its activation status.`);
  return Agent.init({ connection, apiNameOrId: found.Id });
}

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentActivateArgs>} */
export const activate = {
  name: "agentActivate", effects: EFFECTS.agentActivate, retry: "never", project: false, policy: true,
  run: async (ctx, { apiName, version }) => {
    const agent = await findAgent(ctx, await agentConnection(ctx), apiName);
    const warnings = [];
    let chosen = version;
    if (chosen === undefined) {
      const versions = (await agent.getBotMetadata()).BotVersions.records.filter((/** @type {any} */ v) => !v.IsDeleted);
      const available = versions.length === 1 ? versions : versions.filter((/** @type {any} */ v) => v.Status !== "Active");
      if (!available.length) throw namedError("NoVersionsAvailableError", "No versions available to activate. All versions are already in the target state.");
      chosen = Math.max(...available.map((/** @type {any} */ v) => v.VersionNumber));
      if (available.length > 1) warnings.push(`No version specified, automatically selected latest available version: ${chosen}`);
    }
    let result;
    try { result = await agent.activate(chosen); }
    catch (error) { throw failedCall("ActivationFailed", "Failed to activate agent", error); }
    return { data: { success: true, version: result.VersionNumber }, agent: apiName, warnings };
  }
};

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentNameArgs>} */
export const deactivate = {
  name: "agentDeactivate", effects: EFFECTS.agentDeactivate, retry: "never", project: false, policy: true,
  run: async (ctx, { apiName }) => {
    const agent = await findAgent(ctx, await agentConnection(ctx), apiName);
    let result;
    try { result = await agent.deactivate(); }
    catch (error) { throw failedCall("DeactivationFailed", "Failed to deactivate agent", error); }
    return { data: { success: true, version: result.VersionNumber }, agent: apiName };
  }
};

const SPEC_FIELDS = ["agentType", "role", "companyName", "companyDescription", "topics"];

/** @param {any} spec */
function validateSpec(spec) {
  const missing = SPEC_FIELDS.filter(field => !spec?.[field]);
  if (missing.length) throw new UsageError(`Agent spec is missing: ${missing.join(", ")}.`);
  if (!["customer", "internal"].includes(String(spec.agentType).trim())) throw new UsageError(`Invalid agentType in the agent spec: ${spec.agentType}. Use customer or internal.`);
  if (spec.tone && !["formal", "casual", "neutral"].includes(spec.tone)) throw new UsageError(`Invalid tone in the agent spec: ${spec.tone}. Use formal, casual or neutral.`);
}

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentCreateArgs>} */
export const create = {
  name: "agentCreate", effects: EFFECTS.agentCreate, retry: "never", project: true, policy: true,
  run: (ctx, args) => inProject(ctx, args, async project => {
    const { name, apiName = ctx.core.generateApiName(name), spec: specPath, preview, cwd, org } = args;
    const spec = ctx.yaml().parse(await readFile(specPath, "utf8"));
    validateSpec(spec);
    const { Agent } = ctx.agents();
    const connection = await agentConnection(ctx);
    /** @type {any} */
    const config = {
      agentType: String(spec.agentType).trim(),
      generationInfo: { defaultInfo: {
        role: spec.role, companyName: spec.companyName, companyDescription: spec.companyDescription,
        preDefinedTopics: spec.topics, ...(spec.companyWebsite ? { companyWebsite: spec.companyWebsite } : {})
      } },
      generationSettings: {}
    };
    if (!preview) {
      config.saveAgent = true;
      config.agentSettings = { agentName: name, agentApiName: apiName };
      if (spec.agentUser) config.agentSettings.userId = (await connection.singleRecordQuery(`SELECT Id FROM User WHERE Username = ${soqlString(spec.agentUser)}`)).Id;
      if (spec.enrichLogs) config.agentSettings.enrichLogs = spec.enrichLogs;
      if (spec.tone) config.agentSettings.tone = spec.tone;
    }
    let response;
    try { response = await Agent.create(connection, project, config); }
    finally { if (!preview) clearMetadataCaches(ctx, org); }
    if (!preview || !response.isSuccess) return { data: response, agent: apiName };
    const previewFilePath = join(cwd, `${apiName}_Preview_${new Date().toISOString().replaceAll(":", "-")}.json`);
    await writeFile(previewFilePath, JSON.stringify(response, null, 2));
    return { data: { ...response, previewFilePath }, agent: apiName };
  })
};

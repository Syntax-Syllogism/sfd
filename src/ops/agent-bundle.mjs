// agent validate authoring-bundle and agent publish authoring-bundle.
import { EFFECTS } from "./effects.mjs";
import { agentConnection, clearMetadataCaches, inProject } from "./agent-util.mjs";

/** @param {any[]} [errors] */
function compileFailure(errors = []) {
  const message = errors.map(e => `${e.errorType}: ${e.description} [Ln ${e.lineStart}, Col ${e.colStart}]`).join("\n") || "Unknown compilation error occurred";
  return { data: { success: false, errors }, error: { name: "CompileAgentScriptError", message, data: { errors } }, exitCode: 1 };
}

/** @param {import("../types.js").OpContext} ctx @param {any} project @param {string} aabName */
async function authoringAgent(ctx, project, aabName) {
  const { Agent } = ctx.agents();
  return Agent.init({ connection: await agentConnection(ctx), project, aabName });
}

// Compiling asks the org to check the script and stores nothing there.
/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentBundleArgs>} */
export const validate = {
  name: "agentValidateBundle", effects: EFFECTS.agentValidateBundle, retry: "safe", project: true, policy: true,
  run: (ctx, args) => inProject(ctx, args, async project => {
    const result = await (await authoringAgent(ctx, project, args.apiName)).compile();
    return result.status === "success" ? { data: { success: true }, agent: args.apiName } : compileFailure(result.errors);
  })
};

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentPublishArgs>} */
export const publish = {
  name: "agentPublishBundle", effects: EFFECTS.agentPublishBundle, retry: "never", project: true, policy: true,
  run: (ctx, args) => inProject(ctx, args, async project => {
    const agent = await authoringAgent(ctx, project, args.apiName);
    const compiled = await agent.compile();
    if (compiled.status !== "success") return compileFailure(compiled.errors);
    /** @type {string[]} */
    const retrieved = [];
    /** @type {string[]} */
    const deployed = [];
    // The publisher reports its metadata transfers only as lifecycle events. The
    // project queue keeps these listeners from seeing another command's deploy.
    const lifecycle = ctx.core.Lifecycle.getInstance();
    lifecycle.on("scopedPostRetrieve", async (/** @type {any} */ event) => {
      for (const file of [event.retrieveResult.response.fileProperties ?? []].flat()) retrieved.push(`${file.type}${file.fullName ? `:${file.fullName}` : ""}`);
    });
    lifecycle.on("scopedPostDeploy", async (/** @type {any} */ event) => {
      for (const file of [event.deployResult.response.details?.componentSuccesses ?? []].flat()) deployed.push(`${file.componentType}${file.fullName ? `:${file.fullName}` : ""}`);
    });
    let result;
    try { result = await agent.publish(args.skipRetrieve); }
    finally {
      lifecycle.removeAllListeners("scopedPostRetrieve");
      lifecycle.removeAllListeners("scopedPostDeploy");
      clearMetadataCaches(ctx, args.org);
    }
    return {
      data: {
        success: true, botDeveloperName: result.developerName,
        ...(args.verbose ? { retrievedComponents: retrieved, deployedComponents: deployed } : {}),
        summary: { retrieved: retrieved.length, deployed: deployed.length }
      },
      agent: args.apiName
    };
  })
};

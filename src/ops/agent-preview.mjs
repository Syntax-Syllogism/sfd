// agent preview start, send, end and sessions. The agents library owns the
// session store (.sfdx/agents in the project), so sf and sfd share sessions.
import { EFFECTS } from "./effects.mjs";
import { agentConnection, failedCall, inProject, namedError } from "./agent-util.mjs";

/** @typedef {import("../types.js").OpContext} OpContext */
/** @typedef {{ apiName?: string, authoringBundle?: string }} AgentRef */

/**
 * @param {OpContext} ctx @param {any} connection @param {any} project @param {AgentRef} ref
 * @param {boolean} [anyFailure] sf's `send` and `end` call every load failure "not found"; `start` does not.
 */
async function previewAgent(ctx, connection, project, { apiName, authoringBundle }, anyFailure) {
  const { Agent } = ctx.agents();
  try {
    return await Agent.init(authoringBundle ? { connection, project, aabName: authoringBundle } : { connection, project, apiNameOrId: apiName });
  } catch (error) {
    if (anyFailure || /not found/i.test(error.message) || error.code === "ENOENT") {
      throw namedError("AgentNotFound", `Agent '${authoringBundle ?? apiName}' not found. Check that the API name is correct and that the agent exists in your org or project.`, error);
    }
    throw error;
  }
}

/**
 * @param {OpContext} ctx @param {any} project @param {any} agent @param {string | undefined} sessionId
 * @param {string} [restart] What `send` adds to sf's invalid-session message.
 */
async function pickSession(ctx, project, agent, sessionId, restart = "") {
  const agents = ctx.agents();
  let id = sessionId;
  if (id === undefined) {
    const cached = await agents.getCachedPreviewSessionIds(project, agent);
    if (!cached.length) throw namedError("PreviewSessionNotFound", 'No agent preview session found. Run "sfd agent preview start" to start a new agent preview session.');
    if (cached.length > 1) throw namedError("PreviewSessionAmbiguous", `Multiple preview sessions found for this agent. Use the --session-id flag to identify a specific session. Sessions: ${cached.join(", ")}`);
    id = /** @type {string} */ (cached[0]);
  }
  agent.setSessionId(id);
  try { await agents.validatePreviewSession(agent); }
  catch (error) { throw namedError("PreviewSessionInvalid", `Preview session '${id}' is invalid or has expired.${restart}`, error); }
  return id;
}

/** @param {OpContext} ctx @param {any} agent @param {string} sessionId */
async function endSession(ctx, agent, sessionId) {
  const agents = ctx.agents();
  const tracesPath = await agent.getHistoryDir();
  await (agent instanceof agents.ProductionAgent ? agent.preview.end("UserRequest") : agent.preview.end());
  // Ending clears the agent's session ID, which removing the marker needs.
  agent.setSessionId(sessionId);
  await agents.removePreviewSessionCache(agent);
  return { sessionId, tracesPath };
}

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentPreviewStartArgs>} */
export const start = {
  name: "agentPreviewStart", effects: EFFECTS.agentPreviewStart, retry: "never", project: true, policy: true,
  run: (ctx, args) => inProject(ctx, args, async project => {
    const agents = ctx.agents();
    const identifier = args.authoringBundle ?? args.apiName;
    const agent = await previewAgent(ctx, await agentConnection(ctx), project, args);
    const warnings = [];
    let sessionType = args.simulateActions ? "simulated" : "live";
    if (agent instanceof agents.ScriptAgent) agent.preview.setMockMode(args.simulateActions ? "Mock" : "Live Test");
    if (agent instanceof agents.ProductionAgent) {
      sessionType = "published";
      if (args.useLiveActions || args.simulateActions) warnings.push("Published agents always use real actions; --use-live-actions and --simulate-actions have no effect for published agents.");
    }
    let session;
    try { session = await agent.preview.start({ contextVariables: args.contextVariables ?? [] }); }
    catch (error) { throw failedCall("PreviewStartFailed", "Failed to start preview session", error); }
    await agents.createPreviewSessionCache(agent, { displayName: identifier, sessionType });
    return { data: { sessionId: session.sessionId, agentApiName: identifier }, warnings };
  })
};

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentPreviewSendArgs>} */
export const send = {
  name: "agentPreviewSend", effects: EFFECTS.agentPreviewSend, retry: "never", project: true, policy: true,
  run: (ctx, args) => inProject(ctx, args, async project => {
    const agent = await previewAgent(ctx, await agentConnection(ctx), project, args, true);
    const sessionId = await pickSession(ctx, project, agent, args.sessionId, ' Start a new session with "sfd agent preview start".');
    let response;
    try { response = await agent.preview.send(args.utterance); }
    catch (error) { throw failedCall("PreviewSendFailed", "Failed to send message to preview session", error); }
    return { data: { messages: response.messages ?? [], agentApiName: args.authoringBundle ?? args.apiName, sessionId } };
  })
};

/** @type {import("../types.js").BuiltinOp<import("../types.js").AgentPreviewEndArgs>} */
export const end = {
  name: "agentPreviewEnd", effects: EFFECTS.agentPreviewEnd, retry: "never", project: true, policy: true,
  run: (ctx, args) => inProject(ctx, args, async project => {
    const connection = await agentConnection(ctx);
    if (!args.all) {
      const agent = await previewAgent(ctx, connection, project, args, true);
      const sessionId = await pickSession(ctx, project, agent, args.sessionId);
      try { return { data: await endSession(ctx, agent, sessionId) }; }
      catch (error) { throw failedCall("PreviewEndFailed", "Failed to end preview session", error); }
    }
    const agents = ctx.agents();
    /** @type {{ ref: AgentRef, sessionIds: string[] }[]} */
    let groups;
    if (args.apiName || args.authoringBundle) {
      const agent = await previewAgent(ctx, connection, project, args, true);
      groups = [{ ref: args, sessionIds: await agents.getCachedPreviewSessionIds(project, agent) }];
    } else {
      groups = (await agents.listCachedPreviewSessions(project)).map((/** @type {any} */ entry) => ({
        ref: entry.sessions[0]?.sessionType === "published" ? { apiName: entry.agentId } : { authoringBundle: entry.agentId },
        sessionIds: entry.sessions.map((/** @type {any} */ s) => s.sessionId)
      }));
    }
    const ended = [];
    /** @type {string[]} */
    const failed = [];
    for (const { ref, sessionIds } of groups) {
      if (!sessionIds.length) continue;
      let agent;
      try { agent = await previewAgent(ctx, connection, project, ref); }
      catch (error) { failed.push(...sessionIds.map(id => `${id}: ${error.message}`)); continue; }
      for (const id of sessionIds) {
        try {
          await pickSession(ctx, project, agent, id);
          ended.push(await endSession(ctx, agent, id));
        } catch (error) { failed.push(`${id}: ${error.message}`); }
      }
    }
    if (!failed.length) return { data: { ended } };
    const endedIds = ended.length ? `: [${ended.map(session => session.sessionId).join(", ")}]` : "";
    const message = `Failed to end ${failed.length} session(s): [${failed.join(", ")}]. Successfully ended ${ended.length} session(s)${endedIds}.`;
    return { data: { ended }, error: { name: "PreviewEndPartialFailure", message }, exitCode: 68 };
  })
};

// Reads the project's session files only, so it needs no org.
/** @type {import("../types.js").BuiltinOp<{ projectDir: string }>} */
export const sessions = {
  name: "agentPreviewSessions", effects: EFFECTS.agentPreviewSessions, retry: "safe", project: false, policy: false, needsOrg: false,
  run: async (ctx, { projectDir }) => {
    const entries = await ctx.agents().listCachedPreviewSessions(await ctx.core.SfProject.resolve(projectDir));
    return { data: entries.flatMap((/** @type {any} */ { agentId, displayName, sessions }) =>
      sessions.map((/** @type {any} */ { sessionId, timestamp, sessionType }) => ({ agentId, displayName, sessionId, timestamp, sessionType }))) };
  }
};

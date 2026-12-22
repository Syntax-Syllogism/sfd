import { EFFECTS } from "./effects.mjs";
import { summarizeDeploy } from "../format.mjs";
import { abortable, disconnected, throwIfAborted } from "../sf-util.mjs";

/** @type {import("../types.js").BuiltinOp<import("../types.js").DeployArgs>} */
export default {
  name: "deploy", effects: EFFECTS.deploy, retry: "never", project: true, policy: true,
  run: async (ctx, { org, projectDir, sourcePaths, metadata, checkOnly, testLevel, tests, waitMinutes = 33 }) => {
    const { conn, org: o, core, Duration, signal, emit, onCancel, warn, state } = ctx;
    const { ComponentSetBuilder } = ctx.sdr();
    ctx.clearProjects();
    const project = await core.SfProject.resolve(projectDir);
    const packageDirs = project.getUniquePackageDirectories().map((/** @type {any} */ d) => d.fullPath);
    const cs = await ComponentSetBuilder.build({
      projectDir,
      sourceapiversion: project.getSfProjectJson().get("sourceApiVersion"),
      sourcepath: sourcePaths?.length ? sourcePaths : undefined,
      metadata: metadata?.length ? { metadataEntries: metadata, directoryPaths: packageDirs } : undefined
    });
    if (cs.size === 0) throw new Error("Nothing to deploy: no source components matched.");
    // The Metadata API serializes undefined as the string "undefined", so only set what was asked.
    /** @type {Record<string, unknown>} */
    const apiOptions = { checkOnly: Boolean(checkOnly), rollbackOnError: true };
    if (tests?.length) Object.assign(apiOptions, { testLevel: "RunSpecifiedTests", runTests: tests });
    if (testLevel) apiOptions.testLevel = testLevel;
    throwIfAborted(signal);
    const deploy = await cs.deploy({ usernameOrConnection: conn, apiOptions });
    // The session-expiry message names this ID.
    state.deployId = deploy.id;
    emit?.({ event: "progress", phase: "deploy", message: `deploy ${deploy.id ?? "(id unavailable)"} started`, deployId: deploy.id });
    if (typeof deploy.onUpdate === "function") {
      deploy.onUpdate((/** @type {any} */ res) => {
        const done = res?.numberComponentsDeployed ?? res?.numberTestsCompleted;
        const total = res?.numberComponentsTotal ?? res?.numberTestsTotal;
        emit?.({ event: "progress", phase: res?.status ?? "deploy", done, total, deployId: deploy.id });
      });
    }
    /** @type {Promise<void> | undefined} */
    let cancelPromise;
    const cancelDeploy = () => (cancelPromise ??= Promise.resolve().then(async () => { await deploy.cancel(); }));
    if (typeof deploy.cancel === "function") {
      onCancel?.(cancelDeploy);
    }
    const deployMsg = `deploy ${deploy.id ?? "(id unavailable)"}; source tracking not updated for deploy ${deploy.id ?? "(id unavailable)"}`;
    // The deploy may still apply if polling ends without a result.
    let result;
    try {
      // Only explicit job cancellation may call deploy.cancel(); sync client
      // disconnects and daemon shutdown aborts leave remote org work running.
      if (signal?.aborted) {
        if (ctx.isCancelRequested?.()) {
          if (typeof deploy.cancel === "function") {
            try {
              await cancelDeploy();
            } catch (e) {
              const reason = e instanceof Error ? e.message : String(e);
              throw Object.assign(
                new Error(`Cancel failed for deploy ${deploy.id ?? "(id unavailable)"}; remote state is uncertain: ${reason}`),
                { name: "CancelFailed", errorCode: "cancel-failed", deployId: deploy.id }
              );
            }
          } else {
            throw Object.assign(
              new Error(`Deploy ${deploy.id ?? "(id unavailable)"} was submitted before cancellation and cannot be canceled via API; remote state is uncertain.`),
              { name: "CancelFailed", errorCode: "cancel-failed", deployId: deploy.id }
            );
          }
        } else {
          disconnected(warn, "deploy", org, deployMsg);
        }
        throwIfAborted(signal);
      }
      result = await abortable(deploy.pollStatus({ frequency: Duration.seconds(2), timeout: Duration.minutes(waitMinutes) }), signal,
        () => disconnected(warn, "deploy", org, deployMsg));
    } finally {
      if (cancelPromise) await cancelPromise.catch(() => {});
      if (!checkOnly && (result === undefined || result.response.success)) {
        const username = o.getUsername();
        ctx.session.clearDescribes(org, username);
        ctx.session.clearImpact(org, username);
      }
    }
    throwIfAborted(signal);
    // Keep scratch-org source tracking in step, as `sf project deploy start` does.
    if (result.response.success && !checkOnly && (await o.tracksSource())) {
      const st = await ctx.tracking().SourceTracking.create({ org: o, project });
      throwIfAborted(signal);
      await st.updateTrackingFromDeploy(result);
    }
    return summarizeDeploy(result.response);
  }
};

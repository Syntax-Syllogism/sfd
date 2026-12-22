import { EFFECTS } from "./effects.mjs";

/** @type {import("../types.js").BuiltinOp<import("../types.js").JobWaitArgs>} */
export default {
  name: "jobWait", effects: EFFECTS.jobWait, retry: "safe", project: false, policy: false, needsOrg: false,
  run: async ({ jobs, signal, emit }, { id, timeoutMinutes }) => {
    const timeoutMs = timeoutMinutes !== undefined ? timeoutMinutes * 60_000 : undefined;
    const job = await jobs?.wait(id, { timeoutMs, signal, emit });
    if (!job) throw Object.assign(new Error(`Job not found: ${id}`), { name: "JobNotFound", errorCode: "job-not-found" });
    return job;
  }
};

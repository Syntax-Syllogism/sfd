import { EFFECTS } from "./effects.mjs";

/** @type {import("../types.js").BuiltinOp<import("../types.js").JobStatusArgs>} */
export default {
  name: "jobStatus", effects: EFFECTS.jobStatus, retry: "safe", project: false, policy: false, needsOrg: false,
  run: async ({ jobs }, { id }) => {
    const job = jobs?.get(id);
    if (!job) throw Object.assign(new Error(`Job not found: ${id}`), { name: "JobNotFound", errorCode: "job-not-found" });
    return job;
  }
};

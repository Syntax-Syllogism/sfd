import { EFFECTS } from "./effects.mjs";

/** @type {import("../types.js").BuiltinOp<import("../types.js").JobCancelArgs>} */
export default {
  name: "jobCancel", effects: EFFECTS.jobCancel, retry: "safe", project: false, policy: false, needsOrg: false,
  run: async ({ jobs }, { id }) => {
    const outcome = await jobs?.cancel(id);
    if (!outcome) throw Object.assign(new Error(`Job not found: ${id}`), { name: "JobNotFound", errorCode: "job-not-found" });
    return outcome;
  }
};

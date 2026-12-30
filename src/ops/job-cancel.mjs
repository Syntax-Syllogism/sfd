import { EFFECTS } from "./effects.mjs";

/** @type {import("../types.js").BuiltinOp<import("../types.js").JobCancelArgs>} */
export default {
  name: "jobCancel", effects: EFFECTS.jobCancel, retry: "never", project: false, policy: true, needsOrg: false,
  // Only a cancel that reaches an org is gated, and against the org the job was started for.
  policyTarget: (jobs, { id }) => jobs.cancelTarget(id),
  run: async ({ jobs }, { id }) => {
    const outcome = await jobs?.cancel(id);
    if (!outcome) throw Object.assign(new Error(`Job not found: ${id}`), { name: "JobNotFound", errorCode: "job-not-found" });
    return outcome;
  }
};

import { EFFECTS } from "./effects.mjs";

/** @type {import("../types.js").BuiltinOp<import("../types.js").JobListArgs>} */
export default {
  name: "jobList", effects: EFFECTS.jobList, retry: "safe", project: false, policy: false, needsOrg: false,
  run: async ({ jobs }) => ({ jobs: jobs?.list() ?? [] })
};

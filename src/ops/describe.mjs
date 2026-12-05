import { EFFECTS } from "./effects.mjs";
import { compactDescribe } from "../format.mjs";

/** @type {import("../types.js").BuiltinOp<import("../types.js").DescribeArgs>} */
export default {
  name: "describe", effects: EFFECTS.describe, retry: "safe", project: false, policy: true,
  run: async ({ conn, org: resolvedOrg, session }, { org, sobject, tooling, raw, fresh }) => {
    if (fresh) session.clearDescribes(org, resolvedOrg.getUsername());
    const d = await session.describeSObject(org, conn, sobject, { tooling });
    return raw ? d : compactDescribe(d);
  }
};

import { EFFECTS } from "./effects.mjs";
import { compactDescribe } from "../format.mjs";

/** @type {import("../types.js").BuiltinOp<import("../types.js").DescribeArgs>} */
export default {
  name: "describe", effects: EFFECTS.describe, retry: "safe", project: false, policy: true,
  run: async ({ conn, session }, { org, sobject, tooling, raw }) => {
    const d = await session.describeSObject(org, conn, sobject, { tooling });
    return raw ? d : compactDescribe(d);
  }
};

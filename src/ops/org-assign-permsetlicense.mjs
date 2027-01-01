import { EFFECTS } from "./effects.mjs";
import { isSessionError, soqlString } from "../sf-util.mjs";

/** @type {import("../types.js").BuiltinOp<import("../types.js").AssignArgs>} */
export default {
  name: "orgAssignPermsetLicense", effects: EFFECTS.orgAssignPermsetLicense, retry: "never", project: false, policy: true,
  run: async (ctx, { names, onBehalfOf }) => {
    const conn = /** @type {any} */ (ctx.conn);
    const org = /** @type {any} */ (ctx.org);
    const { aliases } = await ctx.core.StateAggregator.getInstance();
    const users = (onBehalfOf?.length ? onBehalfOf : [org.getUsername()]).map(name => aliases.resolveUsername(name));
    /** @type {{ name: string, value: string }[]} */
    const successes = [];
    /** @type {{ name: string, message: string }[]} */
    const failures = [];
    /** @type {string[]} */
    const warnings = [];
    for (const license of names) {
      let licenseId;
      try {
        licenseId = (await conn.singleRecordQuery(`SELECT Id FROM PermissionSetLicense WHERE DeveloperName = ${soqlString(license)} OR MasterLabel = ${soqlString(license)}`)).Id;
      } catch (error) {
        if (isSessionError(error)) throw error;
        // Only "no such record" means the license is missing; a limit, an access
        // error or two matches keep their own message.
        const message = error.name === "SingleRecordQuery_NoRecords" ? `PermissionSetLicense not found: ${license}`
          : error.message || "error contained no message";
        for (const name of users) failures.push({ name, message });
        continue;
      }
      for (const name of users) {
        try {
          const assignee = (await conn.singleRecordQuery(`SELECT Id FROM User WHERE Username = ${soqlString(name)}`)).Id;
          const created = await conn.sobject("PermissionSetLicenseAssign").create({ AssigneeId: assignee, PermissionSetLicenseId: licenseId });
          if (created?.success === false) throw new Error(created.errors?.map((/** @type {any} */ e) => e.message ?? e).join("; ") || "error contained no message");
          successes.push({ name, value: license });
        } catch (error) {
          if (isSessionError(error)) throw error;
          // Already assigned is the wanted end state, as sf treats it.
          if (error.message?.startsWith("duplicate value found")) {
            warnings.push(`The user "${name}" already has the Permission Set License "${license}"`);
            successes.push({ name, value: license });
          } else failures.push({ name, message: error.message || "error contained no message" });
        }
      }
    }
    return { successes, failures, warnings };
  }
};

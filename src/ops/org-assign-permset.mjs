import { EFFECTS } from "./effects.mjs";
import { isSessionError, soqlString } from "../sf-util.mjs";

// Permission set API names hold only word characters. core interpolates the name
// into SOQL unescaped, so anything that could end the string never reaches it.
const UNSAFE_NAME = /['\\]/;

/**
 * The structured errors of a failed assignment, as plugin-user reports them.
 * @param {any} error
 */
function failure(error) {
  const details = Array.isArray(error.data) ? error.data
    .filter((/** @type {any} */ d) => typeof d?.message === "string")
    .map((/** @type {any} */ d) => ({
      message: d.message,
      errorCode: typeof d.errorCode === "string" ? d.errorCode : undefined,
      fields: Array.isArray(d.fields) ? d.fields.filter((/** @type {unknown} */ f) => typeof f === "string") : []
    })) : [];
  const message = details.length > 1 ? "Multiple errors occurred. See JSON output for details." : details[0]?.message ?? error.message;
  return { message, ...(details.length ? { details } : {}) };
}

/** @type {import("../types.js").BuiltinOp<import("../types.js").AssignArgs>} */
export default {
  name: "orgAssignPermset", effects: EFFECTS.orgAssignPermset, retry: "never", project: false, policy: true,
  run: async (ctx, { names, onBehalfOf }) => {
    const { core } = ctx;
    const conn = /** @type {any} */ (ctx.conn);
    const org = /** @type {any} */ (ctx.org);
    const { aliases } = await core.StateAggregator.getInstance();
    // Resolve every user first, so an unknown one fails before anything is assigned.
    const targets = [];
    for (const name of onBehalfOf?.length ? onBehalfOf : [org.getUsername()]) {
      const row = await conn.singleRecordQuery(`SELECT Id FROM User WHERE Username = ${soqlString(aliases.resolveUsername(name))}`);
      targets.push({ name, id: row.Id });
    }
    const user = await core.User.create({ org });
    /** @type {{ name: string, value: string }[]} */
    const successes = [];
    /** @type {{ name: string, message: string, details?: unknown[] }[]} */
    const failures = [];
    for (const { name, id } of targets) {
      for (const permSet of names) {
        if (UNSAFE_NAME.test(permSet)) {
          failures.push({ name, message: `Invalid permission set name: ${permSet}` });
          continue;
        }
        try {
          await user.assignPermissionSets(id, [permSet]);
          successes.push({ name, value: permSet });
        } catch (error) {
          if (isSessionError(error)) throw error;
          failures.push({ name, ...failure(error) });
        }
      }
    }
    return { successes, failures };
  }
};

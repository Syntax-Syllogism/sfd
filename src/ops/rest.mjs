import { EFFECTS, restEffects } from "./effects.mjs";
import { UsageError } from "../usage-error.mjs";

/** @param {string} url @param {string} instanceUrl */
function orgUrl(url, instanceUrl) {
  const instance = new URL(instanceUrl);
  if (typeof url === "string" && /^\/(?![\/\\])/.test(url) && !/[\r\n\t]/.test(url)) return url;
  const absolute = typeof url === "string" && URL.canParse(url) ? new URL(url) : undefined;
  if (absolute?.protocol === instance.protocol && absolute.origin === instance.origin &&
      !absolute.username && !absolute.password) return absolute.href;
  throw new UsageError(`rest accepts a path such as /services/data/... or a URL on the org's instance (${instance.origin}).`);
}

/** @type {import("../types.js").BuiltinOp<import("../types.js").RestArgs>} */
export default {
  name: "rest", effects: EFFECTS.rest, project: false, policy: true,
  // Only reads may repeat after a session expiry.
  retry: ({ method, body }) => restEffects({ method, body })[0] === "read" ? "safe" : "never",
  run: ({ conn }, { method, url, body, headers }) => conn.request({
    method, url: orgUrl(url, conn.instanceUrl), body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers }
  }, { followRedirect: false })
};

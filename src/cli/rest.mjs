import { SF_FLAG } from "./sf-rewrite.mjs";
import { readBody } from "./util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "rest",
  op: "rest",
  sf: { command: "api request rest", flags: [SF_FLAG.org, ["X method", "-X", true], ["b body", "--body", true]], positional: true },
  options: {
    method: { type: "string", short: "X" },
    body: { type: "string" }
  },
  args: "<path>",
  summary: "Call a REST path or a URL on the org's instance. -X <method>, --body <json|@file>",
  agentTip: "<path>: REST; -X <method>, --body <json|@file>",
  confirm: true,
  request({ values, rest, org }) {
    const url = rest[0];
    if (!url) throw new UsageError("rest needs a path, e.g. /services/data/v67.0/limits.");
    return { org: org(), method: (values.method ?? (values.body ? "POST" : "GET")).toUpperCase(), url, body: readBody(values.body) };
  },
  // An empty REST body is null in JSON output and has no text output.
  normalize: result => result === undefined || result === "" ? null : result,
  shouldPrint: output => output !== null
};

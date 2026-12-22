import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { formatApex } from "../format.mjs";
import { readInputFile, readStdin } from "./util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "apex",
  op: "apex",
  sf: { command: "apex run", flags: [SF_FLAG.org, SF_FLAG.json, ["f file", "-f", true]] },
  options: {
    file: { type: "string", short: "f" },
    "sf-json": sharedOptions["sf-json"],
    log: { type: "boolean" }
  },
  args: "[file]",
  summary: "Run anonymous Apex from a file, -f <file>, or stdin. --log for the full debug log. --sf-json for sf-compatible JSON",
  agentTip: "-f <file> (or stdin): anonymous Apex; debug and fatal lines",
  confirm: true,
  request({ values, rest, org }) {
    const file = values.file ?? rest[0];
    const body = file ? readInputFile(file) : readStdin();
    if (!body.trim()) throw new UsageError("apex needs code from a file, -f <file>, or stdin.");
    return { org: org(), body, raw: values["sf-json"] };
  },
  render: (result, { values }) => formatApex(result, { fullLog: values.log }),
  okStatus: result => result.compiled && result.success ? 0 : 1
};

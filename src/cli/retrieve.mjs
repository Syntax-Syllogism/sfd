import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { formatRetrieve } from "../format.mjs";
import { split, wait } from "./util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "retrieve",
  op: "retrieve",
  sf: { command: "project retrieve start", flags: [SF_FLAG.org, SF_FLAG.json, SF_FLAG.wait, ["d source-dir", "-d", true, true], ["m metadata", "-m", true, true], ["x manifest", "-x", true], ["c ignore-conflicts", "--ignore-conflicts", false]] },
  options: {
    "source-dir": sharedOptions["source-dir"],
    metadata: sharedOptions.metadata,
    manifest: { type: "string", short: "x" },
    "ignore-conflicts": { type: "boolean" },
    wait: sharedOptions.wait
  },
  args: "",
  summary: "Retrieve source. -d <path>, -m <Type[:Name]> or -x <package.xml>,\n-w <minutes>, --ignore-conflicts. No selector pulls tracked remote changes",
  agentTip: "[-d <path> | -m <Type:Name> | -x <manifest>]: retrieve source",
  docs: [{ file: "source-tracking.md" }],
  agentGroup: "source",
  confirm: true,
  defaultWaitMinutes: 33,
  request({ values, cwd, org, projectDir }) {
    const dir = projectDir();
    const sourcePaths = split(values["source-dir"])?.map(d => resolve(cwd, d));
    const manifest = values.manifest ? resolve(cwd, values.manifest) : undefined;
    for (const p of [...(sourcePaths ?? []), ...(manifest ? [manifest] : [])]) {
      if (!existsSync(p)) throw new UsageError(`No such path: ${p}`);
    }
    const metadata = split(values.metadata);
    if ([Boolean(sourcePaths?.length), Boolean(metadata?.length), Boolean(manifest)].filter(Boolean).length > 1) {
      throw new UsageError("retrieve accepts only one of -d, -m or -x.");
    }
    return { org: org(), projectDir: dir, sourcePaths, metadata, manifest,
      ignoreConflicts: values["ignore-conflicts"], waitMinutes: wait(values) };
  },
  render: (result, _ctx, request) => formatRetrieve(result, request.org),
  okStatus: result => result.success ? 0 : 1
};

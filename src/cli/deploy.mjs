import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { formatDeploy } from "../format.mjs";
import { split, wait } from "./util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "deploy",
  op: "deploy",
  sf: { command: "project deploy start", flags: [SF_FLAG.org, SF_FLAG.json, SF_FLAG.wait, SF_FLAG.level, SF_FLAG.tests, ["d source-dir", "-d", true, true], ["m metadata", "-m", true, true], ["dry-run", "--check-only", false]] },
  options: {
    "source-dir": sharedOptions["source-dir"],
    metadata: sharedOptions.metadata,
    "check-only": { type: "boolean" },
    "test-level": sharedOptions["test-level"],
    tests: sharedOptions.tests,
    wait: sharedOptions.wait,
    async: { type: "boolean" }
  },
  args: "",
  summary: "Deploy source. -d <path> (repeatable), -m <Type[:Name]> (repeatable),\n--check-only, -l <test level>, -t <test> (repeatable), -w <minutes>, --async",
  agentTip: "-d <path> | -m <Type:Name>: deploy source",
  docs: [{ file: "source-tracking.md" }],
  agentGroup: "source",
  confirm: true,
  defaultWaitMinutes: 33,
  request({ values, cwd, org, projectDir }) {
    const dir = projectDir();
    const sourcePaths = split(values["source-dir"])?.map(d => resolve(cwd, d));
    for (const p of sourcePaths ?? []) if (!existsSync(p)) throw new UsageError(`No such path: ${p}`);
    const metadata = split(values.metadata);
    if (!sourcePaths?.length && !metadata?.length) throw new UsageError("deploy needs -d <path> or -m <Type[:Name]>.");
    return {
      org: org(), projectDir: dir, sourcePaths, metadata, checkOnly: values["check-only"],
      testLevel: values["test-level"], tests: split(values.tests), waitMinutes: wait(values),
      ...(values.async ? { async: true } : {})
    };
  },
  render: (result, _ctx, request) => result.jobId ? `started job ${result.jobId}` : formatDeploy(result, request.org),
  okStatus: result => result.jobId || result.success ? 0 : 1
};

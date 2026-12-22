import { sharedOptions } from "./shared-options.mjs";
import { SF_FLAG } from "./sf-rewrite.mjs";
import { formatTests } from "../format.mjs";
import { synchronousTestError } from "../test-options.mjs";
import { split, wait } from "./util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "test",
  op: "test",
  sf: { command: "apex run test", flags: [SF_FLAG.org, SF_FLAG.json, SF_FLAG.wait, SF_FLAG.level, SF_FLAG.tests, SF_FLAG.format, ["n class-names", "-n", true, true], ["s suite-names", "-s", true, true], ["c code-coverage", "-c", false], ["y synchronous", "--synchronous", false]] },
  options: {
    "class-names": { type: "string", short: "n", multiple: true },
    tests: sharedOptions.tests,
    "suite-names": { type: "string", short: "s", multiple: true },
    "test-level": sharedOptions["test-level"],
    synchronous: { type: "boolean", short: "y" },
    logs: { type: "boolean" },
    "no-trace": sharedOptions["no-trace"],
    "code-coverage": { type: "boolean", short: "c" },
    wait: sharedOptions.wait,
    async: { type: "boolean" }
  },
  args: "",
  summary: "Run Apex tests. -n <class> (repeatable), -t <Class.method> (repeatable),\n-s <suite> (repeatable), -l <test level>, -c (coverage), -w <minutes>, --logs, --no-trace, --async,\n-y/--synchronous (one class; no suites; RunSpecifiedTests only; -w affects socket timeout only)",
  agentTip: "-n <class> [-y] | -t <Class.method>: Apex tests; --logs, -c",
  defaultWaitMinutes: 60,
  request({ values, org }) {
    const selectors = {
      classNames: split(values["class-names"]), tests: split(values.tests),
      suiteNames: split(values["suite-names"]), testLevel: values["test-level"]
    };
    if (values.synchronous) {
      const error = synchronousTestError(selectors);
      if (error) throw new UsageError(error);
    }
    return {
      org: org(), ...selectors, synchronous: values.synchronous,
      logs: values.logs, noTrace: values["no-trace"], codeCoverage: values["code-coverage"], waitMinutes: wait(values),
      ...(values.async ? { async: true } : {})
    };
  },
  render: (result, _ctx, request) => result.jobId ? `started job ${result.jobId}` : formatTests(result, request.org),
  okStatus: result => result.jobId || (result.failing === 0 && !result.setupFailures?.length) ? 0 : 1
};

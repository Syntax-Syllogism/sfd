import { sharedOptions } from "./shared-options.mjs";
import { formatTests } from "../format.mjs";
import { synchronousTestError } from "../test-options.mjs";
import { split, wait } from "./util.mjs";
import { UsageError } from "../usage-error.mjs";

/** @type {import("../types.js").CliCommand} */
export default {
  name: "test",
  op: "test",
  options: {
    "class-names": { type: "string", short: "n", multiple: true },
    tests: sharedOptions.tests,
    "suite-names": { type: "string", short: "s", multiple: true },
    "test-level": sharedOptions["test-level"],
    synchronous: { type: "boolean", short: "y" },
    logs: { type: "boolean" },
    "no-trace": sharedOptions["no-trace"],
    "code-coverage": { type: "boolean", short: "c" },
    wait: sharedOptions.wait
  },
  args: "",
  summary: "Run Apex tests. -n <class> (repeatable), -t <Class.method> (repeatable),\n-s <suite> (repeatable), -l <test level>, -c (coverage), -w <minutes>, --logs, --no-trace,\n-y/--synchronous (one class; no suites; RunSpecifiedTests only; -w affects socket timeout only)",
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
      logs: values.logs, noTrace: values["no-trace"], codeCoverage: values["code-coverage"], waitMinutes: wait(values)
    };
  },
  render: (result, _ctx, request) => formatTests(result, request.org),
  okStatus: result => result.failing === 0 && !result.setupFailures?.length ? 0 : 1
};

// The job cache `sf agent test run` and `resume` share (~/.sf/agent-test-cache.json).
// plugin-agent does not export its class, so this declares the same store.

/** @param {import("../types.js").OpContext} ctx */
export async function testCache({ core, Duration }) {
  class AgentTestCache extends core.TTLConfig {
    static getFileName() { return "agent-test-cache.json"; }
    static getDefaultOptions() {
      return { isGlobal: true, isState: true, filename: "agent-test-cache.json", stateFolder: core.Global.SF_STATE_FOLDER, ttl: Duration.days(7) };
    }
  }
  return /** @type {any} */ (await /** @type {any} */ (AgentTestCache).create());
}

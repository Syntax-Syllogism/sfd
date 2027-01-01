import test from "node:test";
import assert from "node:assert/strict";
import { findSfRoot, sfInfo, sfRequire } from "../src/sf-root.mjs";

const contracts = {
  "@salesforce/core": {
    Org: ["create", "prototype.getUsername", "prototype.getOrgId", "prototype.getConnection",
      "prototype.refreshAuth", "prototype.tracksSource"],
    AuthInfo: ["create", "listAllAuthorizations", "prototype.getFields"],
    StateAggregator: ["getInstance", "clearInstanceAsync"],
    ConfigAggregator: ["create", "prototype.reload", "prototype.getPropertyValue"],
    SfProject: ["resolve", "clearInstances", "prototype.getDefaultPackage", "prototype.getUniquePackageDirectories",
      "prototype.getSfProjectJson"],
    Connection: ["create", "prototype.getApiVersion", "prototype.setApiVersion", "prototype.query",
      "prototype.queryMore", "prototype.request", "prototype.describe", "prototype.describeGlobal",
      "prototype.identity", "prototype.sobject", "prototype.singleRecordQuery"],
    User: ["create", "prototype.assignPermissionSets"],
    Lifecycle: ["getInstance", "prototype.on", "prototype.removeAllListeners"],
    TTLConfig: ["create", "prototype.set", "prototype.unset", "prototype.has", "prototype.get",
      "prototype.getLatestKey", "prototype.write"]
  },
  "@salesforce/kit": { Duration: ["seconds", "minutes", "days"] },
  "@salesforce/agents": {
    Agent: ["init", "create", "listRemote"],
    AgentTest: ["list", "create"],
    ScriptAgent: ["prototype.compile", "prototype.publish", "prototype.getHistoryDir", "prototype.setSessionId"],
    ProductionAgent: ["prototype.activate", "prototype.deactivate", "prototype.getBotMetadata"]
  },
  "@salesforce/source-deploy-retrieve": {
    ComponentSetBuilder: ["build"],
    ComponentSet: ["fromSource", "fromManifest", "prototype.has", "prototype.deploy", "prototype.retrieve"],
    MetadataApiDeploy: ["prototype.pollStatus"],
    MetadataApiRetrieve: ["prototype.pollStatus"]
  },
  "@salesforce/apex-node": {
    ExecuteService: ["prototype.executeAnonymous"],
    TestService: ["prototype.buildSyncPayload", "prototype.buildAsyncPayload",
      "prototype.runTestSynchronous", "prototype.runTestAsynchronous"],
    LogService: []
  },
  "@salesforce/source-tracking": {
    SourceTracking: ["create", "prototype.getStatus", "prototype.getConflicts",
      "prototype.maybeApplyRemoteDeletesToLocal", "prototype.updateTrackingFromDeploy",
      "prototype.updateTrackingFromRetrieve"]
  }
};

const functions = {
  "@salesforce/core": ["generateApiName"],
  "@salesforce/agents": ["createAgentTester", "convertTestResultsToFormat", "createPreviewSessionCache",
    "getCachedPreviewSessionIds", "validatePreviewSession", "removePreviewSessionCache", "listCachedPreviewSessions"],
  yaml: ["parse"]
};

test("installed Salesforce CLI exposes the daemon's library contract", { skip: process.env.SFD_SF_CONTRACT !== "1" }, t => {
  const root = findSfRoot();
  t.diagnostic(`@salesforce/cli ${sfInfo(root).version}`);
  const load = sfRequire(root);
  for (const [module, classes] of Object.entries(contracts)) {
    const exports = load(module);
    for (const [name, methods] of Object.entries(classes)) {
      assert.equal(typeof exports[name], "function", `${module} ${name}`);
      for (const method of methods) {
        const member = method.split(".").reduce((value, part) => value?.[part], exports[name]);
        assert.equal(typeof member, "function", `${module} ${name}.${method}`);
      }
    }
  }
  for (const [module, names] of Object.entries(functions)) {
    for (const name of names) assert.equal(typeof load(module)[name], "function", `${module} ${name}`);
  }
});

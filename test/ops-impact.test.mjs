import test from "node:test";
import assert from "node:assert/strict";
import { formatImpact } from "../src/format.mjs";
import { createImpactCache, IMPACT_TTL } from "../src/impact/cache.mjs";
import { renderImpactGraph } from "../src/impact/graph-render.mjs";
import { to18 } from "../src/impact/target.mjs";
import impact from "../src/ops/impact.mjs";
import { impactFixture } from "./fixtures/sf-modules.mjs";

const items = (result, phase, group = "save") => result.phases.find(entry => entry.id === phase && entry.group === group)?.items ?? [];
const request = (fixture, target = `${fixture.child}.Status__c`, options = {}) =>
  fixture.handlers.impact({ op: "impact", org: "scratch", target, ...options });
const processLists = fixture => fixture.impact.seen.filter(entry => entry.soql?.includes("ProcessType = 'Workflow'"));
const graphQueries = fixture => fixture.impact.seen.filter(entry => entry.soql?.includes("RefMetadataComponentId IN"));

const component = (type, id, name, namespace = null) => ({
  MetadataComponentType: type, MetadataComponentId: id, MetadataComponentName: name, MetadataComponentNamespace: namespace
});
const reference = (from, to) => ({
  ...from, ...Object.fromEntries(Object.entries(to).map(([key, value]) => [`Ref${key}`, value]))
});

test("impact combines sources, orders items, and shares the target cache across DML filters", async () => {
  const f = impactFixture();
  const result = await request(f, "spike_child__c.status__c");
  assert.deepEqual(result.target, { object: f.child, field: "Status__c", custom: true });
  assert.equal(result.cached, false);
  assert.equal(result.coverage.dependencyApi, "ok");
  const mcd = f.impact.seen.find(entry => entry.type === "MetadataComponentDependency");
  assert.ok(mcd.soql.endsWith(`RefMetadataComponentId = '${to18(f.impact.statusId)}'`));
  assert.equal(items(result, "before-save-flows")[0].access, "write");
  assert.equal(items(result, "before-save-flows")[0].confidence, "confirmed");
  assert.deepEqual(items(result, "before-triggers").map(item => [item.name, item.via]), [
    ["Hidden", ["managed-no-body"]], ["SpikeTrigger", ["dependency-api"]]
  ]);
  assert.equal(items(result, "validation")[0].name, "Reason_Required");
  assert.equal(items(result, "after-save-flows").find(item => item.name === "After").access, "read");
  assert.ok(items(result, "post-commit").some(item => item.name === "After"));
  assert.deepEqual(items(result, "parent-rollups").map(item => item.name), [`${f.parent}.Open_Count__c`]);
  assert.deepEqual(items(result, "on-read").map(item => item.name), ["Is_Open__c"]);
  assert.equal(result.apex[0].confidence, "confirmed");
  assert.deepEqual(result.other.Layout, ["Spike Layout"]);
  assert.ok(result.coverage.flowsListedOnly);
  assert.ok(result.coverage.notes.some(note => note.includes("body hidden")));
  assert.equal(f.impact.seen.some(entry => entry.soql?.includes("fsc_Flow-1")), false);
  assert.equal(f.impact.peak, 4);
  const calls = f.impact.seen.length;
  const insert = await request(f, undefined, { dml: "insert" });
  assert.equal(insert.cached, true);
  assert.deepEqual(items(insert, "after-save-flows"), []);
  assert.deepEqual(items(insert, "after-triggers"), []);
  assert.equal(f.impact.seen.length, calls);
  const deleting = await request(f, undefined, { dml: "delete" });
  assert.equal(deleting.cached, true);
  assert.equal(deleting.phases.some(phase => phase.id === "validation"), false);
  assert.equal(items(deleting, "parent-rollups", "delete").length, 1);
});

test("metadata finds roll-up and cross-object references missed by the Dependency API", async () => {
  const f = impactFixture();
  const sum = await request(f, `${f.child}.Amount__c`);
  assert.deepEqual(items(sum, "parent-rollups").map(item => item.name), [`${f.parent}.Total_Amount__c`]);
  const parent = await request(f, `${f.parent}.Last_Status__c`);
  assert.ok(items(parent, "on-read").some(item => item.name === `${f.child}.Is_Open__c`));
  const childFlow = items(parent, "before-delete-flows", "delete")[0];
  assert.equal(childFlow.name, "Delete_Child");
  assert.match(childFlow.detail, /write \(Spike_Parent__c.Last_Status__c\)/);
  const insert = await request(f, `${f.parent}.Last_Status__c`, { dml: "insert" });
  assert.equal(items(insert, "before-delete-flows", "delete").length, 0);
  assert.equal(processLists(f).length, 1);
});

test("standard fields use object-level Apex references, metadata formulas, and compound fallback", async () => {
  const f = impactFixture();
  f.impact.bareValidation = true;
  const result = await request(f, "account.industry");
  assert.equal(result.target.custom, false);
  assert.equal(result.coverage.dependencyApi, "object-level (standard field)");
  assert.equal(result.apex[0].confidence, "possible");
  assert.equal(items(result, "validation")[0].access, "read");
  assert.ok(f.impact.seen.some(entry => entry.soql?.endsWith("RefMetadataComponentId = 'Account'")));
  const compound = await request(f, "account.billingcity");
  assert.equal(compound.target.field, "BillingCity");
  await assert.rejects(request(f, "Account.Industy"), /Did you mean Account.Industry/);
  await assert.rejects(request(f, "Accoun"), /Did you mean Account/);
  f.impact.failed.add("FieldDefinition");
  await assert.rejects(request(f, "Account.Industry", { fresh: true }), /fixture denied FieldDefinition/);
});

test("Dependency API truncation signals are all reported without requesting another page", async () => {
  const f = impactFixture();
  const truncatedPages = [
    { records: Array(2000).fill(f.impact.dependencyRows[0]), done: true },
    { records: [], done: false },
    { records: [], done: true, nextRecordsUrl: "/next" }
  ];
  for (const page of ["dependencyPage", "bundlePage"]) {
    for (const data of truncatedPages) {
      f.impact[page] = data;
      const result = await request(f, undefined, { fresh: true });
      assert.equal(result.coverage.truncated, true);
      assert.equal(result.coverage.dependencyApi, "truncated");
      assert.match(formatImpact(result), /Dependency API: truncated/);
      assert.equal(f.impact.dependencyMore, 0);
    }
    f.impact[page] = undefined;
  }
});

test("impact recovers LWC references from a bundle-filtered first hop", async () => {
  const f = impactFixture();
  const lwc = component("LightningComponentBundle", "0Rb000000000001", "spikeStatus");
  const aura = component("AuraDefinitionBundle", "0Ab000000000001", "SpikeStatusAura.2");
  const lwcId = to18(lwc.MetadataComponentId);
  const auraId = to18(aura.MetadataComponentId);
  f.impact.dependencyRows.push(lwc, aura);
  f.impact.graphRows.push(reference(aura, { ...lwc, MetadataComponentId: lwcId }));

  const normal = await request(f);
  const bundleReads = f.impact.seen.filter(entry => entry.soql?.includes("AND MetadataComponentType IN"));
  assert.equal(bundleReads.length, 1);
  assert.ok(bundleReads[0].soql.endsWith(
    `RefMetadataComponentId = '${to18(f.impact.statusId)}' AND MetadataComponentType IN ('LightningComponentBundle', 'AuraDefinitionBundle')`));
  assert.deepEqual(normal.other.LightningComponentBundle, ["spikeStatus"]);
  assert.deepEqual(normal.other.AuraDefinitionBundle, ["SpikeStatusAura.2"]);
  assert.match(formatImpact(normal), /1 LWC bundle/);

  const { graph } = await request(f, undefined, { graph: "dot" });
  assert.ok(graphQueries(f)[0].soql.includes(`'${lwcId}'`));
  assert.ok(graph.nodes.some(node => node.id === `n_${auraId}` && node.label === "AuraDefinitionBundle: SpikeStatusAura.2"));
  assert.ok(graph.edges.some(edge => edge.from === `n_${lwcId}` && edge.to === "target"));
  assert.ok(graph.edges.some(edge => edge.from === `n_${auraId}` && edge.to === `n_${lwcId}`));

  f.impact.failed.add("bundles");
  const partial = await request(f, undefined, { fresh: true });
  assert.deepEqual(partial.other.Layout, ["Spike Layout"]);
  assert.equal(partial.coverage.dependencyApi, "partial (one query unavailable)");
  assert.ok(partial.warnings.some(warning => warning.includes("fixture denied bundle dependencies")));
});

test("optional failures retain listed items, match metadata by name and batch at ten", async () => {
  const f = impactFixture();
  f.impact.failed.add(f.ids.after);
  f.impact.failed.add(`${f.parent}.Total_Amount__c`);
  for (let i = 0; i < 20; i++) f.impact.validation.push({ ValidationName: `Missing_${i}`, Active: true });
  const result = await request(f);
  assert.ok(result.warnings.some(warning => warning.includes("Flow After: fixture denied Flow")));
  assert.ok(result.warnings.some(warning => warning.includes("fixture denied metadata")));
  assert.deepEqual(items(result, "after-save-flows").find(item => item.name === "After").via, ["listed-only"]);
  assert.deepEqual(items(result, "validation").find(item => item.name === "Missing_0").via, ["listed-only"]);
  assert.deepEqual(items(result, "validation").find(item => item.name === "Reason_Required").via, ["vr-formula"]);
  assert.deepEqual(f.impact.seen.filter(entry => entry.metadataType === "ValidationRule").map(entry => entry.names.length), [10, 10, 1]);
  assert.equal(f.impact.peak, 4);
});

test("exposes inactive versions and processes only for the right operation", async () => {
  const f = impactFixture();
  const active = await request(f);
  assert.equal(items(active, "before-save-flows").some(item => item.name === "Draft"), false);
  const all = await request(f, undefined, { inactive: true });
  assert.equal(items(all, "before-save-flows").find(item => item.name === "Draft").active, false);
  assert.equal(items(all, "before-triggers").find(item => item.name === "Disabled").active, false);
  assert.equal(items(all, "validation").find(item => item.name === "Inactive_Rule").active, false);
  assert.equal(items(await request(f, "Case.Status", { dml: "update" }), "processes").length, 0);
  assert.equal(items(await request(f, "Case.Status", { dml: "insert" }), "processes").length, 2);
});

function agentforceFixture() {
  const f = impactFixture();
  const agentforce = f.impact.agentforce;
  const apexId = "01p000000000002";
  const flowId = "300000000000001";
  const flowVersion = "301000000000007";
  const wrongNamespace = "01p000000000003";
  const apexAction = "1AF000000000001";
  const flowAction = "1AF000000000002";
  const topicId = "1AP000000000001";
  f.impact.dependencyRows.push(component("ApexClass", apexId, "SpikeAgentAction", "Pkg"),
    component("Flow", flowVersion, "Friendly Flow Label", "Pkg"));
  f.impact.views.push({ ApiName: "Pkg__Spike_Agent_Flow", NamespacePrefix: "Pkg", DurableId: flowId,
    ActiveVersionId: flowVersion, LatestVersionId: flowVersion, IsActive: true, ProcessType: "AutoLaunchedFlow" });
  agentforce.apex.push({ Id: apexId, Name: "spikeagentaction", NamespacePrefix: "pkg" },
    { Id: wrongNamespace, Name: "SpikeAgentAction", NamespacePrefix: "other" });
  agentforce.flows.push({ Id: flowId, DeveloperName: "Spike_Agent_Flow", NamespacePrefix: "pkg" });
  agentforce.actions.push(
    { Id: apexAction, DeveloperName: "Spike_Apex_Action", MasterLabel: "Apex action", NamespacePrefix: "pkg",
      InvocationTargetType: "apex", InvocationTarget: to18(apexId) },
    { Id: flowAction, DeveloperName: "Spike_Flow_Action", InvocationTargetType: "flow", InvocationTarget: flowId },
    { Id: "1AF000000000003", DeveloperName: "Different_Namespace", InvocationTargetType: "apex", InvocationTarget: wrongNamespace },
    { Id: "1AF000000000004", DeveloperName: "Standalone", InvocationTargetType: "flow", InvocationTarget: flowId }
  );
  agentforce.links.push({ PluginId: topicId, Function: to18(apexAction) }, { PluginId: topicId, Function: flowAction });
  agentforce.topics.push({ Id: topicId, DeveloperName: "Spike_Topic" });
  agentforce.excluded = 3;
  return f;
}

test("impact matches Agentforce targets and topics outside the save phases and caches their reads", async () => {
  const f = agentforceFixture();
  const result = await request(f);
  assert.equal(result.coverage.agentforce, "ok");
  assert.deepEqual(result.warnings, []);
  assert.equal(result.coverage.notInspected.includes("agentforce"), false);
  assert.ok(result.coverage.notes.includes("Agentforce actions with invocation types outside Apex and Flow: 3"));
  assert.equal(result.phases.some(phase => phase.items.some(item => item.name.includes("Spike_Agent_Flow"))), false);
  const topicEvidence = ["genai-function-definition", "genai-plugin-function-def"];
  assert.deepEqual(JSON.parse(JSON.stringify(result)).agentforce, [
    { action: "Spike_Apex_Action", label: "Apex action", namespace: "pkg", targetType: "apex",
      target: "pkg.spikeagentaction", topics: ["Spike_Topic"], via: topicEvidence },
    { action: "Spike_Flow_Action", label: "Spike_Flow_Action", namespace: null, targetType: "flow",
      target: "pkg.Spike_Agent_Flow", topics: ["Spike_Topic"], via: topicEvidence },
    { action: "Standalone", label: "Standalone", namespace: null, targetType: "flow",
      target: "pkg.Spike_Agent_Flow", topics: [], via: ["genai-function-definition"] }
  ]);
  assert.match(formatImpact(result), /Apex referencing field: [^\n]+\nAgentforce actions: pkg\.Spike_Apex_Action → apex pkg\.spikeagentaction \[Spike_Topic\]; Spike_Flow_Action → flow pkg\.Spike_Agent_Flow \[Spike_Topic\]; Standalone → flow pkg\.Spike_Agent_Flow\n/);
  const queries = f.impact.seen.filter(entry => entry.type === "FlowDefinitionView" && entry.soql.includes("VersionId IN"));
  assert.equal(queries.length, 2);
  assert.ok(queries.some(entry => entry.soql.includes("WHERE ActiveVersionId IN")));
  assert.ok(queries.some(entry => entry.soql.includes("WHERE LatestVersionId IN")));
  const calls = f.impact.seen.length;
  const cached = await request(f, undefined, { dml: "delete" });
  assert.equal(cached.cached, true);
  assert.deepEqual(cached.agentforce, result.agentforce);
  assert.equal(f.impact.seen.length, calls);
});

test("Agentforce warns only for unresolved targets identified by impact", async () => {
  const f = agentforceFixture();
  const { actions, apex, flows } = f.impact.agentforce;
  actions.push(
    { Id: "1AF000000000005", DeveloperName: "Stale_Apex", InvocationTargetType: "apex", InvocationTarget: "01p000000000099" },
    { Id: "1AF000000000006", DeveloperName: "Stale_Flow", InvocationTargetType: "flow", InvocationTarget: "300000000000099" }
  );

  const complete = await request(f);
  assert.equal(complete.coverage.agentforce, "ok");
  assert.deepEqual(complete.warnings, []);
  assert.deepEqual(complete.agentforce.map(action => action.action), ["Spike_Apex_Action", "Spike_Flow_Action", "Standalone"]);

  apex.shift();
  flows.length = 0;
  const partial = await request(f, undefined, { fresh: true });
  assert.equal(partial.coverage.agentforce, "partial");
  assert.deepEqual(partial.warnings, ["Agentforce ApexClass targets unavailable: 1", "Agentforce FlowDefinition targets unavailable: 1"]);
});

test("Agentforce distinguishes unavailable, partial and skipped coverage", async () => {
  const f = agentforceFixture();
  f.impact.agentforce.error = Object.assign(new Error("sObject type is not supported"), { errorCode: "INVALID_TYPE" });
  const unavailable = await request(f);
  assert.equal(unavailable.coverage.agentforce, "unavailable");
  assert.deepEqual(unavailable.agentforce, []);
  assert.deepEqual(unavailable.warnings, []);
  assert.ok(unavailable.apex.length);
  assert.match(formatImpact(unavailable), /Agentforce coverage: unavailable/);

  f.impact.agentforce.error = new Error("Agentforce permission denied");
  const denied = await request(f, undefined, { fresh: true });
  assert.equal(denied.coverage.agentforce, "partial");
  assert.ok(denied.warnings.includes("GenAiFunctionDefinition: Agentforce permission denied"));

  delete f.impact.agentforce.error;
  f.impact.failed.add("GenAiPluginDefinition");
  const partial = await request(f, undefined, { fresh: true });
  assert.equal(partial.coverage.agentforce, "partial");
  assert.equal(partial.agentforce.length, 3);
  assert.deepEqual(partial.agentforce[0].topics, []);
  assert.match(formatImpact(partial), /Agentforce coverage: partial/);

  f.impact.seen.length = 0;
  const skipped = await request(f, "Account");
  assert.equal(skipped.coverage.agentforce, "skipped");
  assert.equal(f.impact.seen.some(entry => entry.type?.startsWith("GenAi")), false);
});

test("Agentforce reports truncation at the action limit or when Salesforce has another page", async () => {
  const f = agentforceFixture();
  const action = f.impact.agentforce.actions.find(row => row.DeveloperName === "Different_Namespace");
  for (const page of [{ records: Array(2000).fill(action), done: true },
    { records: f.impact.agentforce.actions, done: false, nextRecordsUrl: "/next" }]) {
    f.impact.agentforce.page = page;
    const result = await request(f, undefined, { fresh: true });
    assert.equal(result.coverage.agentforce, "truncated");
    assert.equal(f.impact.dependencyMore, 0);
  }
});

test("fresh, reload and successful deploy invalidate the target and process caches", async () => {
  const f = impactFixture();
  await request(f);
  await request(f, "Case");
  assert.equal(processLists(f).length, 1);
  await request(f, "Case", { org: "other" });
  assert.equal(processLists(f).length, 2);
  assert.equal((await request(f, undefined, { fresh: true })).cached, false);
  assert.equal(processLists(f).length, 3);
  await f.handlers.reload({ op: "reload" });
  assert.equal((await request(f)).cached, false);
  assert.equal(processLists(f).length, 4);
  f.state.tracks = false;
  // The fixture resolves both aliases to the same login.
  await request(f, "Case", { org: "other" });
  await f.handlers.deploy({ op: "deploy", org: "other", projectDir: f.home, checkOnly: true, sourcePaths: [f.home] });
  assert.equal((await request(f)).cached, true);
  await f.handlers.deploy({ op: "deploy", org: "other", projectDir: f.home, sourcePaths: [f.home] });
  assert.equal((await request(f)).cached, false);
  assert.equal(processLists(f).length, 6);
});

test("an expired session during an optional read is refreshed before caching", async () => {
  const f = impactFixture();
  f.impact.expireOnce = "ValidationRule";
  const result = await request(f);
  assert.equal(f.calls.orgs, 2);
  assert.deepEqual(result.warnings, []);
  assert.ok(items(result, "validation").some(item => item.name === "Reason_Required"));
  assert.equal((await request(f)).cached, true);
  assert.equal(f.impact.peak, 4);
});

test("impact discards reports with exhausted limit retries and keeps permanent warnings", async t => {
  assert.equal(impact.backoff, false);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Drive the real retry sleeps through the mocked clock instead of waiting on them.
  const settle = async pending => {
    let done = false;
    pending.then(() => { done = true; }, () => { done = true; });
    while (!done) {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(4000);
    }
    return pending;
  };
  for (const errorCode of ["REQUEST_LIMIT_EXCEEDED", "INVALID_TYPE"]) {
    const f = impactFixture();
    const query = f.conn.tooling.query;
    const transient = errorCode === "REQUEST_LIMIT_EXCEEDED";
    let attempts = 0;
    f.conn.tooling.query = async soql => {
      if (soql.includes("FROM ApexTrigger") && ++attempts <= (transient ? 3 : 1)) {
        throw Object.assign(new Error("trigger read failed"), { errorCode });
      }
      return query(soql);
    };
    const first = await settle(request(f));
    assert.ok(first.warnings.some(warning => warning.includes("trigger read failed")));
    assert.equal(first.transient, undefined);
    const second = await settle(request(f));
    assert.equal(second.cached, !transient);
    assert.equal(second.warnings.some(warning => warning.includes("trigger read failed")), !transient);
    assert.equal(attempts, transient ? 4 : 1);
  }
});

test("transient Process Builder and graph reads are retried independently", async () => {
  const f = impactFixture();
  const query = f.conn.query;
  const toolingQuery = f.conn.tooling.query;
  let processReads = 0;
  let graphReads = 0;
  f.conn.query = async soql => {
    if (soql.includes("ProcessType = 'Workflow'") && ++processReads === 1) {
      throw Object.assign(new Error("Process Builder network failure"), { code: "ECONNRESET" });
    }
    return query(soql);
  };
  f.conn.tooling.query = async soql => {
    if (soql.includes("RefMetadataComponentId IN") && ++graphReads <= 2) throw new Error("Request Timeout");
    return toolingQuery(soql);
  };
  const options = { graph: "dot" };
  const partial = await request(f, undefined, options);
  assert.ok(partial.warnings.some(warning => warning.includes("network failure")));
  const graphPartial = await request(f, undefined, options);
  assert.equal(graphPartial.cached, false);
  assert.ok(graphPartial.warnings.some(warning => warning.includes("Request Timeout")));
  const recovered = await request(f, undefined, options);
  assert.equal(recovered.cached, true);
  assert.ok(!recovered.warnings.some(warning => /network failure|Request Timeout/.test(warning)));
  await request(f, undefined, options);
  assert.equal(processReads, 2);
  assert.equal(graphReads, 3);
});

test("cache coalesces in-flight reads, expires with the clock and evicts rejections", async () => {
  let now = 0;
  const cache = createImpactCache(() => now);
  let loads = 0;
  const load = async () => ++loads;
  const [first, second] = await Promise.all([cache.read("alias", "key", load), cache.read("alias", "key", load)]);
  assert.deepEqual([first.cached, second.cached, second.value], [false, true, 1]);
  now = IMPACT_TTL - 1;
  assert.equal((await cache.read("alias", "key", load)).cached, true);
  now++;
  assert.equal((await cache.read("alias", "key", load)).value, 2);
  await assert.rejects(cache.read("alias", "failed", async () => { throw new Error("failed"); }), /failed/);
  assert.equal((await cache.read("alias", "failed", load)).cached, false);
});

test("renders field and object reports with exact phase headings and coverage", async () => {
  const f = impactFixture();
  const field = await request(f, "Account.Industry", { dml: "update" });
  assert.equal(formatImpact(field), [
    "Account.Industry (update)", " 1 Before-save flows   none", " 2 Before triggers   none",
    " 3 Validation", "     R  Industry_Required", " 5 After triggers   none",
    " 8 Processes (Process Builder)   none", " 9 After-save flows   none", "11 Parent roll-ups   none",
    "12 Post-commit   none", "13 Formula fields (on read)   none",
    "Apex referencing field: SpikeService?", "Dependency API: object-level (standard field)",
    "Cross-object coverage: partial (dependency candidates and related child before-delete flows)",
    "Not inspected: duplicate rules, assignment/auto-response/workflow rules, escalation rules, entitlement rules, approvals, reports"
  ].join("\n"));
  const object = await request(f, "Account");
  assert.equal(formatImpact(object), [
    "Account (all)", " 3 Validation", "     ·  Industry_Required",
    "Not inspected: duplicate rules, assignment/auto-response/workflow rules, escalation rules, entitlement rules, approvals, reports, Agentforce actions"
  ].join("\n"));
});

test("impact graph keeps direction, evidence, namespaces and versions with stable output", async () => {
  const f = impactFixture();
  const [apex, , flow] = f.impact.dependencyRows;
  const lwc = component("LightningComponentBundle", "0Rb000000000001", 'record["card"] \\ <&>|#');
  const aura = component("AuraDefinitionBundle", "0Ab000000000001", "Card");
  const otherApex = component("ApexClass", "01p000000000002", apex.MetadataComponentName, "pkg");
  const oldFlow = component("Flow", "301000000000009", "Before");
  const thirdHop = component("ApexClass", "01p000000000003", "BeyondBudget");
  const confirmedFlow = { ...flow, MetadataComponentId: to18(flow.MetadataComponentId) };
  f.impact.dependencyRows.push(otherApex, oldFlow);
  f.impact.graphRows.push(
    reference(lwc, confirmedFlow), reference(aura, { ...apex, MetadataComponentId: to18(apex.MetadataComponentId) }),
    reference(apex, confirmedFlow), reference(flow, { ...apex, MetadataComponentId: to18(apex.MetadataComponentId) }),
    reference(thirdHop, { ...lwc, MetadataComponentId: to18(lwc.MetadataComponentId) })
  );
  const normal = await request(f);
  assert.equal(normal.graph, undefined);
  assert.equal(graphQueries(f).length, 0);
  const { graph } = await request(f, undefined, { graph: "dot" });
  assert.equal(graphQueries(f).length, 1);
  const query = graphQueries(f)[0];
  assert.equal(query.tooling, true);
  assert.match(query.soql, /SELECT MetadataComponentId, MetadataComponentName, MetadataComponentType, MetadataComponentNamespace, RefMetadataComponentId, RefMetadataComponentName, RefMetadataComponentType, RefMetadataComponentNamespace FROM MetadataComponentDependency/);
  assert.match(query.soql, /AND MetadataComponentType IN \('ApexClass', 'ApexTrigger', 'Flow', 'LightningComponentBundle', 'AuraDefinitionBundle'\)$/);
  assert.ok(query.soql.includes(to18(f.ids.after)), "phase-only flow is a second-hop seed");
  assert.ok(query.soql.includes(to18(f.ids.cross)), "formula is a second-hop seed");
  assert.ok(graph.nodes.some(node => node.label === "ApexClass: pkg.SpikeService"));
  assert.ok(graph.nodes.some(node => node.label.startsWith("AuraDefinitionBundle: Card")));
  assert.ok(!graph.nodes.some(node => node.label.includes("BeyondBudget")));
  assert.equal(graph.nodes.filter(node => node.label.startsWith("Flow: Before [")).length, 2);
  assert.equal(graph.nodes.filter(node => node.id === `n_${to18(flow.MetadataComponentId)}`).length, 1);
  const before = `n_${to18(flow.MetadataComponentId)}`;
  const service = `n_${to18(apex.MetadataComponentId)}`;
  assert.ok(graph.edges.some(edge => edge.from === before && edge.to === service));
  assert.ok(graph.edges.some(edge => edge.from === service && edge.to === before));
  assert.ok(graph.edges.some(edge => edge.from === before && edge.to === "target" && edge.label.startsWith("before-save-flows (write, confirmed")));
  assert.ok(graph.edges.some(edge => edge.from === `n_${to18(lwc.MetadataComponentId)}` && edge.to === before));
  const dot = renderImpactGraph(graph, "dot");
  const mermaid = renderImpactGraph(graph, "mermaid");
  assert.ok(dot.startsWith("digraph impact {\n"));
  assert.ok(dot.includes(String.raw`record[\"card\"] \\ <&>|#`));
  assert.ok(dot.includes(`${service} -> ${before} [label="Dependency API"]`));
  assert.ok(mermaid.startsWith("flowchart LR\n"));
  assert.ok(mermaid.includes("record#91;#34;card#34;#93; #92; #60;#38;#62;#124;#35;"));
  assert.ok(mermaid.includes(`${service} -->|"Dependency API"| ${before}`));
  assert.deepEqual((await request(f, undefined, { graph: "mermaid" })).graph, graph);
  const deleted = await request(f, undefined, { graph: "dot", dml: "delete" });
  assert.ok(!deleted.graph.edges.some(edge => edge.label.startsWith("before-save-flows")));
  assert.equal(graphQueries(f).length, 1, "graph format and DML filters share dependency reads");
  f.impact.dependencyRows.reverse();
  f.impact.graphRows.reverse();
  assert.deepEqual((await request(f, undefined, { graph: "dot", fresh: true })).graph, graph);
});

test("impact graph retains second-hop edges to flows filtered out by DML", async () => {
  const f = impactFixture();
  const flow = component("Flow", to18(f.ids.after), "After");
  const apex = component("ApexClass", "01p000000000003", "FlowCaller");
  f.impact.graphRows.push(reference(apex, flow));

  const { graph } = await request(f, undefined, { graph: "dot", dml: "delete" });
  const flowId = `n_${flow.MetadataComponentId}`;
  assert.ok(graph.nodes.some(node => node.id === flowId && node.label === "Flow: After"));
  assert.deepEqual(graph.edges.filter(edge => edge.to === flowId), [
    { from: `n_${to18(apex.MetadataComponentId)}`, to: flowId, label: "Dependency API" }
  ]);
  assert.ok(!graph.edges.some(edge => edge.from === flowId && edge.to === "target"));
});

test("impact graph caps the second hop at five 200-ID queries and marks omissions", async () => {
  const f = impactFixture();
  for (let i = 0; i < 1001; i++) {
    const id = `00h${String(i).padStart(12, "0")}`;
    f.impact.dependencyRows.push(component("Layout", id, "Layout"));
  }
  const result = await request(f, undefined, { graph: "dot" });
  assert.equal(graphQueries(f).length, 5);
  const queried = graphQueries(f).flatMap(({ soql }) => {
    const ids = soql.match(/RefMetadataComponentId IN \(([^)]+)\)/)[1].split(", ");
    assert.equal(ids.length, 200);
    assert.ok(ids.every(id => /^'[0-9A-Za-z]{18}'$/.test(id)));
    return ids;
  });
  assert.equal(new Set(queried).size, 1000);
  assert.deepEqual(queried, [...queried].sort());
  assert.equal(result.coverage.truncated, true);
  assert.ok(result.graph.coverage.some(line => /hop 2: truncated/.test(line)));
  assert.ok(f.impact.peak <= 4);
});

test("impact graph renders standard-field, truncated and unavailable coverage", async () => {
  const f = impactFixture();
  const row = reference(component("AuraDefinitionBundle", "0Ab000000000001", "Card"), {
    ...f.impact.dependencyRows[0], MetadataComponentId: to18(f.impact.dependencyRows[0].MetadataComponentId)
  });
  for (const page of [{ records: [row], done: false }, { records: Array(2000).fill(row), done: true }]) {
    f.impact.graphPage = page;
    const result = await request(f, "Account.Industry", { graph: "mermaid", fresh: true });
    assert.equal(result.coverage.truncated, true);
    assert.deepEqual(result.graph.coverage.slice(0, 2), [
      "Dependency API hop 1: object-level (standard field)",
      "Dependency API hop 2: truncated, some components have no queryable ID"
    ]);
    assert.ok(result.graph.edges.some(edge => edge.label === "Dependency API (possible, object-level)"));
    assert.equal(result.graph.edges.filter(edge => edge.label === "Dependency API").length, 1);
    assert.ok(renderImpactGraph(result.graph, "mermaid").includes("truncated"));
  }
  assert.equal(f.impact.dependencyMore, 0);
  f.impact.failed.add("graph");
  const partial = await request(f, "Account.Industry", { graph: "dot", fresh: true });
  assert.ok(partial.warnings.some(warning => /fixture denied hop 2/.test(warning)));
  assert.ok(renderImpactGraph(partial.graph, "dot").includes("one or more queries unavailable"));
});

test("impact graph retains first-hop truncation independently of the second hop", async () => {
  const f = impactFixture();
  f.impact.dependencyPage = { records: f.impact.dependencyRows, done: false };
  const result = await request(f, undefined, { graph: "dot" });
  assert.equal(result.coverage.truncated, true);
  assert.match(renderImpactGraph(result.graph, "dot"), /Dependency API hop 1: truncated/);
  assert.equal(f.impact.dependencyMore, 0);
});

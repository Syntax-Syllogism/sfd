import assert from "node:assert/strict";
import test from "node:test";
import { rmSync } from "node:fs";
import { formatRecord } from "../src/format.mjs";
import { recordFixture } from "./fixtures/sf-modules.mjs";

function setup(t) {
  const f = recordFixture();
  t.after(() => rmSync(f.home, { recursive: true, force: true }));
  return { ...f, record: opts => f.handlers.record({ id: f.id, ...opts }) };
}

test("record resolves the key prefix, normalizes Ids and combines data in bounded queries", async t => {
  const { record, calls, id } = setup(t);
  const result = await record({ id: id.slice(0, 15) });
  assert.equal(result.sobject, "Account");
  assert.equal(result.id, id);
  assert.equal(result.name, "Acme");
  assert.deepEqual(result.hidden, { null: 1, noAccess: 1 });
  assert.equal(result.fields.find(field => field.name === "Name").value, "Acme");
  assert.equal(result.fields.find(field => field.name === "BillingCity").value, "Boston");
  assert.ok(!result.fields.some(field => ["attributes", "BillingAddress"].includes(field.name)));
  assert.deepEqual(result.fields.filter(field => field.ref && !field.name.endsWith("ById")).map(field => field.ref), [
    { sobject: "User", name: "Jane Doe" }, { sobject: "Account", name: "Parent Account" }, { sobject: "Case", name: "00001234" }
  ]);
  assert.equal(result.modified.by.kind, "person");
  assert.equal(result.history.status, "ok");
  assert.equal(result.history.sameSecondChanges, 2);
  assert.equal(result.history.rows[0].label, "Status");
  assert.equal(result.history.rows[0].by.userType, "Standard");
  assert.equal(result.history.rows[1].label, "Record created");
  assert.match(formatRecord(result), /Run: sfd impact Account/);
  assert.deepEqual(calls.describes, ["Account", "Case"]);
  assert.deepEqual(calls.requests, [`/services/data/v67.0/sobjects/Account/${id.slice(0, 15)}`]);
  assert.equal(calls.tooling.length, 1);
  assert.equal(calls.queries.length, 3);
  assert.match(calls.queries[0], /Owner.Name.*Case__r.CaseNumber.*LastModifiedBy.IsActive/);
  assert.match(calls.queries[1], /FROM AccountHistory WHERE AccountId .* ORDER BY CreatedDate DESC, Id DESC LIMIT 10$/);
  assert.doesNotMatch(calls.queries[1], /CreatedBy.UserType/);
  assert.match(calls.queries[2], /FROM User WHERE Id IN/);
  assert.equal((await record()).id, id);
  assert.equal(calls.global, 1);
  assert.equal(calls.describes.length, 2);
  assert.equal((await record({ fresh: true })).id, id);
  assert.equal(calls.global, 2);
  assert.deepEqual(calls.describes, ["Account", "Case", "Account", "Case"]);
});

test("invalid and unknown Ids fail before record fetch, with Salesforce errors preserved", async t => {
  const { record, calls, state } = setup(t);
  await assert.rejects(record({ id: "abc'def" }), { name: "UsageError" });
  assert.equal(calls.global, 0);
  await assert.rejects(record({ id: "ZZZ000000000001AAA" }), { name: "UsageError", message: /key prefix 'ZZZ'/ });
  assert.equal(calls.requests.length, 0);
  state.request = () => { throw Object.assign(new Error("malformed id"), { errorCode: "MALFORMED_ID" }); };
  await assert.rejects(record(), { name: "UsageError", message: "malformed id" });
  state.request = () => { throw Object.assign(new Error("The requested resource does not exist"), { name: "NOT_FOUND" }); };
  await assert.rejects(record(), { errorCode: "NOT_FOUND", message: /doesn't exist or was deleted.*requested resource/ });
});

test("a shared prefix tries queryable candidates in order and warns about the other types", async t => {
  const { record, calls, state } = setup(t);
  const id = "00a000000000001AAA";
  state.sobjects = ["CaseComment", "IdeaComment", "OtherComment"].map(name => ({ name, label: name, keyPrefix: "00a", queryable: name !== "OtherComment" }));
  state.describes.ideacomment = { fields: [], childRelationships: [] };
  state.request = url => {
    if (url.includes("/CaseComment/")) throw Object.assign(new Error("missing"), { name: "NOT_FOUND" });
    return { Id: id };
  };
  const result = await record({ id });
  assert.equal(result.sobject, "IdeaComment");
  assert.deepEqual(calls.requests.map(url => url.split("/").at(-2)), ["CaseComment", "IdeaComment"]);
  assert.match(result.warnings[0], /CaseComment, OtherComment/);
});

test("lookup and Tooling errors fall back to record values and history relationship", async t => {
  const { record, calls, state } = setup(t);
  state.toolingError = new Error("Tooling denied");
  state.lookupError = new Error("Invalid relationship");
  state.history = [];
  const result = await record();
  assert.equal(result.hidden.noAccess, null);
  assert.equal(result.history.status, "empty");
  assert.equal(result.modified.by.name, "Jane Doe");
  assert.ok(!result.fields.find(field => field.name === "OwnerId").ref);
  assert.match(result.warnings.join("\n"), /Tooling denied.*\n.*Invalid relationship/);
  assert.match(calls.queries[1], /^SELECT Id, LastModifiedById, CreatedById FROM Account/);
});

test("history distinguishes skipped, unavailable, tracking off and no tracked fields", async t => {
  const { record, calls, state } = setup(t);
  assert.equal((await record({ history: 0 })).history.status, "skipped");
  assert.ok(calls.queries.every(query => !query.startsWith("SELECT Field,")));
  state.historyError = new Error("History denied");
  const unavailable = await record();
  assert.equal(unavailable.history.reason, "unavailable");
  assert.match(formatRecord(unavailable), /History: unavailable/);
  calls.queries.length = 0;
  state.definitions = [{ QualifiedApiName: "Name", EntityDefinition: { IsFieldHistoryTracked: true } }];
  const noFields = await record();
  assert.equal(noFields.history.status, "not-tracked");
  assert.match(formatRecord(noFields), /History: not tracked for Account \(no tracked fields\)/);
  state.definitions[0].EntityDefinition.IsFieldHistoryTracked = false;
  const off = await record();
  assert.equal(off.history.status, "not-tracked");
  assert.match(formatRecord(off), /History: not tracked for Account$/);
  state.describes.account.childRelationships = [];
  assert.equal((await record()).history.status, "not-tracked");
  assert.ok(calls.queries.every(query => !query.startsWith("SELECT Field,")));
});

test("Opportunity's field history relationship takes precedence over stage history", async t => {
  const { record, state, calls } = setup(t);
  state.sobjects[0].name = "Opportunity";
  state.describes.opportunity = {
    fields: [], childRelationships: [
      { relationshipName: "OpportunityHistories", childSObject: "OpportunityHistory", field: "OpportunityId" },
      { relationshipName: "Histories", childSObject: "OpportunityFieldHistory", field: "OpportunityId" }
    ]
  };
  const result = await record({ history: 300 });
  assert.equal(result.history.object, "OpportunityFieldHistory");
  assert.match(calls.queries[0], /FROM OpportunityFieldHistory.*LIMIT 200$/);
});

test("modifier classification uses UserType and profile", async t => {
  const { record, state } = setup(t);
  const cases = [
    ["AutomatedProcess", null, "automation"], ["CloudIntegrationUser", null, "automation"],
    ["CsnOnly", null, "unknown"], ["Standard", "Analytics Cloud Integration User", "automation"],
    ["Standard", "System Administrator", "person"]
  ];
  for (const [userType, profile, kind] of cases) {
    Object.assign(state.user, { Name: "Automated Process", UserType: userType, Profile: profile && { Name: profile } });
    const { modified } = await record({ history: 0 });
    assert.deepEqual(modified.by, { id: state.user.Id, name: state.user.Name, userType, profile, kind });
  }
});

test("binary values retain their REST URL and make no content request", async t => {
  const { record, state, calls } = setup(t);
  state.sobjects[0].name = "ContentVersion";
  state.describes.contentversion = {
    fields: [
      { name: "VersionData", label: "Version Data", type: "base64" },
      { name: "ContentSize", label: "Content Size", type: "int" }
    ],
    childRelationships: []
  };
  state.data.VersionData = "/services/data/v67.0/sobjects/ContentVersion/068000000000001AAA/VersionData";
  state.data.ContentSize = 11;
  const result = await record();
  assert.equal(result.fields[0].value, state.data.VersionData);
  assert.ok(formatRecord(result).includes(`<binary, 11 bytes>  ${state.data.VersionData}`));
  assert.equal(calls.requests.length, 1);
});

test("describe caches share pending requests and distinguish org, version and Tooling", async t => {
  const { record, handlers, state, calls } = setup(t);
  await Promise.all([record({ org: "one" }), record({ org: "one" })]);
  assert.equal(calls.global, 1);
  assert.deepEqual(calls.describes, ["Account", "Case"]);
  const described = await handlers.describe({ org: "one", sobject: "account" });
  assert.equal(described.name, "Account");
  assert.equal(described.fields.find(field => field.name === "Name").type, "string");
  assert.equal(calls.describes.length, 2);

  await handlers.describe({ org: "one", sobject: "ACCOUNT", tooling: true, raw: true });
  await record({ org: "two" });
  state.apiVersion = "62.0";
  await record({ org: "one" });
  assert.equal(calls.global, 3);
  assert.deepEqual(calls.describes, ["Account", "Case", "tooling:ACCOUNT", "Account", "Case", "Account", "Case"]);
  await handlers.reload({});
  await record({ org: "one" });
  assert.equal(calls.global, 4);
  assert.equal(calls.describes.length, 9);
});

test("scoped invalidation evicts both describes and leaves unrelated aliases cached", async t => {
  const { record, state, calls } = setup(t);
  await record({ org: "one" });
  await record({ org: "two" });
  const sessionError = Object.assign(new Error("expired"), { name: "INVALID_SESSION_ID" });
  state.request = () => { delete state.request; throw sessionError; };
  await record({ org: "one" });
  await record({ org: "two" });
  assert.equal(calls.global, 3);
  assert.equal(calls.describes.length, 6);
});

test("describe cache evicts rejected requests and successful deploys clear only target describes", async t => {
  const { record, handlers, state, calls, home, conn } = setup(t);
  state.globalError = new Error("global failed");
  await assert.rejects(record({ org: "one" }), /global failed/);
  delete state.globalError;
  state.describeError = new Error("describe failed");
  await assert.rejects(record({ org: "one" }), /describe failed/);
  delete state.describeError;
  state.tracks = false;
  conn.getAuthInfoFields = () => ({ isScratch: true });
  await record({ org: "one" });
  await record({ org: "two" });
  const deploy = { org: "one", projectDir: home, metadata: ["ApexClass:Example"] };
  await handlers.deploy({ ...deploy, checkOnly: true });
  await record({ org: "one" });
  assert.equal(calls.global, 3);
  await handlers.deploy(deploy);
  await record({ org: "one" });
  await record({ org: "two" });
  assert.equal(calls.global, 4);
  assert.equal(calls.describes.length, 7);
});

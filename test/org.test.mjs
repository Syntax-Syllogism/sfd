import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Real-org check: SFD_TEST_ORG=<alias> npm test
const org = process.env.SFD_TEST_ORG;
const bin = fileURLToPath(new URL("../bin/sfd.mjs", import.meta.url));
const sfd = (args, input) => spawnSync(process.execPath, [bin, "-o", org, ...args], { input, encoding: "utf8" });

test("query, apex and describe against a real org", { skip: !org && "set SFD_TEST_ORG to run" }, () => {
  const q = sfd(["query", "SELECT Id FROM User LIMIT 1"]);
  assert.equal(q.status, 0, q.stderr);
  assert.equal(JSON.parse(q.stdout).records.length, 1);

  const apex = sfd(["apex"], "System.debug(40 + 2);");
  assert.equal(apex.status, 0, apex.stderr);
  assert.match(apex.stdout, /\[1\] 42/);

  const d = sfd(["describe", "Account"]);
  assert.equal(d.status, 0, d.stderr);
  assert.ok(JSON.parse(d.stdout).fields.some(f => f.name === "Name"));
});


test("retrieve an existing Apex class into a temporary project", { skip: !org && "set SFD_TEST_ORG to run" }, t => {
  const query = sfd(["query", "SELECT Name FROM ApexClass WHERE NamespacePrefix = null LIMIT 1"]);
  assert.equal(query.status, 0, query.stderr);
  const name = JSON.parse(query.stdout).records[0]?.Name;
  if (!name) { t.skip("org has no unmanaged Apex class to retrieve"); return; }
  const project = mkdtempSync(join(tmpdir(), "sfd-retrieve-org-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, "force-app"));
  writeFileSync(join(project, "sfdx-project.json"), JSON.stringify({ packageDirectories: [{ path: "force-app", default: true }] }));
  const result = spawnSync(process.execPath, [bin, "retrieve", "-o", org, "-m", `ApexClass:${name}`, "--json"], { cwd: project, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).result.success, true);
  assert.ok(existsSync(join(project, "force-app", "main", "default", "classes", `${name}.cls`)));
});


test("enable tracing then fetch latest log after anonymous Apex", { skip: !org && "set SFD_TEST_ORG to run" }, () => {
  const enabled = sfd(["logs"]);
  assert.equal(enabled.status, 0, enabled.stderr);
  const apex = sfd(["apex"], "System.debug('sfd debug log check');");
  assert.equal(apex.status, 0, apex.stderr);
  const latest = sfd(["logs", "get", "latest"]);
  assert.equal(latest.status, 0, latest.stderr);
  assert.match(latest.stdout, /sfd debug log check/);
});

test("metadata listing against a real org", { skip: !org && "set SFD_TEST_ORG to run" }, () => {
  const types = sfd(["list-metadata-types", "--json"]);
  assert.equal(types.status, 0, types.stderr);
  assert.ok(JSON.parse(types.stdout).result.types.some(type => type.name === "ApexClass"));
  const members = sfd(["list-metadata", "-m", "ApexClass", "--json"]);
  assert.equal(members.status, 0, members.stderr);
  assert.ok(JSON.parse(members.stdout).result.groups[0].members.some(member => member.fullName));
});

test("inspect the target org's Organization record", { skip: !org && "set SFD_TEST_ORG to run" }, () => {
  const query = sfd(["query", "SELECT Id FROM Organization LIMIT 1"]);
  assert.equal(query.status, 0, query.stderr);
  const { Id } = JSON.parse(query.stdout).records[0];
  const record = sfd(["record", Id, "--json"]);
  assert.equal(record.status, 0, record.stderr || record.stdout);
  const { result } = JSON.parse(record.stdout);
  assert.equal(result.sobject, "Organization");
  assert.equal(result.id, Id);
  assert.ok(result.fields.some(field => field.name === "Id" && field.value === Id));
});

test("inspect a new Account and its Owner lookup", { skip: !org && "set SFD_TEST_ORG to run" }, t => {
  const seed = sfd(["apex"], `
    Account parent = new Account(Name = 'sfd record Account parent');
    insert parent;
    Account child = new Account(Name = 'sfd record regression', ParentId = parent.Id);
    insert child;
    System.debug('SFD_ACCOUNT_IDS ' + parent.Id + ' ' + child.Id);
  `);
  const ids = seed.stdout?.match(/SFD_ACCOUNT_IDS ([a-zA-Z0-9]{18}) ([a-zA-Z0-9]{18})/);
  if (seed.status === 4 || (seed.status !== 0 && /INSUFFICIENT_ACCESS|INVALID_TYPE|API_DISABLED_FOR_ORG/i.test(seed.stderr + seed.stdout))) {
    t.skip("test org does not permit anonymous Apex or Account inserts");
    return;
  }
  assert.equal(seed.status, 0, seed.stderr || seed.stdout);
  assert.ok(ids, seed.stdout);
  const [, parentId, id] = ids;
  try {
    const record = sfd(["record", id]);
    assert.equal(record.status, 0, record.stderr);
    assert.match(record.stdout, new RegExp(`^Account ${id} "sfd record regression".*\\[person`));
    assert.match(record.stdout, /OwnerId\):\s+005[a-zA-Z0-9]+ → .+ \(User\)/);
    assert.match(record.stdout, /ParentId\):\s+001[a-zA-Z0-9]+ → sfd record Account parent \(Account\)/);
    assert.match(record.stdout, /(^|\n)History[ (:]/);
  } finally {
    const cleanup = sfd(["apex"], `delete new Account(Id = '${id}'); delete new Account(Id = '${parentId}');`);
    assert.equal(cleanup.status, 0, cleanup.stderr || cleanup.stdout);
  }
});

test("inspect the history of a spike fixture record after a user save", { skip: !org && "set SFD_TEST_ORG to run" }, t => {
  const describe = sfd(["describe", "Spike_Child__c", "--json"]);
  if (describe.status !== 0 && /NOT_FOUND|INVALID_TYPE/i.test(describe.stdout)) {
    t.skip("test org has no readable Spike_Child__c fixture");
    return;
  }
  assert.equal(describe.status, 0, describe.stderr || describe.stdout);
  const seed = sfd(["apex"], `
    Spike_Parent__c p = new Spike_Parent__c(Name = 'sfd record parent');
    insert p;
    Spike_Child__c c = new Spike_Child__c(Parent__c = p.Id, Amount__c = 10, Reason__c = 'initial', Status__c = 'Closed');
    insert c;
    c.Amount__c = 20;
    c.Reason__c = null;
    update c;
    System.debug('SFD_SPIKE_IDS ' + p.Id + ' ' + c.Id);
  `);
  if (seed.status === 4) { t.skip("test org policy requires approval for anonymous Apex"); return; }
  assert.equal(seed.status, 0, seed.stderr || seed.stdout);
  const ids = seed.stdout.match(/SFD_SPIKE_IDS ([a-zA-Z0-9]{18}) ([a-zA-Z0-9]{18})/);
  assert.ok(ids, seed.stdout);
  try {
    const record = sfd(["record", ids[2], "--json"]);
    assert.equal(record.status, 0, record.stderr || record.stdout);
    const { result } = JSON.parse(record.stdout);
    assert.equal(result.modified.by.kind, "person");
    assert.deepEqual(result.fields.find(field => field.name === "Parent__c")?.ref, { sobject: "Spike_Parent__c", name: "sfd record parent" });
    assert.equal(result.history.status, "ok");
    assert.ok(result.history.sameSecondChanges > 1);
    const rendered = sfd(["record", ids[2]]);
    assert.equal(rendered.status, 0, rendered.stderr);
    assert.match(rendered.stdout, /Run: sfd impact Spike_Child__c/);
  } finally {
    const cleanup = sfd(["apex"], `delete new Spike_Child__c(Id = '${ids[2]}'); delete new Spike_Parent__c(Id = '${ids[1]}');`);
    assert.equal(cleanup.status, 0, cleanup.stderr || cleanup.stdout);
  }
});

test("classify automation when a matching record exists in the test org", { skip: !org && "set SFD_TEST_ORG to run" }, t => {
  for (const sobject of ["Account", "Spike_Child__c"]) {
    const query = sfd(["query", `SELECT Id FROM ${sobject} WHERE LastModifiedBy.UserType IN ('AutomatedProcess', 'CloudIntegrationUser') LIMIT 1`]);
    if (sobject === "Spike_Child__c" && query.status !== 0 && /INVALID_TYPE/i.test(query.stderr)) continue;
    assert.equal(query.status, 0, query.stderr);
    const [row] = JSON.parse(query.stdout).records;
    if (!row) continue;
    const record = sfd(["record", row.Id, "--json", "--no-history"]);
    assert.equal(record.status, 0, record.stderr || record.stdout);
    const { by } = JSON.parse(record.stdout).result.modified;
    assert.equal(by.kind, "automation");
    assert.match(by.userType, /^(AutomatedProcess|CloudIntegrationUser)$/);
    return;
  }
  t.skip("no Account or spike fixture record was last modified by an automation user");
});

test("inspect impact on deployed fixture automation", { skip: !org && "set SFD_TEST_ORG to run" }, t => {
  const resolved = sfd(["org", "--json"]);
  assert.equal(resolved.status, 0, resolved.stderr || resolved.stdout);
  if (JSON.parse(resolved.stdout).result.type !== "scratch") {
    t.skip("impact fixture deploy requires a scratch org");
    return;
  }

  const fixture = fileURLToPath(new URL("./fixtures/impact/org/", import.meta.url));
  const project = mkdtempSync(join(tmpdir(), "sfd-impact-org-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  cpSync(fixture, project, { recursive: true });
  const deploy = spawnSync(process.execPath, [bin, "-o", org, "deploy", "-d", "force-app", "--json"], { cwd: project, encoding: "utf8" });
  assert.equal(deploy.status, 0, deploy.stderr || deploy.stdout);
  assert.equal(JSON.parse(deploy.stdout).result.success, true);

  const child = "Spike_Child__c";
  const parent = "Spike_Parent__c";
  const inspect = (target, ...flags) => {
    const command = sfd(["impact", target, ...flags, "--json"]);
    assert.equal(command.status, 0, command.stderr || command.stdout);
    return JSON.parse(command.stdout).result;
  };
  const phase = (result, id) => result.phases.find(entry => entry.id === id)?.items ?? [];
  const elapsed = performance.now();
  const result = inspect(`${child}.Status__c`, "--fresh");
  t.diagnostic(`Cold impact CLI took ${Math.round(performance.now() - elapsed)} ms`);
  const match = (result, id, name, access) => phase(result, id).find(item => item.name.endsWith(name) && (!access || item.access === access));
  assert.equal(match(result, "before-save-flows", "Spike_Child_Before_Save", "write")?.confidence, "confirmed");
  assert.ok(match(result, "before-triggers", "SpikeChildTrigger"));
  assert.ok(match(result, "after-triggers", "SpikeChildTrigger"));
  assert.ok(match(result, "validation", "Reason_Required", "read"));
  assert.ok(match(result, "after-save-flows", "Spike_Child_After_Save", "read"));
  assert.ok(match(result, "post-commit", "Spike_Child_After_Save"));
  assert.ok(match(result, "parent-rollups", "Open_Count__c"));
  assert.ok(match(result, "on-read", "Is_Open__c"));
  assert.equal(match(result, "on-read", "Label_Text__c"), undefined);
  assert.ok(result.apex.some(item => item.name === "SpikeChildService"));
  assert.equal(inspect(`${child}.Status__c`, "--op", "update").cached, true);
  assert.ok(match(inspect(`${child}.Amount__c`), "parent-rollups", "Total_Amount__c"));
  const account = inspect("Account.Industry");
  assert.ok(match(account, "validation", "Spike_Industry_Desc", "read"));
  assert.ok(match(account, "after-save-flows", "Spike_Account_After_Save", "read"));
  assert.match(account.coverage.dependencyApi, /object-level/);
  const remove = inspect(`${parent}.Last_Status__c`, "--op", "delete");
  assert.match(match(remove, "before-delete-flows", "Spike_Child_Before_Delete", "write")?.detail, /write \(Spike_Parent__c.Last_Status__c\)/);
  assert.equal(match(inspect(`${parent}.Last_Status__c`, "--op", "insert"), "before-delete-flows", "Spike_Child_Before_Delete"), undefined);
});

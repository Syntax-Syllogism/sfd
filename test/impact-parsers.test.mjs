import test from "node:test";
import assert from "node:assert/strict";
import { formulaReferences, triggerAccess } from "../src/impact/formula.mjs";
import { flowEvidence, flowOps } from "../src/impact/flow.mjs";
import { processInfo } from "../src/impact/process.mjs";
import { phasesFor } from "../src/impact/phases.mjs";
import { parseTarget, to18 } from "../src/impact/target.mjs";
import { afterSave, beforeSave, caseProcess } from "./fixtures/impact/metadata.mjs";

const child = field => ({ object: "Spike_Child__c", field });
const parent = field => ({ object: "Spike_Parent__c", field });
const accesses = findings => findings.map(({ evidence, post }) => [evidence.access, evidence.confidence, post]);

test("parses valid targets and converts Salesforce IDs", () => {
  assert.deepEqual(parseTarget("spike_child__c.status__c"), { object: "spike_child__c", field: "status__c" });
  for (const target of [null, "", "X.", "A.B.C", "1A", "A;B"]) assert.throws(() => parseTarget(target), { name: "UsageError" });
  for (const [input, output] of [
    ["001h900000CEUB3", "001h900000CEUB3AAP"],
    ["001h900000CEUB3AAP", "001h900000CEUB3AAP"],
    ["abcdefghijklmno", "abcdefghijklmnoAAA"],
    ["ABCDEFGHIJKLMNO", "ABCDEFGHIJKLMNO555"]
  ]) assert.equal(to18(input), output);
});

test("Salesforce formula tokens skip strings, comments and other objects' fields", () => {
  assert.equal(formulaReferences('"Status__c is " & Reason__c /* Status__c */', "Status__c"), false);
  assert.equal(formulaReferences('"Status__c is " & Reason__c /* Status__c */', "reason__c"), true);
  for (const formula of ["ISCHANGED(Status__c)", "PRIORVALUE(status__c)", "ISPICKVAL(STATUS__c, 'Open')"]) {
    assert.equal(formulaReferences(formula, "Status__c"), true);
  }
  assert.equal(formulaReferences("Account__r.Status__c", "Status__c"), false);
  assert.equal(formulaReferences("Account__r . Status__c", "Status__c", ["Account__r"]), true);
  assert.equal(formulaReferences("Status__c_Other", "Status__c"), false);
});

test("trigger body heuristics distinguish assignment from comparison", () => {
  assert.equal(triggerAccess("row.status__c = 'Open';", "Status__c"), "write");
  assert.equal(triggerAccess("row.status__c == 'Open';", "Status__c"), "read");
  assert.equal(triggerAccess("row.last_status__c = 'Open';", "Status__c"), undefined);
});

test("Flow parser distinguishes read, write, destination and async paths", () => {
  assert.deepEqual(accesses(flowEvidence(beforeSave, child("Status__c"), "Spike_Child__c")), [["write", "confirmed", false]]);
  assert.deepEqual(accesses(flowEvidence(beforeSave, child("Reason__c"), "Spike_Child__c")), [["read", "confirmed", false]]);
  assert.deepEqual(accesses(flowEvidence(afterSave, child("Status__c"), "Spike_Child__c")), [["read", "confirmed", false], ["read", "confirmed", true]]);
  const siblings = flowEvidence(afterSave, child("Reason__c"), "Spike_Child__c");
  assert.deepEqual(accesses(siblings), [["write", "confirmed", true]]);
  assert.equal(siblings[0].evidence.detail, "write (other records)");
  const cross = flowEvidence(afterSave, parent("Last_Status__c"), "Spike_Child__c");
  assert.equal(cross[0].evidence.detail, "write (Spike_Parent__c.Last_Status__c)");
  assert.deepEqual(flowOps("Update"), ["update"]);
  assert.deepEqual(flowOps("Delete", "RecordBeforeDelete"), ["delete"]);
  assert.deepEqual(flowOps("CreateAndUpdate"), ["insert", "update"]);
});

test("Flow text matches stay possible and assignment targets stay writes", () => {
  const metadata = {
    assignments: [{ name: "Update", assignmentItems: [{ assignToReference: "$Record.Status__c",
      value: { formulaExpression: "IF({!$Record.Other__c}, 'Open', 'Closed')" } }] }],
    recordLookups: [{ name: "Lookup", filters: [{ value: { stringValue: "{!$Record.Lookup__c}" } }] }]
  };
  assert.deepEqual(accesses(flowEvidence(metadata, child("Status__c"), "Spike_Child__c")), [["write", "confirmed", false]]);
  for (const field of ["Other__c", "Lookup__c"]) {
    assert.deepEqual(accesses(flowEvidence(metadata, child(field), "Spike_Child__c")), [["read", "possible", false]]);
  }
});

test("Process Builder resolves its variable names and ignores action calls", () => {
  const info = processInfo(caseProcess);
  assert.deepEqual(info, { object: "Case", current: "myVariable_current", prior: "myVariable_old", trigger: "onCreateOnly", ops: ["insert"], known: true });
  const evidence = field => flowEvidence(caseProcess, { object: "Case", field }, "Case", { ...info, process: true });
  assert.deepEqual(accesses(evidence("Status")), [["read", "confirmed", false], ["write", "confirmed", false]]);
  assert.equal(evidence("Status")[1].evidence.detail, "write (triggering record)");
  assert.deepEqual(accesses(evidence("Description")), [["read", "confirmed", false]]);
  assert.deepEqual(evidence("Subject"), []);
  const other = flowEvidence(caseProcess, { object: "Account", field: "Description" }, "Case", { ...info, process: true });
  assert.equal(other[0].evidence.detail, "write (Account.Description)");
  for (const trigger of ["onAllChanges", "onCreateOrTriggeringUpdate", "unknown"]) {
    const metadata = { processMetadataValues: { name: "TriggerType", value: { stringValue: trigger } } };
    assert.deepEqual(processInfo(metadata).ops, ["insert", "update"]);
    assert.equal(processInfo(metadata).known, trigger !== "unknown");
  }
});

test("phase templates retain positions and sort flows by order and name", () => {
  const entries = [["Z", 1], ["A", 10], ["B", undefined], ["A", undefined]]
    .map(([name, order]) => ({ phase: "before-save-flows", ops: ["insert"], item: { name, order, type: "Flow" } }));
  const phases = phasesFor(entries, "all");
  assert.deepEqual(phases[0].items.map(({ name, order }) => [name, order]), [["Z", 1], ["A", 10], ["A", undefined], ["B", undefined]]);
  assert.equal(phases.find(phase => phase.id === "duplicate-rules").inspected, false);
  assert.deepEqual(phases.filter(phase => phase.group === "delete").map(phase => phase.id),
    ["before-delete-flows", "before-delete-triggers", "after-delete-triggers", "parent-rollups", "post-commit"]);
  assert.deepEqual(phasesFor(entries, "update")[0].items, []);
});

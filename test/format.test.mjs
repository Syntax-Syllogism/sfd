import { readFileSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import assert from "node:assert/strict";
import {
  formatRecord, formatMetadataTypes, formatMetadataList, flattenRecord, toCsv, filterLog, formatLog, formatLogList, compactDescribe, compactQuery, formatApex, formatDeploy, formatTests, stripAttributes, summarizeDeploy, summarizeTests, summarizeRetrieve, formatRetrieve, formatTracking
} from "../src/format.mjs";

test("compactQuery strips attributes at every depth", () => {
  const result = compactQuery({
    totalSize: 1, done: true,
    records: [{ attributes: { type: "Account" }, Name: "A", Owner: { attributes: { type: "User" }, Name: "U" } }]
  });
  assert.deepEqual(result, { totalSize: 1, done: true, records: [{ Name: "A", Owner: { Name: "U" } }] });
  assert.equal(stripAttributes(null), null);
});

test("compactDescribe keeps the fields an agent needs", () => {
  const d = compactDescribe({
    name: "X__c", label: "X", keyPrefix: "a00", custom: true, createable: true, updateable: true, deletable: true,
    fields: [
      { name: "Id", type: "id", label: "Id", length: 18, nillable: false, createable: false, updateable: false },
      { name: "Kind__c", type: "picklist", label: "Kind", nillable: false, createable: true, updateable: true, defaultedOnCreate: false,
        picklistValues: [{ value: "A", active: true }, { value: "B", active: false }] },
      { name: "Parent__c", type: "reference", label: "Parent", nillable: true, createable: true, updateable: true, referenceTo: ["Account"] },
      { name: "Calc__c", type: "string", label: "Calc", nillable: true, createable: false, updateable: false, calculated: true }
    ],
    childRelationships: [{ relationshipName: "Kids__r", childSObject: "Kid__c", field: "X__c" }, { relationshipName: null }]
  });
  assert.deepEqual(d.fields[1], { name: "Kind__c", type: "picklist", label: "Kind", picklistValues: ["A"], required: true });
  assert.deepEqual(d.fields[2].referenceTo, ["Account"]);
  assert.equal(d.fields[3].formula, true);
  assert.equal(d.fields[3].readOnly, true);
  assert.deepEqual(d.childRelationships, ["Kids__r (Kid__c.X__c)"]);
});

test("formatApex keeps debug and fatal lines, or the full log on request", () => {
  const logs = [
    "12:00:00.1 (1)|EXECUTION_STARTED",
    "12:00:00.1 (2)|USER_DEBUG|[3]|DEBUG|hello",
    "12:00:00.1 (3)|FATAL_ERROR|System.NullPointerException: boom"
  ].join("\n");
  const failed = { compiled: true, success: false, logs, diagnostic: [{ exceptionMessage: "boom", exceptionStackTrace: "AnonymousBlock: line 3" }] };
  assert.equal(formatApex(failed), "EXCEPTION\n  ✖ boom\n    AnonymousBlock: line 3\n[3] hello\nFATAL: System.NullPointerException: boom");
  assert.match(formatApex({ compiled: true, success: true, logs }, { fullLog: true }), /EXECUTION_STARTED/);
  assert.equal(
    formatApex({ compiled: false, success: false, diagnostic: [{ compileProblem: "Unexpected token", lineNumber: 1, columnNumber: 9 }] }),
    "COMPILE ERROR\n  ✖ Unexpected token [1:9]"
  );
});

test("summarizeDeploy and formatDeploy report component, test and coverage failures", () => {
  const summary = summarizeDeploy({
    id: "0Af1", status: "Failed", success: false, checkOnly: true,
    numberComponentsDeployed: 0, numberComponentsTotal: 2, numberTestsCompleted: 1, numberTestsTotal: 2, numberTestErrors: 1,
    details: {
      componentFailures: { componentType: "ApexClass", fullName: "Foo", problem: "Missing ;", lineNumber: 4, columnNumber: 2 },
      runTestResult: {
        failures: [{ name: "FooTest", methodName: "itWorks", message: "Assertion failed" }],
        codeCoverageWarnings: { name: "Foo", message: "Test coverage of selected Apex Class is 0%" }
      }
    }
  });
  assert.equal(formatDeploy(summary, "dev"), [
    "FAILED (Failed) dev (0Af1)",
    "  ✖ ApexClass Foo: Missing ; [4:2]",
    "  ✖ test FooTest.itWorks: Assertion failed",
    "  ✖ coverage Foo: Test coverage of selected Apex Class is 0%"
  ].join("\n"));

  const ok = summarizeDeploy({ id: "0Af2", status: "Succeeded", success: true, checkOnly: false, numberComponentsDeployed: 3, numberComponentsTotal: 3, numberTestsTotal: 0 });
  assert.equal(formatDeploy(ok, "dev"), "Deployed 3/3 components to dev (0Af2)");
});

test("summarizeTests and formatTests list failures and coverage", () => {
  const summary = summarizeTests({
    summary: { outcome: "Failed", testRunId: "707", testsRan: 2, passing: 1, failing: 1, skipped: 0, testExecutionTimeInMs: 50, testRunCoverage: "80%", orgWideCoverage: "70%" },
    tests: [
      { fullName: "FooTest.a", outcome: "Pass" },
      { fullName: "FooTest.b", outcome: "Fail", message: "nope", stackTrace: "Class.FooTest.b: line 9\nline 2" }
    ],
    codecoverage: [{ name: "Foo", percentage: "80%", uncoveredLines: [7, 8] }]
  });
  assert.equal(formatTests(summary, "dev"), [
    "Tests Failed on dev: 2 ran, 1 passed, 1 failed in 50 ms (707)",
    "Coverage: run 80%, org-wide 70%",
    "  ✖ FooTest.b: nope",
    "    Class.FooTest.b: line 9",
    "    line 2",
    "   80% Foo uncovered: 7,8"
  ].join("\n"));
});

test("compact query retains continuation for incomplete results", () => {
  assert.deepEqual(compactQuery({ totalSize: 100001, done: false, records: [], nextRecordsUrl: "/next" }),
    { totalSize: 100001, done: false, records: [], nextRecordsUrl: "/next" });
});


test("retrieve summaries preserve relative files, failures and warnings; rendering collapses companions", () => {
  const summary = summarizeRetrieve({
    response: { success: true, status: "Succeeded", id: "09S", messages: { problem: "warning" } },
    getFileResponses: () => [
      { state: "Created", type: "ApexClass", fullName: "Foo", filePath: "/project/classes/Foo.cls" },
      { state: "Created", type: "ApexClass", fullName: "Foo", filePath: "/project/classes/Foo.cls-meta.xml" }
    ]
  }, "/project");
  assert.equal(summary.files.length, 2);
  // Paths are relative to the project and use the platform's separator.
  const foo = join("classes", "Foo.cls");
  assert.equal(summary.files[0].path, foo);
  assert.equal(formatRetrieve(summary, "dev"), `Retrieved 2 files from dev (09S)\n  + ApexClass Foo ${foo}\n  ! warning`);
  const failed = summarizeRetrieve({ response: { success: false, status: "Failed", errorMessage: "bad retrieve" },
    getFileResponses: () => [{ state: "Failed", type: "ApexClass", fullName: "Bad", problem: "not found" }]
  }, "/project");
  assert.equal(failed.success, false);
  assert.match(formatRetrieve(failed, "dev"), /^FAILED \(Failed\) dev\n  ✖ ApexClass Bad: not found\n  ✖ bad retrieve/);
  const partial = summarizeRetrieve({ response: { success: true }, getFileResponses: () => [{ state: "Failed", problem: "bad" }] }, "/project");
  assert.equal(partial.success, false);
  assert.match(formatRetrieve(partial, "dev"), /^FAILED dev\n/);
  // Server status Succeeded with some component failures: never "FAILED (Succeeded)".
  const mixed = summarizeRetrieve({ response: { success: true, status: "Succeeded", id: "09S" }, getFileResponses: () => [
    { state: "Created", type: "ReportType", fullName: "Rt", filePath: "/project/reportTypes/Rt.reportType-meta.xml" },
    { state: "Failed", type: "DigitalExperienceBundle", fullName: "site/Space", problem: "cannot be found" }
  ] }, "/project");
  assert.equal(mixed.success, false);
  const mixedText = formatRetrieve(mixed, "dev");
  assert.match(mixedText, /^PARTIAL: retrieved 1 files from dev \(09S\); 1 failed\n/);
  assert.doesNotMatch(mixedText, /Succeeded/);
  // A tracked type the Metadata API cannot retrieve (sfd's own DebugLevel) is a warning, as in sf, not a failure.
  const unsupportedProblem = "Entity type 'DebugLevel' is not available in this api version";
  const unsupported = summarizeRetrieve({ response: { success: true, status: "Succeeded", id: "09S",
    messages: [{ fileName: "unpackaged/package.xml", problem: unsupportedProblem }] }, getFileResponses: () => [
    { state: "Failed", type: "", fullName: "", error: unsupportedProblem, problemType: "Error" },
    { state: "Created", type: "ApexClass", fullName: "Foo", filePath: "/project/classes/Foo.cls" }
  ] }, "/project");
  assert.equal(unsupported.success, true);
  assert.deepEqual(unsupported.files.map(f => f.fullName), ["Foo"]);
  assert.equal(formatRetrieve(unsupported, "dev"), `Retrieved 1 files from dev (09S)\n  + ApexClass Foo ${foo}\n  ! ${unsupportedProblem}`);
  // A named component's `error` is still a failure, and its message is shown.
  const namedError = summarizeRetrieve({ response: { success: true, status: "Succeeded" },
    getFileResponses: () => [{ state: "Failed", type: "ApexClass", fullName: "Gone", error: "Entity type 'DebugLevel' is not available in this api version" }] }, "/project");
  assert.equal(namedError.success, false);
  assert.match(formatRetrieve(namedError, "dev"), /✖ ApexClass Gone: Entity type/);
  const allFailedOk = formatRetrieve({ ...failed, status: "Succeeded" }, "dev");
  assert.match(allFailedOk, /^FAILED dev\n/);
});

const missingBundleName = "fragment_space/DefaultWidgetSpace";
const missingBundleProblem = `Entity of type 'DigitalExperienceBundle' named '${missingBundleName}' cannot be found`;
const missingBundle = { state: "Failed", type: "DigitalExperienceBundle", fullName: missingBundleName, error: missingBundleProblem };
const retrievedClass = { state: "Created", type: "ApexClass", fullName: "Foo" };

test("changes-only retrieve adds a warning for a matching missing component", () => {
  const summary = summarizeRetrieve({
    response: { success: true, status: "Succeeded", id: "09S" },
    getFileResponses: () => [missingBundle, retrievedClass]
  }, "/project", { changesOnly: true });

  assert.equal(summary.success, true);
  assert.deepEqual(summary.files.map(f => f.fullName), ["Foo"]);
  assert.deepEqual(summary.warnings, [{ fileName: "", problem: missingBundleProblem }]);
  assert.equal(formatRetrieve(summary, "dev"), `Retrieved 1 files from dev (09S)\n  + ApexClass Foo\n  ! ${missingBundleProblem}`);
});

test("changes-only retrieve reuses the server warning when every component is missing", () => {
  const warning = { fileName: "unpackaged/package.xml", problem: missingBundleProblem };
  const result = {
    response: { success: true, status: "Succeeded", messages: [warning] },
    getFileResponses: () => [missingBundle]
  };
  const summary = summarizeRetrieve(result, "/project", { changesOnly: true });

  assert.equal(summary.success, true);
  assert.deepEqual(summary.files, []);
  assert.deepEqual(summary.warnings, [warning]);
  assert.equal(formatRetrieve(summary, "dev"), `Retrieved 0 files from dev\n  ! ${missingBundleProblem}`);

  result.response.success = false;
  assert.equal(summarizeRetrieve(result, "/project", { changesOnly: true }).success, false);
});

test("changes-only retrieve still fails when a missing component accompanies a real failure", () => {
  const summary = summarizeRetrieve({
    response: { success: true, status: "Succeeded" },
    getFileResponses: () => [
      missingBundle, retrievedClass, { state: "Failed", type: "ApexClass", fullName: "Broken", problem: "Invalid source" }
    ]
  }, "/project", { changesOnly: true });

  assert.equal(summary.success, false);
  assert.equal(formatRetrieve(summary, "dev"), [
    "PARTIAL: retrieved 1 files from dev; 1 failed", "  + ApexClass Foo",
    "  ✖ ApexClass Broken: Invalid source", `  ! ${missingBundleProblem}`
  ].join("\n"));
});

test("retrieve keeps missing components as failures for selectors or mismatched messages", () => {
  for (const [file, changesOnly] of [
    [missingBundle, false],
    [{ ...missingBundle, fullName: "Other" }, true],
    [{ ...missingBundle, type: "Other" }, true]
  ]) {
    const summary = summarizeRetrieve({
      response: { success: true },
      getFileResponses: () => [file]
    }, "/project", { changesOnly });

    assert.equal(summary.success, false);
    assert.deepEqual(summary.warnings, []);
    assert.equal(formatRetrieve(summary, "dev"), `FAILED dev\n  ✖ ${file.type} ${file.fullName}: ${missingBundleProblem}`);
  }
});

test("retrieve conflict refusal and empty results are compact", () => {
  assert.equal(formatRetrieve({ success: true, message: "No remote changes to retrieve.", files: [], conflicts: [], warnings: [] }, "dev"), "No remote changes to retrieve.");
  const result = formatRetrieve({ success: false, files: [], warnings: [], conflicts: [
    { type: "ApexClass", fullName: "Foo", path: "Foo.cls" },
    { type: "ApexClass", fullName: "Foo", path: "Foo.cls-meta.xml" }
  ] }, "dev");
  assert.equal(result, "CONFLICTS: 1 component changed both locally and in dev; rerun with --ignore-conflicts to overwrite\n  ! conflict ApexClass Foo Foo.cls");
});

test("tracking formats empty, changed, deleted and conflicting components", () => {
  assert.equal(formatTracking({ local: [], remote: [], conflicts: [] }), "No changes.");
  assert.equal(formatTracking({
    local: [{ state: "modify", type: "ApexClass", fullName: "Foo", path: "Foo.cls" }],
    remote: [{ state: "delete", type: "ApexClass", fullName: "Old" }],
    conflicts: [{ type: "ApexClass", fullName: "Foo" }]
  }), "local\n  ~ ApexClass Foo Foo.cls\nremote\n  - ApexClass Old\nconflicts\n  ! conflict ApexClass Foo");
});


test("debug log filtering keeps errors and high limits, dedupes, and leaves Apex unchanged", () => {
  const body = readFileSync(new URL("./fixtures/sample-debug-log.txt", import.meta.url), "utf8");
  assert.deepEqual(filterLog(body), ["[3] hello", "EXCEPTION [9] System.NullPointerException: boom ×2",
    "FATAL: System.NullPointerException: boom", "VALIDATION", "VALIDATION Bad value", "FLOW bad flow UpdateRecords",
    "LIMIT SOQL 87/100", "LIMIT CPU time 5000/10000"]);
  assert.equal(formatApex({ compiled: true, success: true, logs: body }), "OK\n[3] hello\nFATAL: System.NullPointerException: boom");
  assert.match(formatLog({ operation: "test", status: "Failed", duration: 30, length: 2048, body }), /^test Failed 30ms 2.0 KB\n/);
  assert.equal(formatLogList([{ Id: "07L", StartTime: "2026-10-22T14:02:11.000Z", Operation: "test", Status: "Success", LogLength: 2048, DurationMilliseconds: 30 }]),
    "07L 2026-10-22 14:02:11 test Success 2.0 KB 30ms");
  assert.equal(formatLogList([]), "No debug logs found.");
  assert.deepEqual(filterLog(""), []);
  const summary = { setupFailures: [], failures: [], logs: [{ id: "07L", body, operation: "test", status: "Failed" }] };
  assert.match(formatTests(summary, "dev"), /Logs:\n  07L\n    test Failed/);
  assert.match(formatTests({ ...summary, logs: [{ id: "07L" }] }, "dev"), /Logs:\n  07L$/);
});

test("Flow limit summaries are omitted rather than presented as Flow errors", () => {
  const body = [
    "x|FLOW_INTERVIEW_FINISHED_LIMIT_USAGE|SOQL queries|1|100",
    "x|FLOW_INTERVIEW_FINISHED_LIMIT_USAGE|SOQL queries|50|100",
    "x|FLOW_INTERVIEW_FINISHED_LIMIT_USAGE|SOQL queries|100|100",
    "x|FLOW_ELEMENT_ERROR|bad flow|UpdateRecords"
  ].join("\n");
  assert.deepEqual(filterLog(body), ["FLOW bad flow UpdateRecords"]);
});


test("CSV flattens relationships, child subqueries and aggregate fields", () => {
  const record = { Owner: { Manager: { Name: "Boss" } }, Parent: null, expr0: 2,
    Contacts: { records: [{ attributes: { type: "Contact" }, Name: "Kid" }] } };
  assert.deepEqual(flattenRecord(record), { "Owner.Manager.Name": "Boss", Parent: null, expr0: 2, Contacts: '[{"Name":"Kid"}]' });
  assert.equal(toCsv([{ Owner: null, c: 2 }, { Owner: { Manager: { Name: "Boss" } }, extra: true }]),
    "c,Owner.Manager.Name,extra\n2,,\n,Boss,true");
  assert.equal(toCsv([{ Contacts: record.Contacts }]), 'Contacts\n"[{""Name"":""Kid""}]"');
  assert.equal(toCsv([{ Owner: null }]), "Owner\n");
  assert.equal(toCsv([]), "");
});

test("CSV quotes headers and cells and keeps first-seen columns and primitive values", () => {
  assert.equal(toCsv([{ 'a,b': 'say "hi"', line: "a\nb", cr: "a\rb", count: 0, flag: false, empty: undefined }, { later: 3 }]),
    '"a,b",line,cr,count,flag,empty,later\n"say ""hi""","a\nb","a\rb",0,false,,\n,,,,,,3');
});

test("org list formats markers, types, expiry, hidden counts and optional status", async () => {
  const { formatOrgList } = await import("../src/format.mjs");
  const rows = [
    { alias: "hub", username: "a", type: "DevHub", isDefault: true, isDefaultDevHub: true, status: "Connected" },
    { alias: null, username: "long-user", type: "Sandbox" },
    { alias: "scratch", username: "b", type: "Scratch", expirationDate: "2099-01-02" },
    { alias: "old", username: "c", type: "Scratch", expired: true },
    { alias: "prod", username: "d", type: "Org" }
  ];
  assert.equal(formatOrgList({ orgs: rows, hiddenExpired: 2 }), [
    "*H hub     a         DevHub Connected",
    "   -       long-user Sandbox",
    "   scratch b         Scratch expires 2099-01-02",
    "   old     c         Scratch EXPIRED",
    "   prod    d         Org",
    "(2 expired scratch org(s) hidden; use --all)"
  ].join("\n"));
  assert.equal(formatOrgList({ orgs: [] }), "No authenticated orgs. Run: sf org login web -a <alias>");
  assert.equal(formatOrgList({ orgs: [], hiddenExpired: 1 }), "(1 expired scratch org(s) hidden; use --all)");
});

test("metadata type formatter caps children and marks folder types", () => {
  assert.equal(formatMetadataTypes({ apiVersion: "67.0", types: [
    { name: "CustomObject", children: ["A", "B", "C", "D", "E", "F", "G", "H"] },
    { name: "Report", inFolder: true, children: [] }
  ] }), "2 metadata types (API v67.0)\nCustomObject [A, B, C, D, E, F, …+2]\nReport (folder)");
});

test("metadata member formatter renders names, groups, folders, empty lists and details", () => {
  const group = { type: "Flow", members: [{ fullName: "A" }, { fullName: "B" }] };
  assert.equal(formatMetadataList({ groups: [group] }), "A\nB");
  assert.equal(formatMetadataList({ groups: [group, { type: "Layout", members: [] }] }), "Flow (2):\n  A\n  B\nLayout (0):\n  (none)");
  assert.equal(formatMetadataList({ groups: [{ type: "Flow", members: [] }] }), "(none)");
  assert.equal(formatMetadataList({ groups: [{ ...group, folders: true, folderType: "ReportFolder" }] }), "ReportFolder (2): use --folder <name> to list members\n  A\n  B");
  assert.equal(formatMetadataList({ groups: [{ ...group, members: [{ fullName: "A", lastModifiedDate: "2026-10-01T12:00:00Z", lastModifiedByName: "J. Smith", namespacePrefix: "abc", manageableState: "unmanaged" }, { fullName: "B" }] }] }, { details: true }), "A  2026-10-01  J. Smith  ns:abc  unmanaged\nB");
});


test("sync summaries omit empty or absent run IDs", () => {
  for (const testRunId of [undefined, ""]) {
    const summary = summarizeTests({
      summary: { outcome: "Passed", testsRan: 1, passing: 1, failing: 0, testExecutionTimeInMs: 12, testRunId },
      tests: []
    });
    assert.equal(formatTests(summary, "dev"), "Tests Passed on dev: 1 ran, 1 passed, 0 failed in 12 ms");
  }
});

test("record text aligns labeled fields, truncates values and explains omissions and history", () => {
  const date = "2026-11-27T14:02:11.000Z";
  const by = { id: "005000000000001AAA", name: "Jane Doe", userType: "Standard", profile: "Admin", kind: "person" };
  const result = {
    sobject: "Account", id: "001000000000001AAA", name: "Acme",
    modified: { date, by },
    fields: [
      { name: "Name", label: "Name", type: "string", value: "Acme" },
      { name: "OwnerId", label: "Owner ID", type: "reference", value: by.id, ref: { sobject: "User", name: by.name } },
      { name: "Notes__c", label: "Notes", type: "textarea", value: "a".repeat(201) },
      { name: "Unset__c", label: "Unset", type: "string", value: null }
    ],
    hidden: { null: 1, noAccess: 2 },
    history: {
      status: "ok", object: "AccountHistory", trackedFields: ["Status__c"], limit: 10, sameSecondChanges: 1,
      rows: [{ field: "Status__c", label: "Status", oldValue: "New", newValue: "Open", date, by }]
    },
    warnings: []
  };
  assert.equal(formatRecord(result), [
    'Account 001000000000001AAA "Acme"   modified 2026-11-27 14:02:11 by Jane Doe [person: Standard, Admin]',
    "  Name (Name):        Acme",
    "  Owner ID (OwnerId): 005000000000001AAA → Jane Doe (User)",
    `  Notes (Notes__c):   ${"a".repeat(200)}…(201 chars)`,
    "  (1 null fields hidden; --all-fields to show. 2 custom fields not visible to you)",
    "History (AccountHistory, tracked: Status__c; 1 of 10):",
    "  2026-11-27 14:02:11  Status (Status__c)  New → Open  by Jane Doe"
  ].join("\n"));
});

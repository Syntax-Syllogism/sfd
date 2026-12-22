// Salesforce library stand-ins for the handler, org-session and ops tests.
import { afterSave, beforeSave, caseProcess } from "./impact/metadata.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandlers } from "../../src/handlers.mjs";

export function fixture({ now } = {}) {
  const home = mkdtempSync(join(tmpdir(), "sfd-handler-"));
  const calls = { orgs: 0, clears: 0, builds: [], deploys: [], tracking: 0, payloads: [], runs: [], syncPayloads: [], syncRuns: [], retrieves: [], polls: [], trackingOptions: [], changes: [], deletes: 0, retrieveTracking: 0 };
  const messages = [];
  const state = { success: true, tracks: true, active: 0, maxActive: 0, size: 1, conflicts: [], rows: [], deletedFiles: [] };
  const conn = { instanceUrl: "https://org.example", getApiVersion: () => "67.0", query: async () => ({ totalSize: 0, done: true, records: [] }) };
  const projectFile = join(home, "sfdx-project.json");
  writeFileSync(projectFile, JSON.stringify({ sourceApiVersion: "66.0", packageDirectories: ["one"] }));
  let cachedProject;
  const modules = {
    "@salesforce/core": {
      Org: { create: async ({ aliasOrUsername }) => {
        calls.orgs++;
        await state.createOrg?.(aliasOrUsername);
        const username = state.username?.(aliasOrUsername) ?? "fixture";
        return {
          getUsername: () => username, getOrgId: () => "org-id", getConnection: () => conn, tracksSource: async () => state.tracks
        };
      } },
      AuthInfo: { create: async () => ({ getFields: () => state.authFields ?? { devHubUsername: "hub" } }) },
      StateAggregator: { clearInstanceAsync: async () => { calls.clears++; } },
      SfProject: {
        clearInstances: () => { cachedProject = undefined; },
        resolve: async () => cachedProject ??= (() => {
          const config = JSON.parse(readFileSync(projectFile, "utf8"));
          return { getDefaultPackage: () => ({ fullPath: join(home, "one") }), getUniquePackageDirectories: () => config.packageDirectories.map(fullPath => ({ fullPath })),
            getSfProjectJson: () => ({ get: key => config[key] }) };
        })()
      }
    },
    "@salesforce/kit": { Duration: { seconds: n => n * 1000, minutes: n => n * 60000 } },
    "@salesforce/source-deploy-retrieve": { ComponentSetBuilder: { build: async options => {
      calls.builds.push(options);
      return { size: state.size, has: c => c.fullName === "Foo", retrieve: async options => {
        calls.retrieves.push(options);
        state.active++;
        state.maxActive = Math.max(state.maxActive, state.active);
        return { id: "retrieve-123", pollStatus: async options => {
          calls.polls.push(options);
          await state.retrievePoll?.();
          await new Promise(resolve => setTimeout(resolve, 5));
          state.active--;
          return {
            response: { success: state.success, status: state.success ? "Succeeded" : "Failed" },
            getFileResponses: () => state.retrieveFiles ?? []
          };
        } };
      }, deploy: async options => {
        calls.deploys.push(options);
        state.active++;
        state.maxActive = Math.max(state.maxActive, state.active);
        return { id: "deploy-123", pollStatus: async () => {
          await state.deployPoll?.();
          await new Promise(resolve => setTimeout(resolve, 5));
          state.active--;
          return { response: { success: state.success } };
        } };
      } };
    } } },
    "@salesforce/source-tracking": { SourceTracking: { create: async options => {
      calls.trackingOptions.push(options);
      return {
        getConflicts: async () => state.conflicts,
        getStatus: async options => { assert.equal(state.active, 0); calls.changes.push(options); return state.rows.filter(r => options[r.origin]); },
        maybeApplyRemoteDeletesToLocal: async responses => {
          assert.equal(responses, true);
          calls.deletes++;
          return { componentSetFromNonDeletes: await modules["@salesforce/source-deploy-retrieve"].ComponentSetBuilder.build({ remote: true }), fileResponsesFromDelete: state.deletedFiles };
        },
        updateTrackingFromRetrieve: async () => { calls.retrieveTracking++; },
        updateTrackingFromDeploy: async () => { calls.tracking++; }
      };
    } } },
    "@salesforce/apex-node": { ExecuteService: class { async executeAnonymous() { return state.execute?.() ?? { success: true }; } }, TestService: class {
      async buildSyncPayload(...args) { calls.syncPayloads.push(args); return { tests: args[1], classNames: args[2] }; }
      async runTestSynchronous(...args) { state.beforeRun?.(); calls.syncRuns.push(args); return state.testResult ?? { summary: {} }; }
      async buildAsyncPayload(...args) { calls.payloads.push(args); return { level: args[0] }; }
      async runTestAsynchronous(...args) { state.beforeRun?.(); calls.runs.push(args); return await state.testRun?.() ?? state.testResult ?? { summary: {} }; }
    } }
  };
  return { handlers: createHandlers(undefined, { home, now, log: message => messages.push(message), env: { SFD_RUNTIME_DIR: join(home, "runtime"), SFD_POLICY: join(home, "policy.json") }, load: name => {
    assert.ok(modules[name], name); return modules[name];
  } }), conn, calls, state, home, projectFile, messages };
}

export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function logFixture() {
  const f = fixture();
  const events = [];
  const state = { flags: [], levels: [], before: [], rows: [], failWrite: false };
  f.conn.getAuthInfoFields = () => ({ userId: "005000000000001", username: "agent@example.com" });
  f.conn.getApiVersion = () => "67.0";
  f.conn.request = async (url, options) => { events.push({ url, options }); return "x|USER_DEBUG|[1]|DEBUG|hello"; };
  f.conn.query = async q => { events.push(q); return { records: q.startsWith("SELECT Id FROM ApexLog") ? state.before : state.rows }; };
  f.conn.tooling = {
    query: async q => { events.push(q); return { records: q.includes("FROM TraceFlag") ? state.flags : state.levels }; },
    sobject: type => Object.fromEntries(["create", "update"].map(method => [method, async values => {
      events.push({ type, method, values });
      return { success: !state.failWrite, id: type === "DebugLevel" ? "7dl" : "7tf", errors: ["denied"] };
    }]))
  };
  return { ...f, logState: state, events };
}

export function orgListFixture(t) {
  const home = mkdtempSync(join(tmpdir(), "sfd-org-list-"));
  mkdirSync(join(home, ".sfdx"));
  const fields = new Map();
  const aliases = new Map();
  const defaults = {};
  const calls = { creates: [], refreshes: [], queries: [], clears: 0 };
  const behavior = new Map();
  let listingError;
  const core = {
    AuthInfo: {
      listAllAuthorizations: async () => {
        if (listingError) throw listingError;
        return [...fields.keys()].map(username => ({ username, accessToken: "list-secret" }));
      },
      create: async ({ username }) => {
        const data = fields.get(username);
        if (data.unreadable) throw new Error("secret auth failure");
        return { getFields: decrypt => {
          if (decrypt && data.decryptFails) throw new Error("cannot decrypt");
          return { username, ...data };
        } };
      }
    },
    ConfigAggregator: { create: async () => ({ reload: async () => {}, getPropertyValue: key => defaults[key] }) },
    StateAggregator: {
      getInstance: async () => ({ aliases: { getAll: username => aliases.get(username) ?? [] } }),
      clearInstanceAsync: async () => { calls.clears++; }
    },
    Org: { create: async ({ aliasOrUsername: username }) => {
      calls.creates.push(username);
      return {
        getOrgId: () => calls.hubId,
        getUsername: () => username,
        refreshAuth: async () => { calls.refreshes.push(username); return behavior.get(username)?.(); },
        getConnection: () => ({ getApiVersion: () => "68.0", query: async query => {
          calls.queries.push({ username, query });
          return behavior.get(username)?.() ?? { records: [] };
        } })
      };
    } }
  };
  const warnings = [];
  const handlers = createHandlers("unused", { home, log: message => warnings.push(message), env: { SFD_RUNTIME_DIR: join(home, "runtime"), SFD_POLICY: join(home, "policy.json") }, load: name => name === "@salesforce/core" ? core : {} });
  t.after(async () => { const { rmSync } = await import("node:fs"); rmSync(home, { recursive: true, force: true }); });
  return { handlers, fields, aliases, defaults, calls, behavior, home, warnings, setListingError: error => { listingError = error; } };
}

export function metadataFixture(options) {
  const fixtureData = fixture(options);
  const { conn, calls } = fixtureData;
  calls.describes = [];
  calls.lists = [];
  conn.getApiVersion = () => "67.0";
  conn.metadata = {
    describe: async version => {
      calls.describes.push(version);
      return { metadataObjects: [
        ...["Flow", "Layout", "ApexClass", "ApexTrigger", "CustomObject", "PermissionSet", "CustomMetadata"].map(xmlName => ({ xmlName })),
        ...["Report", "Dashboard", "Document", "EmailTemplate"].map(xmlName => ({ xmlName, inFolder: true })),
        { xmlName: "Parent", childXmlNames: "Child" }
      ] };
    },
    list: async (queries, version) => {
      calls.lists.push({ queries, version });
      return queries.flatMap(({ type }) => [{ type, fullName: "Z" }, { type, fullName: "A" }]);
    }
  };
  return fixtureData;
}

export const sfCapture = name => JSON.parse(readFileSync(new URL(`./sf-json/${name}.json`, import.meta.url), 'utf8'));

export function recordFixture() {
  const fixtureData = fixture();
  const { conn, calls, state } = fixtureData;
  const id = "001000000000001AAA";
  const userId = "005000000000001AAA";
  const date = "2026-11-27T14:02:11.000Z";
  const field = (name, type = "string", extra = {}) => ({ name, label: name, type, ...extra });
  calls.global = 0;
  calls.describes = [];
  calls.requests = [];
  calls.queries = [];
  calls.tooling = [];
  state.apiVersion = "67.0";
  state.username = alias => alias ?? "fixture";
  state.sobjects = [
    { name: "Account", label: "Account", keyPrefix: "001", queryable: true, extra: true },
    { name: "User", label: "User", keyPrefix: "005", queryable: true },
    { name: "Group", label: "Group", keyPrefix: "00G", queryable: true },
    { name: "Case", label: "Case", keyPrefix: "500", queryable: true }
  ];
  const account = {
    name: "Account",
    fields: [
      field("Name", "string", { nameField: true, compoundFieldName: "Name" }),
      field("BillingAddress", "address"), field("BillingCity"), field("Unset__c"),
      field("OwnerId", "reference", { relationshipName: "Owner", referenceTo: ["Group", "User"], polymorphicForeignKey: true }),
      field("ParentId", "reference", { relationshipName: "Parent", referenceTo: ["Account"] }),
      field("Case__c", "reference", { relationshipName: "Case__r", referenceTo: ["Case"] }),
      field("CreatedById", "reference", { relationshipName: "CreatedBy", referenceTo: ["User"] }),
      field("LastModifiedById", "reference", { relationshipName: "LastModifiedBy", referenceTo: ["User"] }),
      field("Status__c", "picklist", { label: "Status" })
    ],
    childRelationships: [{ relationshipName: "Histories", childSObject: "AccountHistory", field: "AccountId" }]
  };
  state.describes = { account, case: { name: "Case", fields: [field("CaseNumber", "string", { nameField: true })], childRelationships: [] } };
  state.data = {
    attributes: { type: "Account" }, Id: id, Name: "Acme",
    BillingAddress: { city: "Boston" }, BillingCity: "Boston", Unset__c: null,
    OwnerId: userId, ParentId: "001000000000002AAA", Case__c: "500000000000001AAA",
    CreatedById: userId, LastModifiedById: userId, LastModifiedDate: date, Status__c: "Open"
  };
  state.user = { Id: userId, Name: "Jane Doe", UserType: "Standard", Profile: { Name: "Admin" } };
  state.related = {
    Owner: { attributes: { type: "Name" }, Name: "Jane Doe" }, Parent: { Name: "Parent Account" }, Case__r: { CaseNumber: "00001234" },
    CreatedBy: { Name: "Jane Doe" }
  };
  state.definitions = [
    { QualifiedApiName: "Status__c", IsFieldHistoryTracked: true, EntityDefinition: { IsFieldHistoryTracked: true } },
    { QualifiedApiName: "Private__c" }, { QualifiedApiName: "CompareName" }
  ];
  state.history = [
    { Field: "Status__c", OldValue: "New", NewValue: "Open", DataType: "Text", CreatedDate: date, CreatedById: userId, CreatedBy: { Name: "Jane Doe" } },
    { Field: "created", DataType: "Text", CreatedDate: date, CreatedById: userId, CreatedBy: { Name: "Jane Doe" } }
  ];
  conn.getApiVersion = () => state.apiVersion;
  conn.describeGlobal = async () => {
    calls.global++;
    if (state.globalError) throw state.globalError;
    return { sobjects: state.sobjects };
  };
  conn.describe = async name => {
    calls.describes.push(name);
    if (state.describeError) throw state.describeError;
    const describe = state.describes[name.toLowerCase()];
    assert.ok(describe, name);
    return describe;
  };
  conn.request = async url => {
    calls.requests.push(url);
    return state.request ? state.request(url) : state.data;
  };
  conn.tooling = {
    describe: async name => { calls.describes.push(`tooling:${name}`); return state.describes[name.toLowerCase()]; },
    query: async query => {
      calls.tooling.push(query);
      if (state.toolingError) throw state.toolingError;
      return { records: state.definitions };
    }
  };
  conn.query = async query => {
    calls.queries.push(query);
    if (query.startsWith("SELECT Field,")) {
      if (state.historyError) throw state.historyError;
      return { records: state.history };
    }
    if (query.includes("FROM User WHERE Id IN")) return { records: [state.user] };
    if (query.startsWith("SELECT Id,")) return { records: [state.data] };
    if (state.lookupError) throw state.lookupError;
    return { records: [{ ...state.related, LastModifiedBy: state.user }] };
  };
  return { ...fixtureData, id };
}

export function impactFixture() {
  const f = fixture();
  const child = "Spike_Child__c";
  const parent = "Spike_Parent__c";
  const childId = "01Ih9000001OQsC";
  const parentId = "01Ih9000001OQsD";
  const statusId = "00Nh9000009V1k2";
  const ids = { before: "301000000000001", after: "301000000000002", inactive: "301000000000003",
    process: "301000000000004", remove: "301000000000005", trigger: "01q000000000001", cross: "00Nh9000009V1k6" };
  const entities = [{ QualifiedApiName: child, DurableId: childId }, { QualifiedApiName: parent, DurableId: parentId },
    { QualifiedApiName: "Account", DurableId: "Account" }, { QualifiedApiName: "Case", DurableId: "Case" }];
  const field = (name, type, durableId, extra) => ({ QualifiedApiName: name, DurableId: durableId, DataType: type, ...extra });
  const fields = {
    [child]: [
      field("Status__c", "Text", `${childId}.${statusId}`),
      field("Reason__c", "Text", `${childId}.00Nh9000009V1k3`),
      field("Amount__c", "Number", `${childId}.00Nh9000009V1k4`),
      field("Is_Open__c", "Formula (Checkbox)", `${childId}.${ids.cross}`),
      field("Label_Text__c", "Formula (Text)", `${childId}.00Nh9000009V1k5`),
      field("Parent__c", "Master-Detail(Spike Parent)", `${childId}.00Nh9000009V1k7`, {
        ReferenceTo: { referenceTo: [parent] }, RelationshipName: "Parent__r"
      })
    ],
    [parent]: [
      field("Last_Status__c", "Text", `${parentId}.00Nh9000009V1k8`),
      field("Open_Count__c", "Roll-Up Summary (COUNT Spike Child)"),
      field("Total_Amount__c", "Roll-Up Summary (SUM Spike Child)")
    ],
    Account: [field("Industry", "Picklist", "Account.Industry")],
    Case: [field("Status", "Picklist", "Case.Status")]
  };
  const view = (name, id, trigger, op, extra) => ({
    ApiName: name, Label: name, TriggerObjectOrEventId: childId, ActiveVersionId: id,
    LatestVersionId: id, IsActive: true, TriggerType: trigger, RecordTriggerType: op, ...extra
  });
  const views = [
    view("Before", ids.before, "RecordBeforeSave", "CreateAndUpdate", { TriggerOrder: 10 }),
    view("After", ids.after, "RecordAfterSave", "Update", { HasAsyncAfterCommitPath: true }),
    view("Draft", ids.inactive, "RecordBeforeSave", "Create", { IsActive: false, ActiveVersionId: null }),
    view("Managed", "fsc_Flow-1", "RecordAfterSave", "Update", { NamespacePrefix: "fsc" }),
    view("Delete_Child", ids.remove, "RecordBeforeDelete", "Delete")
  ];
  const process = view("Case2", ids.process, null, null, { ProcessType: "Workflow", TriggerObjectOrEventId: null });
  const versions = {
    [ids.before]: beforeSave,
    [ids.after]: afterSave,
    [ids.inactive]: beforeSave,
    [ids.process]: caseProcess,
    [ids.remove]: { start: { object: child }, recordUpdates: [{ name: "Parent_Update", object: parent,
      inputAssignments: [{ field: "Last_Status__c" }] }] }
  };
  const validation = [
    { ValidationName: "Reason_Required", Active: true, ErrorMessage: "Enter a reason" },
    { ValidationName: "Inactive_Rule", Active: false }
  ];
  const summaries = {
    [`${child}.Is_Open__c`]: { formula: 'Status__c = "Open" && NOT(ISBLANK(Parent__r.Last_Status__c))' },
    [`${child}.Label_Text__c`]: { formula: '"Status__c is " & Reason__c /* Status__c */' },
    [`${parent}.Open_Count__c`]: { summaryForeignKey: `${child}.Parent__c`, summaryOperation: "count",
      summaryFilterItems: { field: `${child}.Status__c` } },
    [`${parent}.Total_Amount__c`]: { summaryForeignKey: `${child}.Parent__c`, summaryOperation: "sum", summarizedField: `${child}.Amount__c` }
  };
  const dependency = (type, id, name) => ({ MetadataComponentType: type, MetadataComponentId: id, MetadataComponentName: name });
  const dependencyRows = [
    dependency("ApexClass", "01p000000000001", "SpikeService"),
    dependency("ApexTrigger", ids.trigger, "SpikeTrigger"),
    dependency("Flow", ids.before, "Before label"),
    dependency("Layout", "00h000000000001", "Spike Layout")
  ];
  const seen = [];
  const impact = { active: 0, peak: 0, seen, fields, validation, dependencyRows, views, versions, statusId, failed: new Set(),
    agentforce: { actions: [], apex: [], flows: [], links: [], topics: [], excluded: 0, page: undefined, error: undefined },
    dependencyPage: undefined, bundlePage: undefined, graphRows: [], graphPage: undefined, dependencyMore: 0, bareValidation: false, expireOnce: undefined };
  const result = records => ({ records, totalSize: records.length, done: true });
  async function observe(entry, run) {
    seen.push(entry);
    impact.peak = Math.max(++impact.active, impact.peak);
    try {
      await new Promise(resolve => setImmediate(resolve));
      return run();
    } finally { impact.active--; }
  }
  function query(soql, tooling) {
    const type = soql.match(/ FROM (\w+)/)[1];
    const values = [...soql.matchAll(/'([^']*)'/g)].map(match => match[1]);
    return observe({ type, soql, tooling }, () => {
      if (impact.expireOnce === type) {
        impact.expireOnce = undefined;
        throw Object.assign(new Error("fixture session expired"), { errorCode: "INVALID_SESSION_ID" });
      }
      if (impact.failed.has(type) || impact.failed.has(values[0])) throw new Error(`fixture denied ${type}`);
      switch (type) {
        case "EntityDefinition": return result(entities.filter(row => values.some(value => value.toLowerCase() === row.QualifiedApiName.toLowerCase())));
        case "FieldDefinition": return result(fields[values[0]] ?? []);
        case "MetadataComponentDependency":
          if (soql.includes("RefMetadataComponentId IN")) {
            if (impact.failed.has("graph")) throw new Error("fixture denied hop 2");
            const [refs, types] = soql.match(/ IN \(([^)]+)\) AND MetadataComponentType IN \(([^)]+)\)/).slice(1);
            return impact.graphPage ?? result(impact.graphRows.filter(row =>
              refs.includes(`'${row.RefMetadataComponentId}'`) && types.includes(`'${row.MetadataComponentType}'`)));
          }
          if (soql.includes("AND MetadataComponentType IN")) {
            if (impact.failed.has("bundles")) throw new Error("fixture denied bundle dependencies");
            const types = values.slice(1);
            return impact.bundlePage ?? result(values[0].startsWith(statusId)
              ? dependencyRows.filter(row => types.includes(row.MetadataComponentType)) : []);
          }
          return impact.dependencyPage ??
            result(values[0] === "Account" ? dependencyRows.slice(0, 1) : values[0].startsWith(statusId)
              ? dependencyRows.filter(row => row.MetadataComponentType !== "LightningComponentBundle") :
              values[0].startsWith("00Nh9000009V1k8") ? [dependency("CustomField", ids.cross, "Is_Open")] : []);
        case "CustomField": return result([{ FullName: `${child}.Is_Open__c` }]);
        case "ApexTrigger": return result(values[0] === child ? [
          { Id: ids.trigger, Name: "SpikeTrigger", Status: "Active", UsageBeforeInsert: true, UsageBeforeUpdate: true, UsageAfterUpdate: true,
            Body: "a.Status__c = 'Open';" },
          { Name: "Hidden", Status: "Active", NamespacePrefix: "pkg", Body: "(hidden)", UsageBeforeUpdate: true },
          { Name: "Disabled", Status: "Inactive", Body: "a.Status__c == 'Open';", UsageBeforeUpdate: true }
        ] : []);
        case "FlowDefinitionView":
          assert.equal(tooling, false);
          if (/\bOR\b/i.test(soql)) throw new Error("Disjunctions not supported");
          if (values.includes("Workflow")) return result([process]);
          if (soql.includes("ActiveVersionId IN")) return result(views.filter(row => values.includes(row.ActiveVersionId)));
          if (soql.includes("LatestVersionId IN")) return result(views.filter(row => values.includes(row.LatestVersionId)));
          if (values.includes("RecordBeforeDelete")) return result(views.filter(row =>
            row.TriggerType === "RecordBeforeDelete" && values.includes(row.TriggerObjectOrEventId)));
          return result(views.filter(row => row.TriggerObjectOrEventId === values[0]));
        case "GenAiFunctionDefinition":
          assert.equal(tooling, true);
          if (impact.agentforce.error) throw impact.agentforce.error;
          if (soql.includes("COUNT(Id)")) {
            assert.match(soql, /InvocationTargetType NOT IN \('apex', 'flow'\)$/);
            return result([{ total: impact.agentforce.excluded }]);
          }
          assert.match(soql, /InvocationTargetType IN \('apex', 'flow'\) LIMIT 2000$/);
          return impact.agentforce.page ?? result(impact.agentforce.actions);
        case "ApexClass":
        case "FlowDefinition":
        case "GenAiPluginFunctionDef":
        case "GenAiPluginDefinition": {
          assert.equal(tooling, true);
          assert.ok(values.length <= 200);
          const rows = { ApexClass: impact.agentforce.apex, FlowDefinition: impact.agentforce.flows,
            GenAiPluginFunctionDef: impact.agentforce.links, GenAiPluginDefinition: impact.agentforce.topics }[type];
          const key = type === "GenAiPluginFunctionDef" ? "Function" : "Id";
          return result(rows.filter(row => values.some(value => value.slice(0, 15) === row[key].slice(0, 15))));
        }
        case "Flow":
          assert.equal(tooling, true);
          assert.match(soql, /WHERE Id = '[^']+'$/);
          return result(versions[values[0]] ? [{ Metadata: versions[values[0]] }] : []);
        case "ValidationRule": return result(values[0] === child ? validation : values[0] === "Account" ?
          [{ ValidationName: "Industry_Required", Active: true }] : []);
        default: throw new Error(`Unhandled ${soql}`);
      }
    });
  }
  f.conn.getApiVersion = () => "67.0";
  f.conn.query = soql => query(soql, false);
  f.conn.tooling = { query: soql => query(soql, true), queryMore: () => { impact.dependencyMore++; throw new Error("queryMore called"); } };
  f.conn.describe = name => observe({ type: "describe", name }, () => ({
    fields: name === "Account" ? [{ name: "BillingCity" }] : [],
    childRelationships: name === parent ? [{ cascadeDelete: true, childSObject: child, field: "Parent__c" }] : []
  }));
  f.conn.describeGlobal = async () => ({ sobjects: entities.map(row => ({ name: row.QualifiedApiName })) });
  f.conn.metadata = { read: (type, names) => observe({ type: "metadata", metadataType: type, names }, () => {
    assert.ok(names.length <= 10);
    if (names.some(name => impact.failed.has(name))) throw new Error("fixture denied metadata");
    const results = names.map(fullName => {
      const formula = fullName.endsWith(".Industry_Required") ? "ISPICKVAL(Industry, 'Energy')" :
        fullName.startsWith(child) ? "ISCHANGED(Status__c)" : undefined;
      const metadata = type === "CustomField" ? summaries[fullName] :
        (fullName.endsWith("_Rule") || fullName.endsWith("Required")) ? { errorConditionFormula: formula } : undefined;
      return metadata ? { fullName, ...metadata } : {};
    }).reverse();
    return impact.bareValidation && type === "ValidationRule" && results.length === 1 ? results[0] : results;
  }) };
  return { ...f, impact, ids, child, parent };
}

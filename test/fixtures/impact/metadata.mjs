// Trimmed Tooling Flow metadata shape from the November 2026 Spike_Child flows.
export const beforeSave = {
  start: { object: "Spike_Child__c", triggerType: "RecordBeforeSave", recordTriggerType: "CreateAndUpdate",
    filterFormula: "ISBLANK({!$Record.Reason__c})", connector: { targetReference: "Set_Status" } },
  assignments: [{ name: "Set_Status", assignmentItems: [{ assignToReference: "$Record.Status__c", operator: "Assign" }] }]
};

export const afterSave = {
  start: { object: "Spike_Child__c", triggerType: "RecordAfterSave", recordTriggerType: "Update",
    filters: [{ field: "Status__c", operator: "IsChanged" }],
    connector: { targetReference: "Closed" },
    scheduledPaths: { pathType: "AsyncAfterCommit", name: null, connector: { targetReference: "Update_Siblings" } } },
  decisions: [{ name: "Closed", rules: [{ conditions: [{ leftValueReference: "$Record.Status__c" }],
    connector: { targetReference: "Update_Parent" } }] }],
  formulas: [{ name: "PriorStatus", expression: "{!$Record__Prior.Status__c}" }],
  recordUpdates: [
    { name: "Update_Parent", object: "Spike_Parent__c", inputReference: null,
      filters: [{ field: "Id", operator: "EqualTo", value: { elementReference: "$Record.Parent__c" } }],
      inputAssignments: [{ field: "Last_Status__c", value: { elementReference: "PriorStatus" } }] },
    { name: "Update_Siblings", object: "Spike_Child__c", inputReference: null,
      filters: [{ field: "Parent__c", operator: "EqualTo", value: { elementReference: "$Record.Parent__c" } }],
      inputAssignments: [{ field: "Reason__c", value: { elementReference: "$Record.Status__c" } }] }
  ]
};

// Case2 shape trimmed from the spike probe/pb.json. The decision operands
// and two update actions are added to exercise field reads and writes.
export const caseProcess = {
  start: null,
  startElementReference: "myDecision",
  processMetadataValues: [
    { name: "ObjectType", value: { stringValue: "Case" } },
    { name: "ObjectVariable", value: { elementReference: "myVariable_current" } },
    { name: "OldObjectVariable", value: { elementReference: "myVariable_old" } },
    { name: "TriggerType", value: { stringValue: "onCreateOnly" } }
  ],
  decisions: [{ name: "myDecision", rules: [{ conditions: [{ leftValueReference: "myVariable_old.Status" }] }] }],
  formulas: [{ name: "Prior", expression: "NOT(ISBLANK( {!myVariable_current.Description} ))" }],
  recordUpdates: [
    { name: "updateSelf", object: "Case", inputReference: null,
      filters: [{ field: "Id", operator: "EqualTo", value: { elementReference: "myVariable_current.Id" } }],
      inputAssignments: [{ field: "Status" }] },
    { name: "updateOther", object: "Account", inputReference: null, inputAssignments: [{ field: "Description" }] }
  ],
  actionCalls: [{ name: "chatterPost", inputParameters: [{ value: { elementReference: "myVariable_current.Subject" } }] }]
};

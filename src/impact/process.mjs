import { asArray } from "../format.mjs";

/** @param {Record<string, any>} metadata Raw Salesforce Flow metadata. */
export function processInfo(metadata) {
  const values = new Map(asArray(metadata.processMetadataValues).map(entry => [entry.name, entry.value?.stringValue ?? entry.value?.elementReference]));
  const trigger = values.get("TriggerType");
  return {
    object: values.get("ObjectType"),
    current: values.get("ObjectVariable") ?? "myVariable_current",
    prior: values.get("OldObjectVariable") ?? "myVariable_old",
    trigger,
    ops: /** @type {import("./model.js").Dml[]} */ (trigger === "onCreateOnly" ? ["insert"] : ["insert", "update"]),
    known: ["onCreateOnly", "onAllChanges", "onCreateOrTriggeringUpdate"].includes(trigger)
  };
}

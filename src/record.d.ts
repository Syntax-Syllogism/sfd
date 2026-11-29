export interface RecordAuthor {
  id: string | null;
  name: string | null;
  userType: string | null;
  profile: string | null;
  kind: "automation" | "person" | "unknown";
}
export interface RecordField {
  name: string;
  label: string;
  type: string;
  value: unknown;
  ref?: { sobject: string; name: string };
}
export interface RecordHistory {
  status: "ok" | "empty" | "not-tracked" | "skipped";
  reason?: "no-tracked-fields" | "unavailable";
  limit: number;
  object?: string;
  trackedFields: string[];
  rows: { field: string; label: string; oldValue: unknown; newValue: unknown; dataType: string; date: string; by: RecordAuthor }[];
  sameSecondChanges: number;
}
export interface RecordResult {
  sobject: string;
  id: string;
  name: string | null;
  modified: { date: string | null; by: RecordAuthor };
  created: { date: string | null; by: { id: string | null; name: string | null } };
  fields: RecordField[];
  hidden: { null: number; noAccess: number | null };
  history: RecordHistory;
  warnings: string[];
}

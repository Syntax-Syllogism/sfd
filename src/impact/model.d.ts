export type Dml = "insert" | "update" | "delete";
export type Access = "read" | "write" | "reference";
export type Confidence = "confirmed" | "possible";

export interface Target {
  object: string;
  field?: string;
  custom?: boolean;
}

export interface Evidence {
  access: Access;
  confidence: Confidence;
  via: string[];
  detail?: string;
}

export interface Item extends Evidence {
  type: string;
  name: string;
  label?: string;
  namespace: string | null;
  active: boolean;
  order?: number;
  operations?: Dml[];
}

export interface Finding {
  phase: string;
  item: Item;
  ops: Dml[];
  metadataId?: string;
}

export type GraphFormat = "mermaid" | "dot";

export interface GraphComponent {
  type: string;
  name: string;
  namespace: string | null;
  metadataId?: string;
}

export interface ImpactGraph {
  nodes: { id: string; label: string }[];
  edges: { from: string; to: string; label: string }[];
  coverage: string[];
}

export interface Phase {
  id: string;
  label: string;
  inspected: boolean;
  number: number;
  group: "save" | "delete";
  unordered?: boolean;
  items: Item[];
}

export interface AgentforceAction {
  action: string;
  label: string;
  namespace: string | null;
  targetType: "apex" | "flow";
  target: string;
  topics: string[];
  via: string[];
}

export interface Collection {
  target: Target;
  findings: Finding[];
  apex: (Evidence & {name: string; namespace: string | null})[];
  agentforce: AgentforceAction[];
  other: Record<string, string[]>;
  coverage: {
    dependencyApi: string;
    apexReferences: string;
    agentforce: "ok" | "unavailable" | "truncated" | "partial" | "skipped";
    truncated: boolean;
    rollups: string;
    flowsListedOnly: number;
    crossObject: string;
    notInspected: string[];
    notes: string[];
  };
  warnings: string[];
}

export interface ImpactResult extends Omit<Collection, "findings"> {
  op: Dml | "all";
  phases: Phase[];
  cached: boolean;
  fetchedAt: string;
  graph?: ImpactGraph;
}

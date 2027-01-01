/** The CLI's parsed arguments and lazy project and org resolution. */
export interface CliContext {
  /** The shared parser collects options whose types vary with the command. */
  values: Record<string, any>;
  rest: string[];
  cwd: string;
  org(): string;
  projectDir(): string;
}

export type CliRequest = Record<string, unknown> & { org?: string; waitMinutes?: number; confirm?: string };

/** One sf-to-sfd flag rewrite tuple: [sfNames, sfdFlag (empty drops), takesValue, repeatable?]. */
export type SfFlagSpec = [sfNames: string, sfdFlag: string, takesValue: boolean, repeatable?: boolean];

/** Rewriter metadata owned by a built-in CLI adapter. */
export interface SfRewriteMeta {
  command: string;
  flags: SfFlagSpec[];
  required?: string;
  /** sf flag names that must all be present. */
  requiredFlags?: string[];
  /** sf flag names of which exactly one must be present. */
  oneOf?: string[];
  positional?: boolean;
}

/** A built-in CLI adapter. Result shapes vary by daemon operation. */
export interface CliCommand {
  name: string;
  op?: string;
  args: string;
  summary: string;
  agentTip?: string;
  docs?: { file: string; heading?: string }[];
  agentGroup?: string;
  targetOrg?: boolean;
  json?: boolean;
  options?: import("node:util").ParseArgsOptionsConfig;
  sf?: SfRewriteMeta;
  confirm?: boolean;
  health?: boolean;
  defaultWaitMinutes?: number;
  helpOptions?: string[];
  hidden?: boolean;
  /** The command takes no arguments after its name. */
  noArgs?: boolean;
  subcommandError?: string;
  rejectEarlySfJson?: boolean;
  runEarly?(args: string[]): Promise<number>;
  run?(ctx: CliContext): Promise<number>;
  request?(ctx: CliContext): CliRequest;
  normalize?(result: unknown): unknown;
  jsonResult?(result: any): unknown;
  render?(result: any, ctx: CliContext, request: CliRequest): unknown;
  shouldPrint?(output: unknown, ctx: CliContext): boolean;
  after?(result: any, ctx: CliContext): void;
  okStatus?(result: any): number;
}

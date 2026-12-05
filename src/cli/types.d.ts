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
  confirm?: boolean;
  health?: boolean;
  defaultWaitMinutes?: number;
  helpOptions?: string[];
  hidden?: boolean;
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

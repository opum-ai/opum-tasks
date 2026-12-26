// Types for the lore pin staleness detector (QCLI-358).

export const LORE_PACKAGE: string;
export const GATE_WORKFLOW: string;
export const ISSUE_LABEL: string;
export const SOURCE_REPOSITORY: string;
export const SOURCE_BRANCH: string;

type Run = (
  command: string,
  args: readonly string[],
  options?: Record<string, unknown>,
) => Promise<{ stdout: string; stderr: string }>;

export type Schemas = ReadonlyMap<string, string>;

export interface SourceStatus {
  readonly sourceRef: string | null;
  readonly sourceHead: string | null;
  readonly sourceStale: boolean;
}

export type Verdict =
  | ({
      readonly state: "current";
      readonly pin: string;
      readonly newest: string;
    } & Partial<SourceStatus>)
  | ({
      readonly state: "behind";
      readonly pin: string;
      readonly newest: string;
      readonly schemaChanging: boolean;
      readonly differences: readonly string[];
      readonly schemasRead: Readonly<Record<string, number>>;
    } & Partial<SourceStatus>);

export function readPin(workflowText: string): string;

export function readSourceRef(workflowText: string): string | null;

export function readContextDevHead(options?: { run?: Run }): Promise<string>;

export function readSourceStatus(options?: {
  workflowText?: string;
  ref?: string | null;
  run?: Run;
}): Promise<SourceStatus>;

export function compareVersions(a: string, b: string): number;

export function readNewest(options?: { run?: Run }): Promise<string>;

export function exportSchemas(
  version: string,
  options?: { run?: Run },
): Promise<Schemas>;

export function schemaDifferences(a: Schemas, b: Schemas): string[];

export function evaluate(options: {
  pin: string;
  newest: string;
  schemasAt: (version: string) => Promise<Schemas>;
  source?: SourceStatus;
  sourceRef?: string | null;
  sourceHead?: string | null;
}): Promise<Verdict>;

export function issueTitle(verdict: Verdict): string;

export function issueBody(verdict: Verdict): string;

export function syncIssue(
  verdict: Verdict,
  options?: { run?: Run },
): Promise<string>;

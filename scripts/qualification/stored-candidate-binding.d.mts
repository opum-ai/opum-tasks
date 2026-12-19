// Types for the OTSK-614 Ruling 9 stored-candidate gate binding.

export const CANDIDATE_STAGE_JOB_NAME: string;
export const CANDIDATE_RECEIPT_ARTIFACT: string;
export const CANDIDATE_RECEIPT_FILE: string;
export const LAUNCHER_NAME: string;
export const ALIAS_NAME: string;
export const PLATFORM_NAMES: readonly string[];
export const CANDIDATE_NAMES: readonly string[];

export interface CandidateBinding {
  readonly sha: string;
  readonly candidateRunId: number;
  readonly rc: number;
  readonly launcherIntegrity: string;
  readonly aliasIntegrity: string;
  readonly integrities: Readonly<Record<string, string>>;
}

export interface CandidateBindingOptions {
  readonly repository?: string;
  readonly sha?: string;
  readonly version?: string;
  readonly launcherRc?: string | number;
}

export function stageJobProblems(jobs: unknown): string[];

export function candidateBindingFromReceipt(
  receipt: unknown,
  options?: CandidateBindingOptions,
): { problems: string[]; binding: CandidateBinding | null };

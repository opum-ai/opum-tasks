// Types for the OTSK-614 Ruling 9 / DEC-317 (a44) stored-candidate binding.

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
  readonly version?: string;
  readonly launcherRc?: string | number;
  /**
   * Accepted for source compatibility and deliberately not compared with
   * receipt.sha: DEC-317 (a44) permits S to be a proper ancestor of M.
   */
  readonly sha?: string;
}

export function stageJobProblems(jobs: unknown): string[];

export function candidateBindingFromReceipt(
  receipt: unknown,
  options?: CandidateBindingOptions,
): { problems: string[]; binding: CandidateBinding | null };

export function candidateRunProblems(
  run: unknown,
  options?: { repository?: string; receipt?: unknown },
): string[];

export function tagBindingProblems(
  tagSha: unknown,
  receiptSha: unknown,
  tagName?: string,
): string[];

export type GitRunner = (
  args: readonly string[],
) => number | { status: number | null } | undefined | null;

export function reachableProblems(
  sha: unknown,
  ref: unknown,
  options?: {
    run?: GitRunner;
    label?: string;
    relation?: string;
  },
): string[];

export function a44Problems(options?: {
  receipt?: unknown;
  releaseSha?: unknown;
  tagSha?: unknown;
  tagName?: string;
  headRef?: string;
  run?: GitRunner;
}): string[];

export function stagingContextProblems(
  context: unknown,
  options?: { version?: string },
): string[];

export function receiptIdentityProblems(
  receipt: unknown,
  options?: {
    version?: string;
    launcherRc?: string | number;
    candidateSha?: string;
  },
): string[];

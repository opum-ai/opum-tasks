// Types for the OTSK-614 Ruling 9 / DEC-317 (a47) stored-candidate binding.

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
   * receipt.sha here; the M == S binding under DEC-317 (a47) is enforced by
   * headBindingProblems / a44Problems. (a47) supersedes (a44)'s proper-ancestor
   * allowance.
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

/**
 * DEC-317 (a47): the release run head M must equal the candidate receipt's S.
 * (a47) supersedes (a44)'s proper-ancestor allowance.
 */
export function headBindingProblems(
  releaseSha: unknown,
  receiptSha: unknown,
  label?: string,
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

/**
 * DEC-317 (a47) proofs: tag at S, M == S (superseding (a44)'s proper-ancestor
 * allowance), and M reachable from origin/main. The name is kept for
 * compatibility.
 */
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

// Types for the OTSK-665 stored-candidate verification (scripts/verify-candidate.mjs).

export const CANDIDATE_WORKFLOW_PATH: string;
export const LAUNCHER_NAME: string;

export interface ExpectedTarball {
  readonly name: string;
  readonly version: string;
  readonly filename: string;
}

export interface ReceiptTarball extends ExpectedTarball {
  readonly integrity: string;
  readonly attestation_id: string;
}

export interface CandidateReceipt {
  readonly repository: string;
  readonly workflow: string;
  readonly run_id: number;
  readonly run_attempt: number;
  readonly ref: string;
  readonly sha: string;
  readonly rc: number;
  readonly tarballs: readonly ReceiptTarball[];
}

export function sha512Integrity(bytes: Uint8Array | string): string;
export function candidateFilename(name: string, version: string): string;
export function expectedTarballs(version: string): ExpectedTarball[];
export function candidateStagingProblems(
  receipt: unknown,
  options: {
    dir?: string;
    repository?: string;
    runId?: string;
    /**
     * The release run head M (the tag commit). DEC-317 (a47): the receipt's
     * candidate commit S must equal it; a proper-ancestor S is refused.
     */
    sha?: string;
    version?: string;
  },
): string[];
export function candidateRunProblems(
  run: unknown,
  options: { repository?: string; receipt?: Partial<CandidateReceipt> },
): string[];
export function reachableProblems(
  sha: string,
  ref: string,
  run?: (a: string, b: string) => { status?: number | null } | number | undefined,
  label?: string,
): string[];

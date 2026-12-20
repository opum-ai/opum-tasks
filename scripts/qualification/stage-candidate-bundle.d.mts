// Types for the OTSK-665 stored-candidate bundle materializer.

export const CANDIDATE_EQUIVALENCE_NOTE: string;

export interface StagedCandidateRow {
  name: string;
  version: string;
  filename: string;
  sha256: string;
  integrity: string;
  members: string[];
}

export interface StagedCandidateMetadataBlock {
  name: string;
  stagedVersion: string;
  stagedTarball: string;
  finalVersion: string;
  finalTarball: string;
  finalSha256: string;
  equivalence: string;
}

export interface StagedCandidateBundle {
  version: string;
  sha: string;
  rc: number;
  rows: StagedCandidateRow[];
  packages: { name: string; tarball: string }[];
  launcher: StagedCandidateMetadataBlock;
  alias: StagedCandidateMetadataBlock;
}

export function stageCandidateBundle(options: {
  tarballsDir: string;
  receiptPath: string;
  version: string;
  out: string;
}): StagedCandidateBundle;

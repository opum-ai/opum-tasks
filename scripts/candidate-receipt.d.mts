// Types for the pack-only candidate receipt (DEC-317 (a13) item 2).

export const RECEIPT_NAME: string;
export const TARBALLS_ARTIFACT: string;
export const RECEIPT_ARTIFACT: string;

export interface ReceiptTarball {
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly integrity: string;
}

export interface CandidateReceipt {
  readonly repository: string;
  readonly workflow: string;
  /** Numbers, matching Core's and Context's landed receipts. */
  readonly run_id: number;
  readonly run_attempt: number;
  readonly ref: string;
  readonly sha: string;
  /** The dispatch input N (DEC-317 (a13) item 2); never a package version. */
  readonly rc: number;
  readonly tarballs: readonly ReceiptTarball[];
}

/** The tarballs an evidence/package-metadata.json record names. */
export function receiptTarballs(metadata: {
  version?: string;
  packages?: readonly { name?: string; tarball?: string }[];
  launcher?: { name?: string; stagedVersion?: string; stagedTarball?: string };
  alias?: { name?: string; stagedVersion?: string; stagedTarball?: string };
}): readonly Omit<ReceiptTarball, "integrity">[];

/**
 * The parsed `package/package.json` of a gzipped npm tarball (OTSK-667). Strict
 * ustar: `ustar` magic, typeflag '0' or NUL, an empty prefix, a strict-octal
 * size, and exactly one manifest.
 */
export function readPackedManifest(
  bytes: Uint8Array,
  filename?: string,
): { name?: unknown; version?: unknown; [key: string]: unknown };

/** The workflow file, from GITHUB_WORKFLOW_REF (`owner/repo/.github/...@ref`). */
export function workflowFile(environment?: Record<string, string | undefined>): string;

export function generateReceipt(options?: {
  bundle: string;
  environment?: Record<string, string | undefined>;
  write?: boolean;
  rc?: string;
}): Promise<CandidateReceipt>;

/** Re-reads a written receipt and re-hashes every file it names. */
export function verifyReceipt(options: {
  bundle: string;
  receipt: CandidateReceipt;
}): Promise<CandidateReceipt>;

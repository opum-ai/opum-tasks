// Types for the pack-only candidate receipt (DEC-317 (a13) item 2).

export const RECEIPT_NAME: string;
export const TARBALLS_ARTIFACT: string;
export const RECEIPT_ARTIFACT: string;

/** The eight packages a candidate receipt binds, pinned by name (OTSK-667). */
export const LAUNCHER_NAME: string;
export const ALIAS_NAME: string;
export const PLATFORM_NAMES: readonly string[];
export const CANDIDATE_NAMES: readonly string[];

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

/** The eight tarballs an evidence/package-metadata.json record names. */
export function receiptTarballs(metadata: {
  version?: string;
  packages?: readonly { name?: string; tarball?: string }[];
  launcher?: { name?: string; stagedVersion?: string; stagedTarball?: string };
  alias?: { name?: string; stagedVersion?: string; stagedTarball?: string };
}): readonly Omit<ReceiptTarball, "integrity">[];

/**
 * The parsed `package/package.json` of a gzipped npm tarball (OTSK-667). Strict
 * ustar read under the rules in the module header: `ustar\0` + version `00`,
 * a valid header checksum, regular files only, one `package/` first path
 * component with no empty, `.`, `..` or backslash segment, a strict-octal
 * size, exactly one manifest, and two zero blocks with nothing non-zero after
 * the first. Throws on every shape where this reader and npm's own reading
 * could differ.
 */
export function readPackedManifest(
  bytes: Uint8Array,
  filename?: string,
): { name?: unknown; version?: unknown; [key: string]: unknown };

/** The strict reader's full result: the manifest and every member it accepted. */
export function readPackedEntries(
  bytes: Uint8Array,
  filename?: string,
): {
  manifest: { name?: unknown; version?: unknown; [key: string]: unknown };
  entries: readonly { name: string; size: number }[];
};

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

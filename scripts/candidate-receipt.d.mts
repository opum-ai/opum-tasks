// Types for the pack-only candidate receipt (DEC-317 (a13) item 2).

export const RECEIPT_NAME: string;
export const TARBALLS_ARTIFACT: string;
export const RECEIPT_ARTIFACT: string;

/** The eight packages a candidate receipt binds, pinned by name (OTSK-667). */
export const LAUNCHER_NAME: string;
export const ALIAS_NAME: string;
export const PLATFORM_NAMES: readonly string[];
export const CANDIDATE_NAMES: readonly string[];

/** DEC-317 (a39) RULING 7: Core's pattern for a GitHub attestation id, an opaque string. */
export const ATTESTATION_ID: RegExp;

/** The 256 MiB gunzip output ceiling in readPackedEntries (OTSK-670). */
export const GUNZIP_MAX_BYTES: number;
/** Measured uncompressed sizes of the six platform tarballs from the latest candidate bundle (OTSK-670). */
export const PLATFORM_TARBALL_UNCOMPRESSED_BYTES: Readonly<Record<string, number>>;
/** The largest measured platform tarball size, the headroom guard's input (OTSK-670). */
export const LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES: number;

export interface ReceiptTarball {
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly integrity: string;
  /** DEC-317 (a39) RULING 7: present on every row once the attest job has run. */
  readonly attestation_id?: string;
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
 * The parsed `package/package.json` of a gzipped npm tarball (OTSK-667), read
 * under the rules in the module header. Every member needs a byte-canonical
 * ustar header: `ustar\0` + version `00`, a checksum valid within its own
 * 8-byte field, canonical octal numeric fields (SIZE and CHECKSUM carry
 * digits; the metadata fields a real npm pack leaves empty may be all NUL), an
 * all-NUL linkname, and name/prefix/uname/gname all NUL after their first NUL.
 * Only regular files are accepted; a non-empty ustar prefix is composed as
 * node-tar does (byte 475 decides the width and the join), and a path must be
 * under one `package/` first component with no empty, `.`, `..` or backslash
 * segment. A BOM-led manifest is refused. Exactly one manifest, two zero
 * blocks, and nothing non-zero after the first. Throws on every shape where
 * this reader and npm's own reading could differ.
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

/** Records the candidate run's attestation id on every tarball row (DEC-317 (a39) RULING 7). */
export function attachAttestation(options: {
  bundle: string;
  receipt: CandidateReceipt;
  attestationId: string;
}): Promise<CandidateReceipt>;

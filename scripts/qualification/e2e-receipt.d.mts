// Types for the opum-cli-e2e qualification gate on publication (QCLI-366).

export const RECEIPT_KIND: "opum.qualification-receipt.v1";
export const RECEIPT_REPOSITORY: string;
/** The ref receipts are read at: main, the fleet's promoted ref. */
export const RECEIPT_REF: string;
export const PRODUCT: "quest";

export const LAUNCHER: "@opum-ai/tasks";

export const ALIAS: "@opum-ai/quest";

/**
 * OE2E-316: opum-e2e's Tracker qualification row name, letter for letter,
 * the name the reader accepts in `nonGatingTracker.name`.
 */
export const TRACKER_QUALIFICATION_ROW_NAME: string;

export function receiptPath(version: string): string;
/** QCLI-399: is `launcherVersion` exactly `<version>-rc.<N>`, N >= 1? */
export function isLauncherVersionOf(
  version: string,
  launcherVersion: unknown,
): boolean;
export function tarballName(pkgName: string, version: string): string;
/** The eight staged archives: the launcher and alias at rc, six platforms at X. */
export function expectedTarballNames(
  version: string,
  launcherVersion: string,
): string[];

/**
 * OTSK-614 RULING 9 / DEC-317 (a38): the eight X archives a stored candidate
 * ships (launcher, alias, six platforms). Refuses a non-X version.
 */
export function expectedCandidateTarballNames(version: string): string[];

export interface Bundle {
  readonly metadata: Record<string, unknown>;
  readonly directory: string;
  readonly tarballs: Record<string, string>;
  readonly finalDirectory: string;
  readonly final: Record<string, string>;
}

export function readBundle(bundleDir: string): Promise<Bundle>;

export interface FinalLauncher {
  readonly filename: string;
  readonly path: string;
  readonly sha256: string;
}

export type BundleLauncher =
  | {
      readonly ok: true;
      readonly problems: string[];
      readonly stagedVersion: string;
      readonly stagedTarball: string;
      readonly final: FinalLauncher;
    }
  | { readonly ok: false; readonly problems: string[] };

export function bundleLauncher(bundle: Bundle, version: string): BundleLauncher;

export interface ReceiptVerdict {
  readonly ok: boolean;
  readonly problems: string[];
  readonly override: Record<string, unknown> | null;
}

export function evaluateReceipt(
  doc: unknown,
  facts: {
    version: string;
    commit: string;
    releaseRunId: string | number;
    tarballs: Record<string, string>;
    launcherVersion: string;
    finalTarball: { filename: string; sha256: string };
    /** OTSK-594: the bundle's final X alias, checked against aliasSubstitution. */
    aliasFinalTarball: { filename: string; sha256: string };
  },
): ReceiptVerdict;

export interface StoredCandidateReceiptFacts {
  version: string;
  commit: string;
  candidateRunId: string | number;
  /** The candidate receipt's @opum-ai/quest row integrity (DEC-317 (a45)). */
  aliasIntegrity: string | null | undefined;
  tarballs: Record<string, string>;
}

/**
 * DEC-317 (a55): the shared stored-candidate reader refusals: a non-false
 * dryRun, a missing/incomplete harness, counts or qualifiedAt block, and any
 * aliasSubstitution, launcherSubstitution or override* field at any depth.
 */
export function storedCandidateAccountabilityProblems(
  doc: unknown,
  what?: string,
): string[];

/**
 * DEC-317 (a45)/(a49)/(a55): pure verdict for the stored-candidate (a38)
 * receipt. Refuses aliasSubstitution and any override/substitution field
 * recursively; requires top-level aliasIntegrity with EXACTLY the keys
 * {filename, integrity}, bound to the candidate receipt's @opum-ai/quest row
 * (any other key refuses by name, (a49)); requires verdict QUALIFIED,
 * honouring NO override on this route (a49); and enforces the (a55) reader
 * refusals (no dryRun, complete harness/counts/qualifiedAt).
 */
export function evaluateStoredCandidateReceipt(
  doc: unknown,
  facts: StoredCandidateReceiptFacts,
): ReceiptVerdict;

/**
 * DEC-317 (a45): a run id is a safe positive integer or a decimal string
 * matching /^[1-9][0-9]*$/; anything else (arrays, floats, leading zeros,
 * non-positive) is null.
 */
export function releaseRunIdText(value: unknown): string | null;

export interface FetchedReceipt {
  readonly doc: unknown;
  readonly source: string;
  readonly error?: string;
}

export function evaluateVerdict(doc: { verdict?: unknown; override?: unknown }): {
  problems: string[];
  override: Record<string, unknown> | null;
};

export function fetchReceipt(
  version: string,
  options?: {
    path?: string;
    execFile?: (
      command: string,
      args: readonly string[],
      options?: Record<string, unknown>,
    ) => Promise<{ stdout: string; stderr: string }>;
  },
): Promise<FetchedReceipt>;

export interface QualificationResult extends ReceiptVerdict {
  readonly bundle: Bundle;
  readonly launcher?: Extract<BundleLauncher, { ok: true }>;
  readonly source: string | null;
}

export function requireQualification(options: {
  bundleDir: string;
  version: string;
  commit: string;
  releaseRunId: string | number;
  fetch?: (version: string) => Promise<FetchedReceipt>;
  checkEquivalence?: (options: {
    rcTarball: string;
    finalTarball: string;
    rcVersion: string;
    version: string;
    role?: "launcher" | "alias";
  }) => Promise<{ ok: boolean; problems: string[] }>;
}): Promise<QualificationResult>;

export function requireStoredCandidateQualification(options: {
  bundleDir: string;
  candidateReceiptPath: string;
  version: string;
  commit: string;
  candidateRunId: string | number;
  fetch?: (version: string) => Promise<FetchedReceipt>;
}): Promise<QualificationResult>;

export function describeOverride(
  override: Record<string, unknown>,
  source: string,
): string;

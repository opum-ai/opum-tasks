// Types for the opum-cli-e2e gate on moving `latest` (QCLI-388).

import type { FetchedReceipt } from "./e2e-receipt.d.mts";

export const PAIR_RECEIPT_KIND: "opum.pair-qualification-receipt.v1";
/** The eight names a pair receipt must cover, launcher and alias first. */
export const PAIR_PACKAGES: readonly string[];
/**
 * The refusal a promotion owes when the receipt qualified one rc and the
 * dispatch names another; empty when they agree.
 */
export function requestedLauncherProblems(
  pairLauncherVersion: string | null | undefined,
  requested: string,
): string[];
export function pairReceiptPath(version: string): string;
export function tarballName(pkgName: string, version: string): string;
/** The receipt's pair.quest.launcherVersion when it is an rc of `version`. */
export function receiptLauncherVersion(doc: unknown, version: string): string | null;

export interface RegistryObservation {
  readonly integrities: Record<string, string>;
  readonly commit: string | null;
  readonly commitSource?: string;
  readonly commitError?: string;
}

export interface PairVerdict {
  readonly ok: boolean;
  readonly problems: string[];
  readonly override: Record<string, unknown> | null;
}

export function evaluatePairReceipt(
  doc: unknown,
  facts: { version: string; observed: RegistryObservation },
): PairVerdict;

/** OTSK-614 RULING 9: the eight archives a stored candidate ships, all at X. */
export function candidateTarballNames(version: string): string[];

export interface CandidateEvidence {
  readonly sha: string;
  readonly runId: number | string;
  readonly integrities: Readonly<Record<string, string>>;
}

export function evaluateCandidatePairReceipt(
  doc: unknown,
  facts: { version: string; candidate: CandidateEvidence },
): PairVerdict;

export function requireCandidatePairQualification(options: {
  version: string;
  candidate: CandidateEvidence;
  fetch?: (version: string) => Promise<FetchedReceipt>;
}): Promise<PairVerdict & { readonly source: string }>;

export function viewVersion(
  name: string,
  version: string,
  options?: { execFile?: ExecFile },
): Promise<Record<string, unknown> | null>;

export const MAX_PEEL_DEPTH: number;

export function resolveTagCommit(
  version: string,
  options?: { execFile?: ExecFile },
): Promise<{ commit: string | null; chain: string[]; error?: string }>;

export function observeRegistry(
  version: string,
  packages: readonly string[],
  options?: {
    launcherVersion?: string | null;
    execFile?: ExecFile;
    resolveCommit?: (
      version: string,
    ) => Promise<{ commit: string | null; error?: string }>;
  },
): Promise<RegistryObservation>;

type ExecFile = (
  command: string,
  args: readonly string[],
  options?: Record<string, unknown>,
) => Promise<{ stdout: string; stderr?: string }>;

export function requirePairQualification(options: {
  version: string;
  packages: readonly string[];
  fetch?: (version: string) => Promise<FetchedReceipt>;
  observe?: (
    version: string,
    launcherVersion: string | null,
  ) => Promise<RegistryObservation>;
}): Promise<
  PairVerdict & { readonly source: string; readonly launcherVersion?: string | null }
>;

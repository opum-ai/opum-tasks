// Types for the whole-tarball registry comparison (QCLI-368) and the
// stored-candidate receipt/platform integrity checks (OTSK-684 N1, a44).

export interface HeldTarball {
  readonly ok: boolean;
  readonly expected: string;
  readonly actual: string | null;
}

export function registryHoldsTarball(
  pkgName: string,
  version: string,
  tarball: string,
  options?: {
    execFile?: (
      command: string,
      args: readonly string[],
    ) => Promise<{ stdout: string; stderr: string }>;
  },
): Promise<HeldTarball>;

export function packageNames(options?: { includeAlias?: boolean }): string[];

export const RECEIPT_PLATFORM_NAMES: readonly string[];

export function registryIntegrity(
  pkgName: string,
  version: string,
  options?: {
    execFile?: (
      command: string,
      args: readonly string[],
    ) => Promise<{ stdout: string; stderr: string }>;
  },
): Promise<string | null>;

export function verifyPlatformsAgainstReceipt(options: {
  receipt: unknown;
  version: string;
  packages?: readonly string[];
  attempts?: number;
  delayMs?: number;
  read?: (
    pkgName: string,
    version: string,
  ) => Promise<string | null | undefined>;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{
  ok: boolean;
  problems: string[];
  results: Record<string, HeldTarball>;
}>;

export function tarballBindingProblems(options: {
  filename?: string;
  sha512?: string;
  receipt?: unknown;
  phase?: string;
  version?: string;
  launcherIntegrity?: string;
  aliasIntegrity?: string;
}): string[];

export function bundleLauncherVersion(
  bundleDir: string,
  version: string,
): Promise<string>;

export function verifyRegistryHoldsBundle(options: {
  bundleDir: string;
  version: string;
  /** QCLI-399: the version the launcher was staged at, X-rc.N. */
  launcherVersion?: string;
  /** DEC-317 (a17)/(a44): read the launcher and alias at X, not X-rc.N. */
  storedCandidate?: boolean;
  /** DEC-331: false in the post-approval verify run, before the alias is staged. */
  includeAlias?: boolean;
  attempts?: number;
  delayMs?: number;
  check?: (
    pkgName: string,
    version: string,
    tarball: string,
  ) => Promise<HeldTarball>;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{
  ok: boolean;
  problems: string[];
  results: Record<string, HeldTarball>;
}>;

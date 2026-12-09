// Types for the whole-tarball registry comparison (QCLI-368).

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

export function bundleLauncherVersion(
  bundleDir: string,
  version: string,
): Promise<string>;

export function verifyRegistryHoldsBundle(options: {
  bundleDir: string;
  version: string;
  /** QCLI-399: the version the launcher was staged at, X-rc.N. */
  launcherVersion: string;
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

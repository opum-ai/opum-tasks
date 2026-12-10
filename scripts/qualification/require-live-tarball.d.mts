// Types for the OTSK-615 alias exit-3 skip check: the live bytes are the
// bundle's bytes, or the skip is refused.

export interface RequireLiveTarballOptions {
  spec: string;
  tarball: string;
  holds?: (
    pkgName: string,
    version: string,
    tarball: string,
  ) => Promise<{ ok: boolean; expected: string; actual: string | null }>;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

/** 0 the live tarball is the bundle file, 1 mismatch or unreadable, 2 usage. */
export function requireLiveTarball(
  options: RequireLiveTarballOptions,
): Promise<number>;

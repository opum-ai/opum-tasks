// Types for the candidate bundle assembler (QCLI-135 follow-through).

export const REQUIRED_PLATFORMS: readonly string[];
export function executableFor(platform: string): string;

export function buildCandidateBundle(options: {
  commit: string;
  out: string;
  /**
   * Refuse rebuilt artifacts outright: a release publishes committed bytes.
   * Off a release ref the mirror refusal holds (QCLI-419): a candidate's
   * platform packages come from the matrix, labeled "rebuilt", and an
   * all-committed set refuses rather than being stamped as this source's.
   */
  releaseRef?: boolean;
  /**
   * Pack the committed artifacts at a human-dispatched BRANCH head
   * (DEC-317 (a13), the pack-only release mode). It applies the tag path's
   * provenance rule — rebuilt artifacts refuse, committed ones are allowed —
   * and is never inferred: only the release workflow's `pack` job passes it.
   */
  fromCommitted?: boolean;
  /**
   * DEC-317 (a13) Q1: pack the launcher and alias at exactly X. The qualifying
   * candidate's bytes must be the bytes that ship, and N identifies it only
   * through the run id, never through a package version.
   */
  candidate?: boolean;
  directory?: string;
  /** The staged launcher is X-rc.<rcNumber> (QCLI-399). Defaults to 1. */
  rcNumber?: number;
}): Promise<{
  readonly version: string;
  readonly rcVersion: string;
  readonly commit: string;
  readonly out: string;
  readonly artifactProvenance: "committed" | "rebuilt";
  readonly packages: readonly { readonly name: string; readonly tarball: string }[];
  /** The seven staged archives: the rc launcher first, then the platforms. */
  readonly digests: readonly {
    readonly filename: string;
    readonly digest: string;
  }[];
  /** The X launcher, in final/, published to latest by promote-release.mjs. */
  readonly final: { readonly filename: string; readonly digest: string };
}>;

export function resolveRcNumber(options: {
  version: string;
  explicit?: string;
  releaseRef: boolean;
  readVersions?: () => Promise<unknown>;
}): Promise<number>;

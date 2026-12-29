// Types for the build-input digest (OTSK-707).

export const MARKER_PREFIX: string;
export const CARRY_BUILD_DIGEST_OPTION: string;
export const INPUT_FILES: readonly string[];

/** package.json without the one map the build itself writes. */
export function canonicalPackage(text: string): string;

/** The marker for `commit`, read from git objects only. */
export function buildInputMarker(options: {
  directory: string;
  commit: string;
  bunVersion?: string;
}): string;

/** Input paths whose working copy is not what HEAD holds. */
export function workingTreeDrift(options: { directory: string }): string[];

/** What a build embeds. null means the program will report nothing. */
export function markerForBuild(options: {
  directory: string;
  bunVersion?: string;
  carryBuildDigest?: boolean;
  releaseBuild?: boolean;
  foreignRuntime?: boolean;
  foreignCompiler?: boolean;
  warn?: (message: string) => void;
}): string | null;

/** Find the marker in a program's bytes, as 8-bit or UTF-16 text. */
export function readProgramMarker(bytes: Uint8Array): {
  marker: string | null;
  problem: string | null;
};

/** One sentence saying why a program is refused, or null. */
export function programProblem(options: {
  bytes: Uint8Array;
  expected: string;
  printed?: string | null;
}): string | null;

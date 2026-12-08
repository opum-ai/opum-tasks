import { join } from "node:path";

/**
 * OTSK-601: the tracker layout a fixture uses.
 *
 * The rename moves `.quest/` to `.opum/tasks/` (DEC-305 (11)). Tests that go
 * through the CLI's resolver now write to the NEW layout, so they build and
 * assert paths through {@link dataPath} rather than a hand-written literal.
 * A test that is SPECIFICALLY about the legacy layout (`test/otsk600-data-
 * directory.test.ts`, a legacy ref read) still spells `.quest` itself.
 */
export const DATA_DIRECTORY = ".opum/tasks";
export const LEGACY_DATA_DIRECTORY = ".quest";

/** A path inside the workspace's (new-layout) data directory. */
export function dataPath(root: string, ...segments: string[]): string {
  return join(root, DATA_DIRECTORY, ...segments);
}

/** A repository-relative path inside the new-layout data directory, for
 * assertions on a record's own `path`/`ownedPaths` field. */
export function dataRelative(...segments: string[]): string {
  return [DATA_DIRECTORY, ...segments].join("/");
}

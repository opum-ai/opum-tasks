import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  GUNZIP_MAX_BYTES,
  LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES,
  PLATFORM_TARBALL_UNCOMPRESSED_BYTES,
} from "../scripts/candidate-receipt.mjs";
import { REQUIRED_PLATFORMS } from "../scripts/qualification/native-execution-receipt.mjs";

/**
 * OTSK-670 (M1): the 256 MiB gunzip ceiling in scripts/candidate-receipt.mjs must keep at least 2x
 * headroom over the largest measured real platform tarball. The measurement (candidate bundle
 * artifact 16174783139, Prepublication qualification run 48076057926, 2026-12-08; see the comment
 * beside GUNZIP_MAX_BYTES) is recorded in the script, and this test is the guard:
 *
 * - it fails when the recorded largest platform tarball comes within 2x of the ceiling (above
 *   128 MiB for the 256 MiB ceiling); and
 * - it fails when the ceiling is no longer at least 2x that measurement.
 *
 * Both failure arms were mutated and observed red (largest 134,217,729; ceiling 174,171,135).
 */

const MIB = 2 ** 20;
/**
 * Deliberate tripwire, not derived from GUNZIP_MAX_BYTES: half the documented
 * 256 MiB ceiling, written as a literal so that raising the ceiling cannot
 * silently move the headroom limit with it. If the ceiling is ever raised on
 * purpose, update this constant and the measurement in the same change.
 */
const TWO_X_LIMIT_BYTES = 128 * MIB;

/**
 * Comments stripped first: prose ABOUT the regexes is not a call site. Anchor
 * the block-comment strip to line starts, as in qcli426-windows-npm-spawn.test.ts:
 * an unanchored strip starting at a `/*` inside a string would hide code
 * through the next block-comment closer. Dormant in candidate-receipt.mjs,
 * whose only `/*` not opening a block comment sits at :910 in a `//` line with
 * no later closer, and the assertions below are its positive control for
 * over-stripping (OTSK-672 B1).
 */
const executableSource = (source: string) =>
  source.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

test("OTSK-670: every required release platform, win32 included, carries a recorded measured size", () => {
  const platforms = [...REQUIRED_PLATFORMS].sort();
  // A check that read no platforms must not pass.
  expect(platforms.length).toBeGreaterThan(0);
  expect(Object.keys(PLATFORM_TARBALL_UNCOMPRESSED_BYTES).sort()).toEqual(
    platforms,
  );
  for (const platform of platforms) {
    const bytes = PLATFORM_TARBALL_UNCOMPRESSED_BYTES[platform];
    expect(Number.isSafeInteger(bytes), platform).toBe(true);
    expect(bytes, platform).toBeGreaterThan(0);
  }
  expect(Math.max(...Object.values(PLATFORM_TARBALL_UNCOMPRESSED_BYTES))).toBe(
    LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES,
  );
});

test("OTSK-670: the largest measured platform tarball keeps 2x headroom under the gunzip ceiling", () => {
  const largest = LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES;
  expect(largest).toBeGreaterThan(0);
  // Failure arm 1: within 2x of the 256 MiB ceiling means above 128 MiB.
  expect(largest).toBeLessThanOrEqual(TWO_X_LIMIT_BYTES);
  // Failure arm 2: the ceiling must stay at least 2x the measurement.
  expect(GUNZIP_MAX_BYTES).toBeGreaterThanOrEqual(2 * largest);
});

test("OTSK-670: readPackedEntries passes the exported GUNZIP_MAX_BYTES as its only maxOutputLength", async () => {
  const source = executableSource(
    await readFile(
      join(import.meta.dir, "..", "scripts", "candidate-receipt.mjs"),
      "utf8",
    ),
  );
  // Exactly two: the import and the one call. A third would be an alias that
  // could change the ceiling without touching the asserted call (OTSK-672 n2).
  expect([...source.matchAll(/\bgunzipSync\b/g)]).toHaveLength(2);
  expect(source).toContain(
    "gunzipSync(bytes, { maxOutputLength: GUNZIP_MAX_BYTES })",
  );
  expect([...source.matchAll(/maxOutputLength:/g)]).toHaveLength(1);
});

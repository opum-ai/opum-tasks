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
/** Half the 256 MiB ceiling: a measurement above this leaves less than 2x headroom. */
const TWO_X_LIMIT_BYTES = 128 * MIB;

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
  const source = await readFile(
    join(import.meta.dir, "..", "scripts", "candidate-receipt.mjs"),
    "utf8",
  );
  const sites = [...source.matchAll(/maxOutputLength:\s*([A-Za-z0-9_]+)/g)];
  expect(sites).toHaveLength(1);
  expect(sites[0]?.[1]).toBe("GUNZIP_MAX_BYTES");
});

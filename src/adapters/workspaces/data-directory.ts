import { stat } from "node:fs/promises";
import { join } from "node:path";

import {
  classifyDataDirectory,
  type DataDirectoryKind,
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
} from "../../domain/data-directory.ts";

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only a definite "not there" reads as absent; a permission or I/O error
    // must surface rather than classify a workspace as uninitialised.
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** Classifies `root`'s data directory from what is on disk (OTSK-600). */
export async function resolveDataDirectory(
  root: string,
): Promise<DataDirectoryKind> {
  const [hasNew, hasLegacy] = await Promise.all([
    isDirectory(join(root, NEW_DATA_DIRECTORY)),
    isDirectory(join(root, LEGACY_DATA_DIRECTORY)),
  ]);
  return classifyDataDirectory({ hasNew, hasLegacy });
}

/** Whether `root` carries either data directory. The write guard uses this to
 * answer for the current directory cheaply, without resolving the whole Git
 * worktree when nothing tracker-shaped is here. */
export async function hasDataDirectory(root: string): Promise<boolean> {
  const [hasNew, hasLegacy] = await Promise.all([
    isDirectory(join(root, NEW_DATA_DIRECTORY)),
    isDirectory(join(root, LEGACY_DATA_DIRECTORY)),
  ]);
  return hasNew || hasLegacy;
}

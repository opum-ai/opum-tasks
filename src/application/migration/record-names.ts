import { posix } from "node:path";

import { NEW_DATA_DIRECTORY } from "../../domain/data-directory.ts";
import { fold, shellQuote } from "./data-directory-migrate.ts";

/** OTSK-723: which paths are task records, by their names alone. */

const RECORD = /^(tasks|completed|drafts|archive\/tasks|archive\/drafts)$/u;

export interface TaskRecord {
  readonly path: string;
  /** Below the data directory, as spelled. */
  readonly folder: string;
  readonly id: string;
}

/** The records among `paths` below the data directory `data`, by id. */
export function records(
  paths: readonly string[],
  data: string,
): Map<string, TaskRecord> {
  const found = new Map<string, TaskRecord>();
  for (const path of paths) {
    if (!fold(path).startsWith(`${data}/`)) continue;
    const rest = path.slice(data.length + 1);
    const folder = posix.dirname(rest);
    const name = posix.basename(rest);
    const id = name.slice(0, -5);
    if (RECORD.test(fold(folder)) && fold(name).endsWith(".json"))
      found.set(fold(id), { path, folder, id });
  }
  return found;
}

/** The names of records, and of the folders on their way, that the index holds
 * in two spellings of upper and lower case: files first, then folders. */
export function twoSpellings(index: readonly string[]): string[][] {
  const spellings = new Map<string, Set<string>>();
  for (const path of index) {
    if (records([path], NEW_DATA_DIRECTORY).size === 0) continue;
    const parts = path.normalize("NFC").split("/");
    for (let depth = parts.length; depth > 0; depth -= 1) {
      const name = parts.slice(0, depth).join("/");
      const held = spellings.get(fold(name)) ?? new Set();
      spellings.set(fold(name), held.add(name));
    }
  }
  const file = (name: string) => name.endsWith(".json");
  return (
    [...spellings]
      .filter(([, held]) => held.size > 1)
      // Below a folder spelled twice, its own folders say nothing new.
      .filter(
        ([name]) =>
          file(name) || spellings.get(posix.dirname(name))?.size === 1,
      )
      .sort(([a], [b]) => Number(file(b)) - Number(file(a)))
      .map(([, held]) => [...held])
  );
}

/** Both names of a pair exist: whatever this disk says, no command is safe. */
export const noCommand = (pairs: readonly string[][], more: string): string => {
  const shown = pairs
    .slice(0, 5)
    .map((names) => names.map((name) => shellQuote(name)).join(" and "))
    .join("; ");
  return `Both names of each pair exist, in Git or on this disk, so no command is given: ${shown}${more}. Two files under such names can be DIFFERENT tasks with the same id: look at both (a disk that ignores case shows only one), keep both contents, and where they differ give one a new id (Tasks has no command for that). Leave one spelling of each name, then run doctor again.`;
};

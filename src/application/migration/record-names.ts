import { posix } from "node:path";

import { COMMAND_NAME } from "../../domain/command-name.ts";
import { NEW_DATA_DIRECTORY } from "../../domain/data-directory.ts";
import { shellQuote } from "../../domain/shell-quote.ts";
import { fold, gitCommand } from "./data-directory-migrate.ts";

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

/** The record that `path` is, if it is one. */
export const recordAt = (path: string): TaskRecord | undefined =>
  [...records([path], NEW_DATA_DIRECTORY).values()][0];

/** The names of files and folders that the index holds in two spellings of
 * upper and lower case, each at the top-most place where they differ: files
 * first, then folders. */
export function twoSpellings(index: readonly string[]): string[][] {
  const spellings = new Map<string, Set<string>>();
  for (const path of index) {
    const parts = path.normalize("NFC").split("/");
    for (let depth = parts.length; depth > 0; depth -= 1) {
      const name = parts.slice(0, depth).join("/");
      const held = spellings.get(fold(name)) ?? new Set();
      spellings.set(fold(name), held.add(name));
    }
  }
  const file = (name: string) => name.endsWith(".json");
  return [...spellings]
    .filter(
      ([name, held]) =>
        held.size > 1 && (spellings.get(posix.dirname(name))?.size ?? 1) === 1,
    )
    .sort(([a], [b]) => Number(file(b)) - Number(file(a)))
    .map(([, held]) => [...held]);
}

/** Both names of a pair exist: whatever this disk says, no command is safe.
 * The git commands it names work from the user's folder `cwd`. */
export const noCommand = (
  pairs: readonly string[][],
  more: string,
  cwd: string,
  root: string,
): string => {
  const command = (args: readonly string[]) => gitCommand(cwd, root, args);
  const shown = pairs
    .slice(0, 5)
    .map((names) => names.map((name) => shellQuote(name)).join(" and "))
    .join("; ");
  const list = command(["ls-files", "--", '"<name>"']);
  const show = command(["show", '":./<file>"']);
  const drop = command(["rm", "-r", "--cached", "--", '"<name>"']);
  const add = command(["add", "-A", "--", NEW_DATA_DIRECTORY]);
  return `Both names of each pair exist, in Git or on this disk, so no command is given: ${shown}${more}. Two files under such names can be DIFFERENT tasks with the same id: look at both (a disk that ignores case shows only one). \`${list}\` lists what Git holds under a name, and \`${show}\` prints one file of it. Tasks reads ${NEW_DATA_DIRECTORY}/ with folders and planning.json in lower case, and a record as <ID>.json, the id spelled as in the record. Keep both contents, and where they differ give one a new id (Tasks has no command for that). Leave one spelling of each name (\`${drop}\` takes one out of Git; without \`--cached\`, a disk that ignores case also deletes the one file both names share). Then put every record under the kept name, run \`${add}\` (it adds everything there), then \`${COMMAND_NAME} doctor\`, and commit.`;
};

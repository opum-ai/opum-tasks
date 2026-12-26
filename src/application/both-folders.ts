/**
 * OTSK-736 / OTSK-737: what `.quest/` holds that `.opum/tasks/` does not, when
 * both exist (usually an old branch merged after the move, which Git does not
 * report as a conflict). Records are matched by their place. It only reads,
 * follows no link below the two folders, shows no content of a record, and
 * never says that the old folder can be removed.
 */
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { printable } from "../domain/agent-plugins.ts";
import { COMMAND_NAME } from "../domain/command-name.ts";
import {
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
} from "../domain/data-directory.ts";
import { PLANNING_ID_FORM, shownId } from "../domain/records.ts";
import { rewriteSchemaPaths } from "./migration/data-directory-migrate.ts";

export interface BothFolders {
  readonly onlyInOld: readonly string[];
  /** In both with other content, or not comparable. */
  readonly different: readonly string[];
  /** Old folders and files whose records could not be looked into. */
  readonly unread: readonly string[];
  /** Only in the old folder and broken or a link: there is no new version. */
  readonly unusable: readonly string[];
  readonly uncompared: boolean;
  readonly wholeFile: boolean;
}

type Found = Record<
  "onlyInOld" | "different" | "unread" | "unusable",
  string[]
>;

const PLANNING = "planning.json";
const FOLDERS = ["tasks", "completed", "archive", "drafts", "questions"];
/** The places one record moves between. */
const FAMILIES = [
  ["tasks/", "completed/", "archive/tasks/"],
  ["drafts/", "archive/drafts/"],
];
const LINK = " (a link)";
const UNREADABLE = " (can't be read)";
const UNLISTABLE = " (could not be listed)";
const NO_VERSION = `, no ${NEW_DATA_DIRECTORY}/ version)`;

/** `file` is a record; `link` is never followed. */
type Kind = "file" | "link" | "unreadable";
type Json = Readonly<Record<string, unknown>>;

/** True when the two names lead to one folder, through a link. */
export async function sameFolder(root: string): Promise<boolean> {
  try {
    const [old, next] = await Promise.all(
      [LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY].map((name) =>
        stat(join(root, name), { bigint: true }),
      ),
    );
    return old?.dev === next?.dev && old?.ino === next?.ino;
  } catch {
    return false;
  }
}

const missing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

/** The record files below one data folder, by their path from it. */
async function recordFiles(data: string): Promise<Map<string, Kind>> {
  const found = new Map<string, Kind>();
  const walk = async (folder: string): Promise<void> => {
    try {
      if ((await lstat(join(data, folder))).isSymbolicLink()) {
        found.set(folder, "link");
        return;
      }
      for (const entry of await readdir(join(data, folder), {
        withFileTypes: true,
      })) {
        const path = posix.join(folder, entry.name);
        if (entry.name.startsWith(".")) continue;
        if (entry.isDirectory()) await walk(path);
        else if (entry.isSymbolicLink()) found.set(path, "link");
        else if (entry.name.endsWith(".json")) found.set(path, "file");
      }
    } catch (error) {
      if (!missing(error)) found.set(folder, "unreadable");
    }
  };
  // `archive` itself may be a link, which the walk then names.
  for (const folder of FOLDERS) await walk(folder);
  return found;
}

/** The JSON object in a file, or null when it can't be read or isn't one. */
async function jsonObject(
  file: string,
  rewrite: (text: string) => string = (text) => text,
): Promise<Json | null> {
  try {
    // Only a plain file is opened: a pipe would block.
    if (!(await lstat(file)).isFile()) return null;
    const text = (await readFile(file, "utf8")).replace(/^\uFEFF/u, "");
    const value: unknown = JSON.parse(rewrite(text));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Json)
      : null;
  } catch {
    return null;
  }
}

/** The names a task or draft answers to: its id and aliases, in any case. */
function claims(record: Json | null): string[] {
  const aliases = Array.isArray(record?.aliases) ? record.aliases : [];
  return [record?.id, ...aliases]
    .filter((name): name is string => typeof name === "string")
    .map((name) => name.toLowerCase());
}

async function kindOf(path: string): Promise<Kind | "missing"> {
  try {
    const entry = await lstat(path);
    return entry.isSymbolicLink()
      ? "link"
      : entry.isFile()
        ? "file"
        : "unreadable";
  } catch (error) {
    return missing(error) ? "missing" : "unreadable";
  }
}

const note = (kind: Kind): string =>
  kind === "link" ? LINK : kind === "unreadable" ? UNREADABLE : "";

/** Claims or relationships; a link or an unlistable folder counts as some. */
async function holdsOthers(data: string): Promise<boolean> {
  for (const folder of ["claims", "relationships"]) {
    const path = join(data, folder);
    try {
      if ((await lstat(path)).isSymbolicLink()) return true;
      const names = await readdir(path);
      if (names.some((name) => !name.startsWith("."))) return true;
    } catch (error) {
      if (!missing(error)) return true;
    }
  }
  return false;
}

/** Compares the two folders. Without `contents` only names are compared (ids in
 * `planning.json`), so `different` then holds moved records only. */
export async function surveyBothFolders(
  root: string,
  contents: boolean,
): Promise<BothFolders> {
  const oldData = join(root, LEGACY_DATA_DIRECTORY);
  const newData = join(root, NEW_DATA_DIRECTORY);
  const found: Found = {
    onlyInOld: [],
    different: [],
    unread: [],
    unusable: [],
  };
  const { onlyInOld, different, unread, unusable } = found;
  if ((await kindOf(oldData)) === "link") {
    unread.push(`${LEGACY_DATA_DIRECTORY}${LINK}`);
    return { ...found, uncompared: false, wholeFile: false };
  }
  const [old, next] = await Promise.all([
    recordFiles(oldData),
    recordFiles(newData),
  ]);
  const byName = new Map<string, string[]>();
  for (const path of next.keys()) {
    const name = posix.basename(path);
    byName.set(name, [...(byName.get(name) ?? []), path]);
  }

  // Which new record answers to a name; read only when one is asked for.
  let owners: Map<string, string> | undefined;
  const ownerOf = async (names: readonly string[]) => {
    if (owners === undefined) {
      owners = new Map();
      for (const [path, kind] of next)
        if (kind === "file")
          for (const name of claims(await jsonObject(join(newData, path))))
            owners.set(name, path);
    }
    return names.map((name) => owners?.get(name)).find(Boolean);
  };

  for (const [path, kind] of old) {
    // A folder that is a link or can't be opened.
    if (!path.endsWith(".json") && kind !== "file") {
      unread.push(`${path}${kind === "link" ? LINK : UNLISTABLE}`);
      continue;
    }
    const oldFile = join(oldData, path);
    const newFile = join(newData, path);
    // lstat, not the list: a disk that ignores case has this place taken.
    const there = await kindOf(newFile);
    const family = FAMILIES.find((places) =>
      places.some((place) => path.startsWith(place)),
    );
    if (there === "missing") {
      let other = family
        ? byName
            .get(posix.basename(path))
            ?.find((candidate) =>
              family.some((place) => candidate.startsWith(place)),
            )
        : undefined;
      const record =
        contents && kind === "file" ? await jsonObject(oldFile) : null;
      if (!other && family && record) other = await ownerOf(claims(record));
      if (other) different.push(`${path} (new: ${other})`);
      else if (contents && (kind !== "file" || !record))
        unusable.push(
          `${path}${(note(kind) || UNREADABLE).slice(0, -1)}${NO_VERSION}`,
        );
      else onlyInOld.push(path);
      continue;
    }
    if (!contents) continue;
    if (kind !== "file" || there !== "file") {
      different.push(`${path}${note(kind === "file" ? there : kind)}`);
      continue;
    }
    // What `migrate` itself rewrites is not a difference.
    const rewritten = await jsonObject(oldFile, (text) =>
      rewriteSchemaPaths(text, {
        root,
        from: dirname(oldFile),
        to: dirname(newFile),
      }),
    );
    const current = await jsonObject(newFile);
    if (!rewritten || !current) different.push(`${path}${UNREADABLE}`);
    else if (!isDeepStrictEqual(rewritten, current)) different.push(path);
  }
  // A link in the new folder can lead into the old one.
  if (contents)
    for (const [path, kind] of next)
      if (kind === "link" && !old.has(path))
        different.push(`${NEW_DATA_DIRECTORY}/${path}${LINK}`);

  const wholeFile = await comparePlanning(root, contents, found);
  const uncompared = await holdsOthers(oldData);
  for (const list of [onlyInOld, different, unread, unusable]) list.sort();
  return { ...found, uncompared, wholeFile };
}

async function comparePlanning(
  root: string,
  contents: boolean,
  found: Found,
): Promise<boolean> {
  const oldFile = join(root, LEGACY_DATA_DIRECTORY, PLANNING);
  const newFile = join(root, NEW_DATA_DIRECTORY, PLANNING);
  const oldKind = await kindOf(oldFile);
  if (oldKind === "missing") return false;
  const old = await jsonObject(oldFile);
  const newKind = await kindOf(newFile);
  if (!old) {
    const why = note(oldKind) || UNREADABLE;
    if (newKind === "missing")
      found.unusable.push(`${PLANNING}${why.slice(0, -1)}${NO_VERSION}`);
    else found.unread.push(`${PLANNING}${why}`);
    return false;
  }
  const next = newKind === "missing" ? {} : await jsonObject(newFile);
  if (!next) {
    found.unread.push(`${NEW_DATA_DIRECTORY}/${PLANNING}${UNREADABLE}`);
    return false;
  }
  for (const [list, noun] of [
    ["milestones", "milestone"],
    ["decisions", "decision"],
  ] as const) {
    const entries = (file: Json): readonly unknown[] => {
      const value = file[list] ?? [];
      if (Array.isArray(value)) return value;
      found.unread.push(`${list} in ${PLANNING}${UNREADABLE}`);
      return [];
    };
    const idOf = (entry: unknown) =>
      shownId((entry as Json | null)?.id, PLANNING_ID_FORM);
    const current = new Map(entries(next).map((e) => [idOf(e), e]));
    for (const entry of entries(old)) {
      const id = idOf(entry);
      if (id === null)
        found.different.push(`a ${noun} without a valid id in ${PLANNING}`);
      else if (!current.has(id))
        found.onlyInOld.push(`${noun} ${id} in ${PLANNING}`);
      else if (contents && !isDeepStrictEqual(entry, current.get(id)))
        found.different.push(`${noun} ${id} in ${PLANNING}`);
    }
  }
  return newKind === "missing";
}

/** At most five names, then the rest by count. */
function capped(names: readonly string[]): string {
  const shown = names.slice(0, 5).map(printable).join(", ");
  return names.length > 5 ? `${shown}, and ${names.length - 5} more` : shown;
}

const BOTH_EXIST = `both ${LEGACY_DATA_DIRECTORY}/ and ${NEW_DATA_DIRECTORY}/ exist`;
const OLD_COPY = `${LEGACY_DATA_DIRECTORY}-old`;
const UNCOMPARED = ` Claims and relationships in ${LEGACY_DATA_DIRECTORY}/ were not compared.`;

/** How to bring over what was found, step by step. */
function hintFor(found: BothFolders): string {
  const { wholeFile, different, unusable, unread } = found;
  const entries = wholeFile
    ? `. ${NEW_DATA_DIRECTORY}/ has no ${PLANNING}: copy the whole file ${LEGACY_DATA_DIRECTORY}/${PLANNING} there`
    : ` (a milestone or decision: add its entry to the same list in ${NEW_DATA_DIRECTORY}/${PLANNING})`;
  // Never "keep the new version" when all that is listed has none.
  const compare =
    different.length > 0 || unusable.length === 0
      ? ` compare those that are in both; keep the ${NEW_DATA_DIRECTORY}/ version unless you changed the old one on purpose.`
      : "";
  const noVersion =
    unusable.length > 0
      ? ` a file marked "no ${NEW_DATA_DIRECTORY}/ version" is the only one: remove nothing; repair it, or follow the link yourself, and put it in ${NEW_DATA_DIRECTORY}/.`
      : "";
  const look =
    unread.length > 0
      ? "first make what was not looked into readable, or follow the link yourself, and run this command again. then "
      : "";
  return `${look}by hand: 1. copy the records that are only in ${LEGACY_DATA_DIRECTORY}/ to the same place in ${NEW_DATA_DIRECTORY}/; don't replace a file that is already there${entries}. 2.${compare}${noVersion} 3. run \`${COMMAND_NAME} doctor\`: until ${LEGACY_DATA_DIRECTORY}/ is gone it checks ${NEW_DATA_DIRECTORY}/ only (broken records, one id twice, missing dependencies). 4. rename ${LEGACY_DATA_DIRECTORY}/ to ${OLD_COPY}. 5. where two different records have one id: create a new task with \`${COMMAND_NAME} task create\` and take over what you need from the old file; the old file stays in ${OLD_COPY} (for a draft, question, milestone or decision: \`draft create\`, \`question ask\`, \`milestone create\`, \`decision create\`). check the records that name that id, which now means the record in ${NEW_DATA_DIRECTORY}/. delete ${OLD_COPY} only when everything works. settings and other files that are not records were not compared.`;
}

/** The refusal of a write and of `migrate`; `will` says what is not done. */
export async function bothFoldersRefusal(root: string, will: string) {
  const found = await surveyBothFolders(root, true);
  const { onlyInOld, unusable, unread, uncompared } = found;
  const listed = (label: string, names: readonly string[]) =>
    names.length > 0 ? `${label} (${names.length}): ${capped(names)}` : "";
  const facts = [
    `${BOTH_EXIST}, so ${will}`,
    onlyInOld.length + unusable.length === 0
      ? unread.length === 0 &&
        `no record was found only in ${LEGACY_DATA_DIRECTORY}/`
      : listed(`only in ${LEGACY_DATA_DIRECTORY}/`, onlyInOld),
    listed(`only in ${LEGACY_DATA_DIRECTORY}/ and not usable`, unusable),
    listed("different in both", found.different),
    unread.length > 0
      ? `${listed("not looked into", unread)}; remove nothing`
      : "",
    `nothing is written until ${LEGACY_DATA_DIRECTORY}/ is gone from its place.`,
  ].filter(Boolean);
  const different = [...found.different, ...unusable, ...unread].sort();
  return {
    message: `${facts.join("; ")}${uncompared ? UNCOMPARED : ""}`,
    hint: hintFor(found),
    input: { reason: "both_folders", onlyInOld, different },
  };
}

/** What a read says: the stderr line and the `bothFolders` key. */
export async function bothFoldersNotice(root: string) {
  const found = await surveyBothFolders(root, false);
  const { onlyInOld, uncompared } = found;
  const count = onlyInOld.length;
  const unread = [...found.unread, ...found.unusable].sort();
  const unlisted = unread.map((entry) =>
    entry.replace(/^\w+ in | \([^()]*\)$/gu, ""),
  );
  let rest: string;
  if (unread.length > 0) {
    const known =
      count > 0
        ? `; known to be only in ${LEGACY_DATA_DIRECTORY}/: ${capped(onlyInOld)}`
        : "";
    rest = `; not looked into: ${capped(unread)}${known}; remove nothing.`;
  } else if (count === 0) {
    rest = `; no record is only in ${LEGACY_DATA_DIRECTORY}/; contents and links were not compared, so remove nothing because of this.`;
  } else {
    const [noun, merge] =
      count === 1 ? ["record is", "Merge it"] : ["records are", "Merge them"];
    rest = `. ${count} ${noun} only in ${LEGACY_DATA_DIRECTORY}/ and ${count === 1 ? "is" : "are"} not used: ${capped(onlyInOld)}. ${merge} by hand. Contents and links were not compared, so remove nothing because of this.`;
  }
  return {
    line: `warning: ${BOTH_EXIST}; reading ${NEW_DATA_DIRECTORY}/ only${rest}${uncompared ? UNCOMPARED : ""}`,
    key: { count, onlyInOld, ...(unlisted.length > 0 && { unlisted }) },
  };
}

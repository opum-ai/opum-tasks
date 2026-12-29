import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  newerMarks,
  newerMarksInText,
  noteOrigin,
  originOf,
  PLANNING_ID_FORM,
  type RecordProblem,
  shownId,
  shownRecordPath,
  withoutByteOrderMark,
} from "../domain/records.ts";
import { QUEST_VERSION } from "./version.ts";

export {
  assertNoneNewer,
  RecordNewerError,
  type RecordProblem,
} from "../domain/records.ts";

/** OTSK-742: an entry without an id is told apart by its place in its list. */
function placeOf(entry: RecordProblem): string | undefined {
  return entry.id === null ? originOf(entry).entry : undefined;
}

/** The sentence every refusal and batch item shows (OTSK-740). `done` null
 * says nothing of what was written, as a read does. */
export function newerRecordMessage(
  records: readonly RecordProblem[],
  done: string | null = "Nothing was written",
): string {
  // OTSK-742: only a whole-number schemaVersion is shown.
  const named = records
    .map((entry) => {
      const { version } = originOf(entry);
      const place = placeOf(entry);
      const mark =
        version === undefined
          ? `a ${entry.field} value`
          : `${entry.field} ${version}`;
      return `${entry.file}${place === undefined ? "" : `: ${place}`} has ${mark}`;
    })
    .join("; ");
  return `${named}, which Opum Tasks ${QUEST_VERSION} does not know.${done === null ? "" : ` ${done}.`}`;
}

export function newerRecordHint(records: readonly RecordProblem[]): string {
  return `Update Opum Tasks (npm install -g @opum-ai/tasks@latest) and retry. Reading still works.${
    records.some((entry) => entry.field === "$schema")
      ? " If you added $schema yourself, remove it."
      : ""
  }`;
}

const RECORD_FOLDERS = [
  "tasks",
  "completed",
  "archive/tasks",
  "drafts",
  "archive/drafts",
  "questions",
] as const;

async function textOf(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR")
      return undefined;
    throw error;
  }
}

/**
 * `doctor`'s issues for newer records: one per record, and one per
 * configuration file.
 */
export function newerDoctorIssues(
  records: readonly RecordProblem[],
  configuration: readonly RecordProblem[],
) {
  const issue = <Code extends "record_newer" | "workspace_newer">(
    code: Code,
    entry: RecordProblem,
  ) => ({
    code,
    file: entry.file,
    ...(code === "record_newer" ? { id: entry.id } : {}),
    field: entry.field,
    value: entry.value,
    ...(placeOf(entry) === undefined
      ? {}
      : { problem: `${placeOf(entry)}: ${entry.problem}` }),
    hint: newerRecordHint([entry]),
  });
  const seen = new Set<string>();
  return [
    ...records
      .filter((entry) => {
        const key = JSON.stringify([
          entry.file,
          entry.id,
          originOf(entry).entry,
        ]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((entry) => issue("record_newer", entry)),
    ...configuration.map((entry) => issue("workspace_newer", entry)),
  ];
}

/**
 * Every newer mark in a data directory: each file of the record folders and
 * `planning.json`, itself and entry by entry. A file that is only broken is not
 * reported here. Reads only.
 */
export async function newerRecordsIn(
  root: string,
  dataDirectory: string,
): Promise<RecordProblem[]> {
  const found: RecordProblem[] = [];
  for (const folder of RECORD_FOLDERS) {
    const directory = join(root, dataDirectory, folder);
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const path = join(directory, name);
      const text = await textOf(path);
      if (text === undefined) continue;
      found.push(
        ...newerMarksInText(
          text,
          shownRecordPath(path),
          name.startsWith(".") ? null : basename(name, ".json"),
        ),
      );
    }
  }
  const planning = join(root, dataDirectory, "planning.json");
  const text = await textOf(planning);
  if (text === undefined) return found;
  let raw: unknown;
  try {
    raw = JSON.parse(withoutByteOrderMark(text));
  } catch {
    return found;
  }
  const file = shownRecordPath(planning);
  found.push(...newerMarks(raw, file, null));
  for (const list of ["milestones", "decisions"]) {
    const entries = (raw as Record<string, unknown> | null)?.[list];
    if (!Array.isArray(entries)) continue;
    for (const [position, entry] of entries.entries()) {
      const id = (entry as { id?: unknown } | null)?.id;
      const marks = newerMarks(entry, file, shownId(id, PLANNING_ID_FORM));
      for (const mark of marks)
        noteOrigin(mark, { entry: `${list}[${position}]` });
      found.push(...marks);
    }
  }
  return found;
}

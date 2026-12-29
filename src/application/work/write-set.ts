import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  assertNoneNewer,
  newerMarksInText,
  RecordValidationError,
  shownRecordPath,
} from "../../domain/records.ts";
import { acquireWriteLock, releaseWriteLock } from "../../ports/write-lock.ts";

/**
 * One write over task and question files that happens whole or not at all
 * (ODOC-734). The journal holds every file with what was there before, so a
 * stop between two files is finished by the next write of this version. Older
 * versions ignore it.
 *
 * Locks are always taken in the order tasks, questions.
 */
export const WORK_JOURNAL = ".work.journal.json";
const LOCK_WAIT_MS = 2000;
const TARGET = /^(?:tasks\/[^./\\][^/\\]*|questions\/Q-[1-9][0-9]*)\.json$/u;

export interface PlannedWrite {
  /** Under the data directory, with `/`. */
  readonly path: string;
  /** The hash of what was there, `null` for a new file. */
  readonly before: string | null;
  readonly content: string;
}

export interface WorkWrite {
  /** The question the tasks start to wait for, and when. */
  readonly question: string;
  readonly at: string;
  /** In the order they are written; the question comes last. */
  readonly writes: readonly PlannedWrite[];
}

/** A seam so a test can stop a write at any file. */
export type WriteFileStep = (path: string, content: string) => Promise<void>;

export const writeWhole: WriteFileStep = async (path, content) => {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, "utf8");
  await rename(temporary, path);
};

export function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

const notices: string[] = [];

/** What a settled journal dropped, for the command's stderr. */
export function takeWorkNotices(): readonly string[] {
  return notices.splice(0);
}

async function textAt(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Writes the journal, then the files, then removes the journal. The caller
 * holds both locks. */
export async function writeAll(
  directory: string,
  work: WorkWrite,
  step: WriteFileStep = writeWhole,
): Promise<void> {
  const journal = join(directory, WORK_JOURNAL);
  await step(journal, `${JSON.stringify({ schemaVersion: 1, ...work })}\n`);
  for (const write of work.writes)
    await step(join(directory, write.path), write.content);
  await rm(journal, { force: true });
}

function parsedJournal(text: string): WorkWrite {
  let value: Partial<WorkWrite> & { readonly schemaVersion?: unknown } = {};
  try {
    value = JSON.parse(text) ?? {};
  } catch {
    // Refused below.
  }
  if (
    value.schemaVersion !== 1 ||
    typeof value.question !== "string" ||
    typeof value.at !== "string" ||
    !Array.isArray(value.writes) ||
    !value.writes.every(
      (write) =>
        typeof write?.path === "string" &&
        TARGET.test(write.path) &&
        typeof write.content === "string" &&
        (write.before === null || typeof write.before === "string"),
    )
  )
    throw new RecordValidationError(
      `Invalid work journal ${WORK_JOURNAL}. Nothing was written.`,
    );
  return value as WorkWrite;
}

/** True when a task already holds the block this write adds: an edit made
 * after it has nothing to lose, as nothing more is written there. */
function holdsBlock(text: string, work: WorkWrite): boolean {
  try {
    const { blockers } = JSON.parse(text) as {
      blockers?: { kind?: string; blockId?: string; at?: string }[];
    };
    return !!blockers?.some(
      (event) =>
        event.kind === "opened" &&
        event.blockId === work.question &&
        event.at === work.at,
    );
  } catch {
    return false;
  }
}

async function finish(directory: string, step: WriteFileStep): Promise<void> {
  const journal = join(directory, WORK_JOURNAL);
  const text = await textAt(journal);
  if (text === null) return;
  const work = parsedJournal(text);
  const pending: PlannedWrite[] = [];
  const changed: string[] = [];
  for (const write of work.writes) {
    const path = join(directory, write.path);
    const current = await textAt(path);
    const shown = shownRecordPath(path);
    // A newer version's file or journal is kept for that version.
    assertNoneNewer([
      ...newerMarksInText(write.content, shown, null),
      ...(current === null ? [] : newerMarksInText(current, shown, null)),
    ]);
    if (current === write.content) continue;
    if ((current === null ? null : contentHash(current)) === write.before)
      pending.push(write);
    else if (current === null || !holdsBlock(current, work))
      changed.push(write.path);
  }
  if (changed.length === 0)
    for (const write of pending)
      await step(join(directory, write.path), write.content);
  else
    notices.push(
      `Warning: an unfinished write for question ${work.question} was dropped, because ${changed.join(", ")} changed since. Run \`doctor\` to find a task that waits for a question that doesn't exist.`,
    );
  await rm(journal, { force: true });
}

async function locked<T>(
  path: string,
  operation: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true });
  await acquireWriteLock(path, LOCK_WAIT_MS);
  try {
    return await operation();
  } finally {
    await releaseWriteLock(path);
  }
}

/**
 * Finishes or drops what a dead command left. Every write calls it before it
 * reads; `tasksLocked` says the caller holds the task lock already. The caller
 * never holds the question lock.
 */
export async function settleWorkJournal(
  directory: string,
  options: {
    readonly tasksLocked?: boolean;
    readonly step?: WriteFileStep;
  } = {},
): Promise<void> {
  if ((await textAt(join(directory, WORK_JOURNAL))) === null) return;
  const withQuestions = () =>
    locked(join(directory, "questions", ".write.lock"), () =>
      finish(directory, options.step ?? writeWhole),
    );
  if (options.tasksLocked) await withQuestions();
  else await locked(join(directory, "tasks", ".write.lock"), withQuestions);
}

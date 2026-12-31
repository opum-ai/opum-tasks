import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { COMMAND_NAME } from "../../domain/command-name.ts";
import {
  assertNoneNewer,
  newerMarksInText,
  type RecordProblem,
  RecordValidationError,
  shownRecordPath,
} from "../../domain/records.ts";
import {
  isQuestionId,
  type Question,
  questionRecord,
} from "../../domain/questions/questions.ts";
import {
  activeBlockers,
  type TaskState,
  taskState,
} from "../../domain/tasks/tasks.ts";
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
const TARGET =
  /^(?:tasks\/[A-Za-z][A-Za-z0-9]*-[1-9][0-9]*|questions\/Q-[1-9][0-9]*)\.json$/u;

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

/** Whether the path is a link; a missing path is not. */
async function isLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

function linkedFolder(journal: string, folder: string): RecordValidationError {
  return new RecordValidationError(
    `invalid_work_journal: ${shownRecordPath(journal)} can't be written, because the ${folder} folder in the data directory is a link to another folder, not the project's own. Nothing was written. Make ${folder} the data directory's own folder again, or move ${shownRecordPath(journal)} away, then retry.`,
  );
}

/**
 * The folders a write set reaches must be the data directory's own: a link
 * would take the write outside the project. A missing folder is fine, and the
 * data directory itself may lie below a link, so real paths are compared with
 * real paths.
 */
async function assertOwnFolders(
  directory: string,
  journal: string,
): Promise<void> {
  const realDirectory = await realpath(directory);
  for (const name of ["tasks", "questions"] as const) {
    const folder = join(directory, name);
    let real: string;
    try {
      real = await realpath(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // Missing is fine; a link to nowhere is not the project's own.
        if (await isLink(folder)) throw linkedFolder(journal, name);
        continue;
      }
      throw error;
    }
    if (real !== join(realDirectory, name)) throw linkedFolder(journal, name);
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
  // A linked folder would take the write outside the project, and a cut-off
  // write into it could never be finished.
  await assertOwnFolders(directory, journal);
  await step(journal, `${JSON.stringify({ schemaVersion: 1, ...work })}\n`);
  try {
    for (const write of work.writes)
      await step(join(directory, write.path), write.content);
  } catch (error) {
    throw new RecordValidationError(
      `work_unfinished: ${error instanceof Error ? error.message : String(error)}. Question ${work.question} is only partly written; the next command that writes finishes it. Don't ask it again.`,
    );
  }
  await rm(journal, { force: true });
}

/** The question a cut-off write is about: `null` without a journal, "" when
 * this version can't read it. */
export async function unfinishedQuestion(
  directory: string,
): Promise<string | null> {
  const journal = join(directory, WORK_JOURNAL);
  let text: string | null;
  try {
    text = await readFile(journal, "utf8");
  } catch (error) {
    // A journal that can't be opened is one no write can finish: doctor
    // reports the journal, not the read error.
    text = (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "";
  }
  if (text === "") return "";
  if (text === null) return null;
  try {
    const { work, newer } = await checkedWork(directory, text);
    return newer.length === 0 ? work.question : "";
  } catch {
    return "";
  }
}

function invalidJournal(path: string): RecordValidationError {
  return new RecordValidationError(
    `invalid_work_journal: ${shownRecordPath(path)} isn't a journal this version can finish. Nothing was written. Update Opum Tasks if a newer version wrote it; otherwise move the file away.`,
  );
}

/** A stored file the journal names that can't be read: the refusal names the
 * file, and a permission refusal is kept as the denied one. */
function unreadableJournalFile(
  journal: string,
  path: string,
): RecordValidationError {
  return new RecordValidationError(
    `invalid_work_journal: ${shownRecordPath(journal)} can't be finished, because ${shownRecordPath(path)} can't be read. Nothing was written. Move ${shownRecordPath(journal)} away, then retry.`,
  );
}

/** The journal's text: `null` without a journal. One that exists but can't be
 * opened is the invalid_work_journal refusal, except a permission refusal,
 * which keeps the denied refusal that names the file. */
async function journalText(journal: string): Promise<string | null> {
  try {
    return await readFile(journal, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "EACCES" || code === "EPERM") throw error;
    throw invalidJournal(journal);
  }
}

/** The record id a write's content carries, when the write names its own
 * file: a task in `tasks/`, or the work's own question in `questions/`.
 * Anything else is no journal this program wrote. */
function itsRecordId(write: PlannedWrite, work: WorkWrite): string | null {
  try {
    const value = JSON.parse(write.content);
    const id = write.path.startsWith("tasks/")
      ? taskState(value as TaskState).id
      : questionRecord(value as Question).id;
    return write.path.endsWith(`/${id}.json`) &&
      (write.path.startsWith("tasks/") || id === work.question)
      ? id
      : null;
  } catch {
    return null;
  }
}

function parsedJournal(text: string, path: string): WorkWrite {
  let value: Partial<WorkWrite> & { readonly schemaVersion?: unknown } = {};
  try {
    value = JSON.parse(text) ?? {};
  } catch {
    // Refused below.
  }
  if (
    value.schemaVersion !== 1 ||
    typeof value.question !== "string" ||
    !isQuestionId(value.question) ||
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
    throw invalidJournal(path);
  return value as WorkWrite;
}

/** The one check of a journal before a write finishes it and before doctor
 * reports it: only a write set `askAndBlock` of this program could have
 * written, and only into the data directory's own folders. Throws the
 * invalid_work_journal refusal; the newer marks of the planned contents and
 * of the stored files are for the caller to refuse (a write) or report
 * (doctor). */
async function checkedWork(
  directory: string,
  text: string,
): Promise<{
  readonly work: WorkWrite;
  /** Each write's file as it is on disk now, in the writes' order. */
  readonly current: readonly (string | null)[];
  /** Newer marks: the planned contents are named by the journal, the stored
   * files by themselves. */
  readonly newer: readonly RecordProblem[];
}> {
  const journal = join(directory, WORK_JOURNAL);
  const work = parsedJournal(text, journal);
  await assertOwnFolders(directory, journal);
  // The exact form `askAndBlock` writes: the tasks first, each with the hash
  // of what was there, then exactly one question, with none.
  const last = work.writes.length - 1;
  if (
    last < 0 ||
    work.writes[last].before !== null ||
    !work.writes[last].path.startsWith("questions/")
  )
    throw invalidJournal(journal);
  const seen = new Set<string>();
  const current: (string | null)[] = [];
  const newer: RecordProblem[] = [];
  for (const [index, write] of work.writes.entries()) {
    const isQuestion = index === last;
    if (
      seen.has(write.path) ||
      write.path.startsWith("questions/") !== isQuestion
    )
      throw invalidJournal(journal);
    seen.add(write.path);
    if (!isQuestion && write.before === null) throw invalidJournal(journal);
    const id = itsRecordId(write, work);
    if (id === null) throw invalidJournal(journal);
    const path = join(directory, write.path);
    let stored: string | null;
    try {
      stored = await textAt(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") throw error;
      throw unreadableJournalFile(journal, path);
    }
    current.push(stored);
    newer.push(
      ...newerMarksInText(write.content, shownRecordPath(journal), null),
    );
    if (stored !== null)
      newer.push(...newerMarksInText(stored, shownRecordPath(path), null));
  }
  return { work, current, newer };
}

/** True when the stored task still holds the block this write adds, actively:
 * a block cleared since no longer waits. */
function holdsBlock(text: string, work: WorkWrite): boolean {
  try {
    return activeBlockers(
      taskState(JSON.parse(text) as TaskState).blockers,
    ).some(
      (event) =>
        event.kind === "opened" &&
        event.blockId === work.question &&
        event.at === work.at,
    );
  } catch {
    return false;
  }
}

/** True when the question file is the one this operation wrote, even if its
 * status changed since. */
function questionWasWritten(text: string | null, work: WorkWrite): boolean {
  if (text === null) return false;
  try {
    const record = questionRecord(JSON.parse(text) as Question);
    return record.id === work.question && record.createdAt === work.at;
  } catch {
    return false;
  }
}

/** The stored task text without the one block this operation opened, keeping
 * every other field and every other change in the task. */
function withoutThisBlock(text: string, work: WorkWrite): string | null {
  const raw = JSON.parse(text) as unknown;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.blockers)) return null;
  const blockers = record.blockers.filter((event) => {
    if (event === null || typeof event !== "object") return true;
    const found = event as Record<string, unknown>;
    return !(
      found.kind === "opened" &&
      found.blockId === work.question &&
      found.at === work.at
    );
  });
  return `${JSON.stringify({ ...record, blockers })}\n`;
}

async function finish(directory: string, step: WriteFileStep): Promise<void> {
  const journal = join(directory, WORK_JOURNAL);
  const text = await journalText(journal);
  if (text === null) return;
  const { work, current, newer } = await checkedWork(directory, text);
  // A newer version's planned file or stored file is kept for that version.
  assertNoneNewer(newer);
  const pending: PlannedWrite[] = [];
  const changed: string[] = [];
  const last = work.writes.length - 1;
  const taskWrites = work.writes.slice(0, last);
  const questionWrite = work.writes[last] as PlannedWrite;
  const storedQuestion = current[last] ?? null;
  const questionWritten = questionWasWritten(storedQuestion, work);
  for (const [index, write] of taskWrites.entries()) {
    const stored = current[index] ?? null;
    const holds = stored !== null && holdsBlock(stored, work);
    if (stored === write.content) continue;
    if ((stored === null ? null : contentHash(stored)) === write.before)
      pending.push(write);
    else if (!holds) changed.push(write.path);
  }
  if (!questionWritten) {
    if (storedQuestion === questionWrite.content) {
      // The content itself names this question and its time.
    } else if (
      (storedQuestion === null ? null : contentHash(storedQuestion)) ===
      questionWrite.before
    )
      pending.push(questionWrite);
    else changed.push(questionWrite.path);
  }
  if (changed.length === 0) {
    for (const write of pending)
      await step(join(directory, write.path), write.content);
    notices.push(
      `Notice: question ${work.question} was finished now; the command that asked it had been cut off. Don't ask it again.`,
    );
  } else if (questionWritten) {
    const notWaiting = taskWrites.flatMap((write, index) => {
      const stored = current[index] ?? null;
      return stored !== null && holdsBlock(stored, work)
        ? []
        : [write.path.slice("tasks/".length, -".json".length)];
    });
    notices.push(
      `Warning: an unfinished write for question ${work.question} was dropped, because ${changed.join(", ")} changed since. The question ${work.question} was asked.${notWaiting.map((id) => ` ${id} doesn't wait for it yet: run \`${COMMAND_NAME} task block ${id} --question ${work.question} --reason <text> --actor <name> --actor-kind human\`.`).join("")}`,
    );
  } else {
    const failed: string[] = [];
    for (const [index, write] of taskWrites.entries()) {
      const stored = current[index] ?? null;
      if (stored === null || !holdsBlock(stored, work)) continue;
      const id = write.path.slice("tasks/".length, -".json".length);
      try {
        const next = withoutThisBlock(stored, work);
        if (next === null) throw new Error("not a task record");
        await step(join(directory, write.path), next);
      } catch {
        failed.push(id);
      }
    }
    notices.push(
      `Warning: an unfinished write for question ${work.question} was dropped, because ${changed.join(", ")} changed since. Question ${work.question} was not asked;${failed.length === 0 ? " no task waits for it;" : ""} if you haven't asked it again already, ask it again.${failed.map((id) => ` ${id} waits for ${work.question} already: run \`${COMMAND_NAME} task unblock ${id} --question ${work.question} --reason <text> --actor <name> --actor-kind human\`.`).join("")}`,
    );
  }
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
  if ((await journalText(join(directory, WORK_JOURNAL))) === null) return;
  // Before the locks: a bad folder gets its own refusal, never a lock outside.
  await assertOwnFolders(directory, join(directory, WORK_JOURNAL));
  const withQuestions = () =>
    locked(join(directory, "questions", ".write.lock"), () =>
      finish(directory, options.step ?? writeWhole),
    );
  if (options.tasksLocked) await withQuestions();
  else await locked(join(directory, "tasks", ".write.lock"), withQuestions);
}

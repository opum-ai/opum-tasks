import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type Question,
  questionRecord,
  questionRecordSchema,
} from "../../domain/questions/questions.ts";
import { LEGACY_DATA_DIRECTORY } from "../../domain/data-directory.ts";
import {
  assertNoneNewer,
  newerMarksInText,
  RecordValidationError,
  shownRecordPath,
} from "../../domain/records.ts";
import type {
  QuestionRepository,
  QuestionTransaction,
} from "../../ports/questions.ts";
import { acquireWriteLock, releaseWriteLock } from "../../ports/write-lock.ts";
import {
  decodeAuthoredRecord,
  encodeAuthoredRecord,
} from "../records/codec.ts";

const QUESTION_FILE = /^Q-[1-9][0-9]*\.json$/;
const LOCK_WAIT_MS = 2000;

function sequence(id: string): number {
  return Number(id.slice("Q-".length));
}

/**
 * One JSON file per question under `<root>/.quest/questions/`, matching the
 * record path opum-doc's design fixes (`Q-N.json`). Decoding is strict (the
 * shared `codec`), each write is atomic (a temp file, then `rename`), and
 * `transact` holds the store's inter-process lock across the read and the
 * write, the same mkdir-based lock the task store uses
 * (`local-task-repository.ts`). That lock is what makes allocation and the
 * read-modify-write safe: two concurrent asks cannot both mint `Q-N` (the
 * loser reports a question conflict, exit 5), and a concurrent answer or
 * withdraw cannot lose a write -- the loser never overwrites: it reports
 * `question_not_open` (exit 6) when the record already moved, or a busy-lock
 * `WriteLockHeldError` (exit 5) when the lock wait expires.
 */
export class LocalQuestionRepository implements QuestionRepository {
  constructor(
    private readonly root: string,
    /** OTSK-601: the active data directory (DEC-305 (11)). */
    private readonly dataDirectory: string = LEGACY_DATA_DIRECTORY,
  ) {}

  private directory(): string {
    return join(this.root, this.dataDirectory, "questions");
  }

  private lockPath(): string {
    return join(this.directory(), ".write.lock");
  }

  async readAll(): Promise<readonly Question[]> {
    let names: readonly string[];
    try {
      names = await readdir(this.directory());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new RecordValidationError("Invalid question storage.");
    }
    const records: Question[] = [];
    for (const name of names) {
      if (!QUESTION_FILE.test(name)) continue;
      // A read that fails (a vanished or unreadable file) is a storage error,
      // never a raw fs exception escaping the port.
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(join(this.directory(), name)));
      } catch {
        throw new RecordValidationError("Invalid question storage.");
      }
      const decoded = decodeAuthoredRecord(bytes, questionRecordSchema);
      records.push(questionRecord(decoded as Question));
    }
    return records.sort(
      (left, right) => sequence(left.id) - sequence(right.id),
    );
  }

  async assertWritable(id: string): Promise<void> {
    const target = join(this.directory(), `${id}.json`);
    // Only an id of the store's own names a file here.
    if (!QUESTION_FILE.test(`${id}.json`)) return;
    let text: string;
    try {
      text = await readFile(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new RecordValidationError("Invalid question storage.");
    }
    assertNoneNewer(newerMarksInText(text, shownRecordPath(target), id));
  }

  async transact<T>(
    operation: (
      records: readonly Question[],
    ) => Promise<QuestionTransaction<T>>,
  ): Promise<
    | { readonly kind: "success"; readonly value: T }
    | { readonly kind: "conflict" }
  > {
    await mkdir(this.directory(), { recursive: true });
    const lockPath = this.lockPath();
    await acquireWriteLock(lockPath, LOCK_WAIT_MS);
    try {
      const records = await this.readAll();
      const { write, value } = await operation(records);
      if (write !== undefined) await this.persist(write);
      return { kind: "success" as const, value };
    } finally {
      await releaseWriteLock(lockPath);
    }
  }

  private async persist(record: Question): Promise<void> {
    const validated = questionRecord(record);
    const target = join(this.directory(), `${validated.id}.json`);
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    await writeFile(
      temporary,
      encodeAuthoredRecord(validated, questionRecordSchema),
    );
    await rename(temporary, target);
  }
}

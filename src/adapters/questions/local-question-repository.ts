import {
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import {
  type Question,
  questionRecord,
  questionRecordSchema,
} from "../../domain/questions/questions.ts";
import { LEGACY_DATA_DIRECTORY } from "../../domain/data-directory.ts";
import { moveInstruction } from "../../domain/shell-quote.ts";
import { orderIds } from "../../domain/id-order.ts";
import {
  readStoredRecord,
  type StoredRecordKind,
  unopened,
} from "../../domain/record-problems.ts";
import {
  assertNoneNewer,
  newerMarksInText,
  type RecordProblem,
  type RecordSink,
  RecordValidationError,
  reportBroken,
  shownRecordPath,
} from "../../domain/records.ts";
import type {
  QuestionRepository,
  QuestionTransaction,
} from "../../ports/questions.ts";
import { acquireWriteLock, releaseWriteLock } from "../../ports/write-lock.ts";
import { encodeAuthoredRecord } from "../records/codec.ts";

const QUESTION_FILE = /^Q-[1-9][0-9]*\.json$/;
const LOCK_WAIT_MS = 2000;
const QUESTION_RECORD: StoredRecordKind<Question> = {
  schema: questionRecordSchema,
  check: questionRecord,
};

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
    /** OTSK-742: given only by a read command. It makes `readAll` partial, and
     * a repository that holds one writes nothing. */
    private readonly partial?: RecordSink,
  ) {}

  /** The newer marks the last read met, by the id a file holds: that file is
   * not always `<id>.json` (OTSK-742). */
  private readonly newerById = new Map<string, RecordProblem[]>();

  private directory(): string {
    return join(this.root, this.dataDirectory, "questions");
  }

  private lockPath(): string {
    return join(this.directory(), ".write.lock");
  }

  async readAll(
    sink: RecordSink | undefined = this.partial,
  ): Promise<readonly Question[]> {
    let names: readonly string[];
    try {
      names = await readdir(this.directory());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      if (!sink?.doctor)
        throw new RecordValidationError("Invalid question storage.");
      sink.add(unopened(this.directory(), null), true);
      return [];
    }
    const records: Question[] = [];
    const broken: RecordProblem[] = [];
    const filesById = new Map<string, string[]>();
    this.newerById.clear();
    for (const name of [...names].sort()) {
      if (!QUESTION_FILE.test(name)) continue;
      // A read that fails (a vanished or unreadable file) is a storage error,
      // never a raw fs exception escaping the port.
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(join(this.directory(), name)));
      } catch {
        if (!sink?.doctor)
          throw new RecordValidationError("Invalid question storage.");
        broken.push(
          unopened(
            join(this.directory(), name),
            name.slice(0, -".json".length),
          ),
        );
        continue;
      }
      const file = shownRecordPath(join(this.directory(), name));
      const id = name.slice(0, -".json".length);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        broken.push({
          file,
          id,
          field: null,
          value: null,
          problem: "is not valid UTF-8 text",
        });
        continue;
      }
      const record = readStoredRecord(
        { text },
        file,
        id,
        QUESTION_RECORD,
        broken,
        sink,
      );
      if (!record) continue;
      const marks = newerMarksInText(text, file, record.id);
      if (marks.length > 0) this.newerById.set(record.id, marks);
      if (sink?.doctor)
        filesById.set(record.id, [...(filesById.get(record.id) ?? []), file]);
      records.push(record);
    }
    reportBroken(broken, sink);
    if (sink?.doctor)
      for (const [id, files] of filesById)
        if (files.length > 1)
          sink.doctor.duplicate("question_duplicate_identity", id, files);
    return records.sort((left, right) => orderIds(left.id, right.id));
  }

  async assertWritable(id: string): Promise<void> {
    assertNoneNewer(this.newerById.get(id) ?? []);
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
    await this.assertTextHoldsId(text, target, id);
    assertNoneNewer(newerMarksInText(text, shownRecordPath(target), id));
  }

  private async assertTargetHoldsId(target: string, id: string): Promise<void> {
    let text: string;
    try {
      text = await readFile(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new RecordValidationError("Invalid question storage.");
    }
    await this.assertTextHoldsId(text, target, id);
  }

  private async assertTextHoldsId(
    text: string,
    target: string,
    id: string,
  ): Promise<void> {
    let stored: unknown;
    try {
      const parsed = JSON.parse(text) as unknown;
      stored =
        parsed !== null && typeof parsed === "object"
          ? (parsed as { readonly id?: unknown }).id
          : undefined;
    } catch {
      return;
    }
    if (typeof stored !== "string" || stored === id) return;
    const file = shownRecordPath(target);
    const safe =
      stored.length > 0 &&
      stored !== "." &&
      stored !== ".." &&
      basename(stored) === stored;
    if (!safe) {
      throw new RecordValidationError(
        `record_file_name_mismatch: ${file} holds ${stored}, not ${id}; nothing was written.\nFix the id in ${file} or rename the file to match the id it holds, then run the command again.`,
      );
    }
    const destination = join(dirname(target), `${stored}.json`);
    const destShown = shownRecordPath(destination);
    let free = false;
    try {
      await stat(destination);
    } catch (error) {
      free = (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    const next = free
      ? `Rename the file to ${stored}.json first, ${moveInstruction(resolve(target), resolve(destination))}`
      : `Compare both files first (${file} and ${destShown}); rename ${file} to ${stored}.json only if ${stored} is the record it should hold, then run the command again.`;
    throw new RecordValidationError(
      `record_file_name_mismatch: ${file} holds ${stored}, not ${id}; nothing was written.\n${next}`,
    );
  }

  async transact<T>(
    operation: (
      records: readonly Question[],
    ) => Promise<QuestionTransaction<T>>,
  ): Promise<
    | { readonly kind: "success"; readonly value: T }
    | { readonly kind: "conflict" }
  > {
    if (this.partial) throw new Error("partial_reader_cannot_write");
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

  plannedWrite(record: Question) {
    const validated = questionRecord(record);
    return {
      path: `questions/${validated.id}.json`,
      content: new TextDecoder().decode(
        encodeAuthoredRecord(validated, questionRecordSchema),
      ),
    };
  }

  private async persist(record: Question): Promise<void> {
    const { content } = this.plannedWrite(record);
    const target = join(this.directory(), `${record.id}.json`);
    await this.assertTargetHoldsId(target, record.id);
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    await writeFile(temporary, content);
    await rename(temporary, target);
  }
}

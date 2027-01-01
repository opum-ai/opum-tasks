import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { decision, milestone } from "../../domain/planning/planning.ts";
import { moveInstruction } from "../../domain/shell-quote.ts";
import {
  readStoredRecord,
  type StoredRecordKind,
  unreadableFile,
  unopened,
} from "../../domain/record-problems.ts";
import {
  assertNoneNewer,
  canonicalId,
  newerMarks,
  newerMarksInText,
  type RecordProblem,
  RecordConflictError,
  RecordNewerError,
  type RecordSink,
  RecordUnreadableError,
  RecordValidationError,
  reportBroken,
  shownId,
  shownRecordPath,
  TASK_FILES_WRITTEN,
} from "../../domain/records.ts";
import {
  type DraftLocation,
  type DraftState,
  draftId,
  draftSchema,
  draftState,
  type TaskLocation,
  type TaskState,
  taskSchema,
  taskState,
  validateMilestoneClosure,
} from "../../domain/tasks/tasks.ts";
import type {
  MigrationTransactionRepository,
  MigrationTransactionRequest,
} from "../../ports/backlog-import.ts";
import {
  backUpFile,
  type FileBackup,
  replaceFile,
  RestoreFailedError,
  restoreFiles,
} from "../../ports/files.ts";
import type { PlanningRepository } from "../../ports/planning.ts";
import {
  acquireWriteLock,
  releaseWriteLock,
  WriteLockHeldError,
} from "../../ports/write-lock.ts";
import type {
  LifecycleTaskRepository,
  LifecycleWriteRequest,
  TaskWriteRequest,
} from "./tasks.ts";
import { settleWorkJournal } from "../work/write-set.ts";

const LOCK_WAIT_MS = 500;

const TASK_RECORD: StoredRecordKind<TaskState> = {
  schema: taskSchema,
  check: taskState,
};
const DRAFT_RECORD: StoredRecordKind<DraftState> = {
  schema: draftSchema,
  check: draftState,
};

export { RestoreFailedError } from "../../ports/files.ts";

export interface DuplicateIdentityRecord {
  readonly id: string;
  readonly paths: readonly string[];
}

/**
 * QCLI-261: the snapshot builder's global duplicate-identity invariant used to
 * throw a bare `RecordConflictError` with no way for a caller (or a bug
 * reporter who did not cause the corruption) to learn which id collided or
 * where. Carries every colliding id and the exact file paths it was found
 * under, the same way `BacklogMigrationRefusedError` carries its collision
 * list, so the CLI's top-level classifier can surface it as a `hint`/`input`
 * instead of the bare message. Lives here rather than in `domain/records.ts`
 * because `cli` may import `application` but not `domain` directly
 * (scripts/check-layers.mjs) -- the same reason `BacklogMigrationRefusedError`
 * lives in its own application-layer module rather than domain.
 */
export class RecordDuplicateIdentityError extends RecordConflictError {
  constructor(
    message:
      | "task_lifecycle_duplicate_identity"
      | "draft_lifecycle_duplicate_identity",
    readonly duplicates: readonly DuplicateIdentityRecord[],
  ) {
    super(message);
  }
}

/** OTSK-751: the ids of the records in each folder, by the folder's path. */
type KnownIds = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Small repository-local storage used by the executable composition root.
 * It intentionally stores only validated public task records beneath .quest.
 */
export class LocalTaskRepository
  implements LifecycleTaskRepository, MigrationTransactionRepository
{
  constructor(
    private readonly directory: string,
    private readonly planningRepository?: PlanningRepository,
    /** OTSK-742: given only by a read command. It makes `readAll` partial, and
     * a repository that holds one writes nothing. */
    private readonly partial?: RecordSink,
  ) {}

  /** OTSK-742: a dead command's journal was settled, which wrote. */
  private settled = false;

  /** A refusal after that no longer says that nothing was written. */
  private surfaced(error: unknown): unknown {
    return this.settled &&
      (error instanceof RecordNewerError ||
        error instanceof RecordUnreadableError) &&
      error.done === "Nothing was written"
      ? error.after(
          "Apart from settling an interrupted command, nothing was written",
        )
      : error;
  }

  /** The read that follows a command's own write. */
  private async readAfterWrite() {
    try {
      return await this.readAll();
    } catch (error) {
      throw error instanceof RecordUnreadableError
        ? error.after(TASK_FILES_WRITTEN)
        : error;
    }
  }

  private assertStrict(): void {
    if (this.partial) throw new Error("partial_reader_cannot_write");
  }

  /**
   * OTSK-740: the newer marks of the stored files at these paths, as they are
   * on disk now. A file that is not there, or is only broken, has none.
   *
   * OTSK-751: `known` is what the caller read under the lock it still has. It
   * only saves the search for a file of another name, never the exact path.
   */
  private async newerAt(
    files: readonly { readonly path: string; readonly id: string }[],
    known?: KnownIds,
  ): Promise<RecordProblem[]> {
    const found: RecordProblem[] = [];
    for (const { path, id } of files) {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (known?.get(dirname(path))?.has(id) === false) continue;
        // A file of another name may hold the id: that is the one really read.
        const location = relative(this.root(), dirname(path));
        for (const other of await this.filesMatchingId(
          id,
          location as TaskLocation,
        )) {
          let held: string;
          try {
            held = await readFile(other, "utf8");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
          }
          found.push(...newerMarksInText(held, shownRecordPath(other), id));
        }
        continue;
      }
      found.push(...newerMarksInText(text, shownRecordPath(path), id));
    }
    return found;
  }

  private async assertTargetHoldsId(path: string, id: string): Promise<void> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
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
    const file = shownRecordPath(path);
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
    const destination = join(dirname(path), `${stored}.json`);
    const destShown = shownRecordPath(destination);
    let free = false;
    try {
      await stat(destination);
    } catch (error) {
      free = (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    const next = free
      ? `Rename the file to ${stored}.json first, ${moveInstruction(resolve(path), resolve(destination))}`
      : `Compare both files first (${file} and ${destShown}); rename ${file} to ${stored}.json only if ${stored} is the record it should hold, then run the command again.`;
    throw new RecordValidationError(
      `record_file_name_mismatch: ${file} holds ${stored}, not ${id}; nothing was written.\n${next}`,
    );
  }

  /**
   * OTSK-751: the ids each folder held at a complete, strict `readAll`. A
   * partial or broken read gives nothing. Good only until the first write, and
   * only while the lock that covered the read is held.
   */
  private knownIds(
    current: Awaited<ReturnType<LocalTaskRepository["readAll"]>>,
  ): KnownIds | undefined {
    if (current.revision === "" || current.brokenTasks) return undefined;
    // The five folders `snapshot` reads, empty ones included.
    const ids: Record<TaskLocation | DraftLocation, Set<string>> = {
      tasks: new Set(),
      completed: new Set(),
      "archive/tasks": new Set(),
      drafts: new Set(),
      "archive/drafts": new Set(),
    };
    for (const { task, location } of current.taskRecords)
      ids[location].add(task.id);
    for (const { draft, location } of current.drafts)
      ids[location].add(draft.id);
    return new Map(
      Object.entries(ids).map(([location, known]) => [
        // As `snapshot` and `pathFor` do, and spelled for this system.
        location === "tasks"
          ? join(this.directory)
          : join(this.root(), location),
        known,
      ]),
    );
  }

  /** A leftover journal's own records first, then the stored records it would
   * touch. Empty when there is no journal. */
  private async newerInJournal(): Promise<RecordProblem[]> {
    let text: string;
    try {
      text = await readFile(this.lifecycleJournalPath(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const journal = this.parsedJournal(text);
    const file = shownRecordPath(this.lifecycleJournalPath());
    // A journal of any other shape is for the validation below to refuse.
    const changes = journal as {
      taskChanges?: { task?: { id?: unknown } }[];
      draftChanges?: { draft?: { id?: unknown } }[];
    } | null;
    const listed = <T>(value: T[] | undefined): T[] =>
      Array.isArray(value) ? value : [];
    const contained = [
      ...listed(changes?.taskChanges).map((change) => change?.task),
      ...listed(changes?.draftChanges).map((change) => change?.draft),
    ].flatMap((record) => newerMarks(record, file, shownId(record?.id)));
    if (contained.length > 0) return contained;
    const request = this.journalRequest(journal);
    const { writes, removals } = this.journalTargets(request);
    return this.newerAt(
      [...writes, ...removals].map(({ key, id }) => ({
        path: join(this.root(), key),
        id,
      })),
    );
  }

  async hasJournal(): Promise<boolean> {
    return stat(this.lifecycleJournalPath()).then(
      () => true,
      () => false,
    );
  }

  async newerRecords(
    places: readonly {
      readonly id: string;
      readonly location: TaskLocation | DraftLocation;
    }[],
  ): Promise<readonly RecordProblem[]> {
    return [
      ...(await this.newerInJournal()),
      ...(await this.newerAt(
        places.map(({ id, location }) => ({
          path: join(this.root(), location, `${id}.json`),
          id,
        })),
      )),
    ];
  }

  /** Typed active-record persistence shared by single writes and sessions. */
  async writeActiveRecord(task: TaskState): Promise<void> {
    const destination = this.pathFor(task.id);
    assertNoneNewer(await this.newerAt([{ path: destination, id: task.id }]));
    await this.assertTargetHoldsId(destination, task.id);
    const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(task)}\n`, "utf8");
    await rename(temporary, destination);
  }

  /**
   * Typed retained-location persistence for the batch session (QCLI-243):
   * the batch's own lock is the same `.write.lock` file `writeLifecycle`
   * acquires, so this is safe to call directly for the duration of an open
   * session without re-deriving `writeLifecycle`'s CAS/journal machinery.
   */
  async writeRetiredRecord(
    task: TaskState,
    location: TaskLocation,
  ): Promise<void> {
    const path = this.taskPath(task.id, location);
    assertNoneNewer(await this.newerAt([{ path, id: task.id }]));
    await this.writeLifecycleRecord(path, task);
  }

  private pathFor(id: string): string {
    return join(this.directory, `${id}.json`);
  }

  batchJournalPath(): string {
    return join(this.directory, ".batch.journal.jsonl");
  }

  /**
   * Reads a leftover batch journal and verifies it really owns THIS lock and
   * that its process on this host is dead. Anything ambiguous returns
   * undefined so callers treat the lock as live.
   *
   * OTSK-714: a journal can outlive its lock (the folder removed by hand), so
   * the owner is the LAST header, and it must not be older than the lock
   * folder. An old journal never condemns a lock another process took later.
   */
  private async readOrphanJournal(lock: string): Promise<
    | undefined
    | {
        readonly sessionId: string;
        readonly appliedOperationIds: readonly string[];
      }
  > {
    try {
      const lines = (await readFile(this.batchJournalPath(), "utf8"))
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0);
      if (lines.length === 0) return undefined;
      const parsed = lines.map((line) => JSON.parse(line));
      // Every line carries the header fields of the session that wrote it.
      const header = parsed.findLast(
        (entry) =>
          typeof entry.sessionId === "string" && typeof entry.pid === "number",
      );
      const sessionId = header?.sessionId as string | undefined;
      const pid = header?.pid as number | undefined;
      if (!sessionId || !pid) return undefined;
      // The lock folder's mtime is its creation: nothing is written inside it.
      const lockSince = Math.floor((await stat(lock)).mtimeMs);
      if (!(Date.parse(header.at) >= lockSince)) return undefined;
      // Local liveness proof: the recorded pid must be ours-or-dead on the
      // same host to qualify as an orphan.
      if (pid === process.pid) return undefined;
      try {
        process.kill(pid, 0);
        return undefined; // still alive elsewhere: treat lock as live
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH") return undefined; // cannot prove death safely
      }
      return {
        sessionId,
        appliedOperationIds: parsed
          .map((entry) =>
            typeof entry.operationId === "string" ? entry.operationId : null,
          )
          .filter((value): value is string => value !== null),
      };
    } catch {
      return undefined;
    }
  }

  private root(): string {
    return dirname(this.directory);
  }
  private taskPath(id: string, location: TaskLocation): string {
    return join(this.root(), location, `${id}.json`);
  }
  private draftPath(id: string, location: DraftLocation): string {
    return join(this.root(), location, `${id}.json`);
  }
  private lifecycleJournalPath(): string {
    return join(this.directory, ".lifecycle.journal.json");
  }
  /**
   * A lifecycle journal is durable input after a process crash. Validate its
   * complete shape before replaying any change so a corrupt journal cannot
   * partially apply a deletion or escape the repository's lifecycle folders.
   */
  /** OTSK-742: the journal's text is content, so a fault names only a place;
   * the parser's and a check's own messages repeat what the file holds. */
  private parsedJournal(text: string): { readonly base?: unknown } {
    try {
      return JSON.parse(text);
    } catch {
      const file = shownRecordPath(this.lifecycleJournalPath());
      throw new RecordUnreadableError([
        unreadableFile(file, text, "is not a journal"),
      ]);
    }
  }

  private journalRequest(journal: unknown): LifecycleWriteRequest {
    try {
      return this.validateLifecycleRequest(journal);
    } catch {
      const file = shownRecordPath(this.lifecycleJournalPath());
      throw new RecordValidationError(
        `invalid_lifecycle_journal: ${file} isn't a journal this version can finish. Nothing was written.`,
      );
    }
  }

  private validateLifecycleRequest(value: unknown): LifecycleWriteRequest {
    if (!value || typeof value !== "object")
      throw new RecordValidationError("invalid_lifecycle_journal");
    const request = value as Partial<LifecycleWriteRequest>;
    if (
      typeof request.expectedRevision !== "string" ||
      typeof request.operationId !== "string" ||
      !Array.isArray(request.ownedPaths) ||
      !request.ownedPaths.every((path) => typeof path === "string") ||
      !Array.isArray(request.taskChanges) ||
      !Array.isArray(request.draftChanges)
    )
      throw new RecordValidationError("invalid_lifecycle_journal");

    const taskLocations: readonly TaskLocation[] = [
      "tasks",
      "completed",
      "archive/tasks",
    ];
    const draftLocations: readonly DraftLocation[] = [
      "drafts",
      "archive/drafts",
    ];
    const paths = new Set<string>();
    const uniquePath = (path: string): void => {
      if (paths.has(path))
        throw new RecordValidationError("invalid_lifecycle_journal");
      paths.add(path);
    };
    for (const change of request.taskChanges) {
      if (
        !change ||
        typeof change !== "object" ||
        !taskLocations.includes(change.location)
      )
        throw new RecordValidationError("invalid_lifecycle_journal");
      if ("remove" in change) {
        if (change.remove !== true || typeof change.taskId !== "string")
          throw new RecordValidationError("invalid_lifecycle_journal");
        if (canonicalId(change.taskId) !== change.taskId)
          throw new RecordValidationError("invalid_lifecycle_journal");
        uniquePath(this.taskPath(change.taskId, change.location));
      } else {
        const task = taskState(change.task);
        uniquePath(this.taskPath(task.id, change.location));
      }
    }
    for (const change of request.draftChanges) {
      if (
        !change ||
        typeof change !== "object" ||
        !draftLocations.includes(change.location)
      )
        throw new RecordValidationError("invalid_lifecycle_journal");
      if ("remove" in change) {
        if (change.remove !== true || typeof change.draftId !== "string")
          throw new RecordValidationError("invalid_lifecycle_journal");
        if (draftId(change.draftId) !== change.draftId)
          throw new RecordValidationError("invalid_lifecycle_journal");
        uniquePath(this.draftPath(change.draftId, change.location));
      } else {
        const draft = draftState(change.draft);
        uniquePath(this.draftPath(draft.id, change.location));
      }
    }
    return request as LifecycleWriteRequest;
  }
  private async writeLifecycleRecord(
    path: string,
    value: unknown,
  ): Promise<void> {
    const id =
      value !== null && typeof value === "object"
        ? (value as { readonly id?: unknown }).id
        : undefined;
    if (typeof id === "string") await this.assertTargetHoldsId(path, id);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${crypto.randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value)}\n`, "utf8");
    await rename(temporary, path);
  }
  /** Replays a durable operation with destinations first, so a fault cannot lose the source record. */
  private async applyLifecycle(request: LifecycleWriteRequest): Promise<void> {
    const removals: string[] = [];
    for (const change of request.taskChanges) {
      const path = this.taskPath(
        "remove" in change ? change.taskId : change.task.id,
        change.location,
      );
      if ("remove" in change) removals.push(path);
      else await this.writeLifecycleRecord(path, change.task);
    }
    for (const change of request.draftChanges) {
      const path = this.draftPath(
        "remove" in change ? change.draftId : change.draft.id,
        change.location,
      );
      if ("remove" in change) removals.push(path);
      else await this.writeLifecycleRecord(path, change.draft);
    }
    for (const path of removals) await rm(path, { force: true });
  }
  /** The records a journal writes and removes, keyed by path under the root. */
  private journalTargets(request: LifecycleWriteRequest) {
    const writes: {
      readonly key: string;
      readonly id: string;
      readonly record: object;
      /** Drafts carry no timestamp. */
      readonly updatedAt?: string;
    }[] = [];
    const removals: { readonly key: string; readonly id: string }[] = [];
    const key = (location: string, id: string) => `${location}/${id}.json`;
    for (const change of request.taskChanges) {
      if ("remove" in change)
        removals.push({
          key: key(change.location, change.taskId),
          id: change.taskId,
        });
      else
        writes.push({
          key: key(change.location, change.task.id),
          id: change.task.id,
          record: change.task,
          updatedAt: change.task.updatedAt,
        });
    }
    for (const change of request.draftChanges) {
      if ("remove" in change)
        removals.push({
          key: key(change.location, change.draftId),
          id: change.draftId,
        });
      else
        writes.push({
          key: key(change.location, change.draft.id),
          id: change.draft.id,
          record: change.draft,
        });
    }
    return { writes, removals };
  }

  private recordHash(value: unknown): string {
    return new Bun.CryptoHasher("sha256")
      .update(JSON.stringify(value))
      .digest("hex");
  }

  private async storedRecord(
    key: string,
  ): Promise<{ revision: string; updatedAt?: unknown } | undefined> {
    let text: string;
    try {
      text = await readFile(join(this.root(), key), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const value = JSON.parse(text);
    return { revision: this.recordHash(value), updatedAt: value.updatedAt };
  }

  /** The revision of every record a journal is about to touch, before it does. */
  private async journalBase(
    request: LifecycleWriteRequest,
  ): Promise<Record<string, string | null>> {
    const { writes, removals } = this.journalTargets(request);
    const base: Record<string, string | null> = {};
    for (const { key } of [...writes, ...removals])
      base[key] = (await this.storedRecord(key))?.revision ?? null;
    return base;
  }

  /**
   * OTSK-714: true when a record the journal touches has changed since the
   * journal was written, so replaying it would overwrite newer data. A record
   * is current when it still has its `base` revision, or already has what the
   * journal writes. A journal from 0.15.1 has no `base`: there the record's
   * `updatedAt` decides.
   */
  private async journalIsStale(
    request: LifecycleWriteRequest,
    base: Record<string, string | null> | undefined,
  ): Promise<boolean> {
    const { writes, removals } = this.journalTargets(request);
    const newer = (updatedAt: unknown, than: string | undefined) =>
      typeof updatedAt === "string" && (than === undefined || updatedAt > than);
    let written = true;
    for (const write of writes) {
      const stored = await this.storedRecord(write.key);
      if (stored?.revision === this.recordHash(write.record)) continue;
      written = false;
      if (base) {
        if ((stored?.revision ?? null) !== base[write.key]) return true;
      } else if (stored && newer(stored.updatedAt, write.updatedAt))
        return true;
    }
    for (const removal of removals) {
      const stored = await this.storedRecord(removal.key);
      if (base) {
        if (stored) {
          if (stored.revision !== base[removal.key]) return true;
        } else if (base[removal.key] !== null && !written) return true;
      } else if (stored) {
        const stamp = (
          writes.find((write) => write.id === removal.id) ?? writes[0]
        )?.updatedAt;
        if (stamp !== undefined) {
          if (newer(stored.updatedAt, stamp)) return true;
        } else if (
          writes.length === 0 &&
          (await this.readAll()).revision !== request.expectedRevision
        )
          return true;
      }
    }
    return false;
  }

  /**
   * Settles a journal left by a dead command: replayed, or dropped when the
   * store has newer data. Only call while holding the write lock.
   */
  private async recoverLifecycle(): Promise<void> {
    await settleWorkJournal(this.root(), { tasksLocked: true });
    let text: string;
    try {
      text = await readFile(this.lifecycleJournalPath(), "utf8");
    } catch (error) {
      // Only the journal's own absence means there is none.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const journal = this.parsedJournal(text);
    // OTSK-740: a journal that holds or touches a newer record is kept.
    assertNoneNewer(await this.newerInJournal());
    const request = this.journalRequest(journal);
    await this.assertTargetsReadable(request);
    if (
      !(await this.journalIsStale(
        request,
        journal.base as Parameters<LocalTaskRepository["journalIsStale"]>[1],
      ))
    ) {
      const { writes, removals } = this.journalTargets(request);
      for (const { key, id } of [...writes, ...removals])
        await this.assertTargetHoldsId(join(this.root(), key), id);
      await this.applyLifecycle(request);
    }
    await rm(this.lifecycleJournalPath(), { force: true });
    this.settled = true;
  }

  /** OTSK-742: a replay never writes over or removes a broken record. */
  private async assertTargetsReadable(
    request: LifecycleWriteRequest,
  ): Promise<void> {
    const { writes, removals } = this.journalTargets(request);
    const broken: RecordProblem[] = [];
    for (const { key, id } of [...writes, ...removals]) {
      const path = join(this.root(), key);
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const kind: StoredRecordKind<unknown> = /(?:^|\/)drafts\//u.test(key)
        ? DRAFT_RECORD
        : TASK_RECORD;
      readStoredRecord({ text }, shownRecordPath(path), id, kind, broken);
    }
    if (broken.length > 0) throw new RecordUnreadableError(broken, true);
  }

  /**
   * QCLI-583 (DEC-282 (a19) item 2): reads one record file. A protected seam so
   * a test can simulate a file that vanishes between `readdir` and `readFile`.
   */
  protected readRecordFile(path: string): Promise<string> {
    return readFile(path, "utf8");
  }

  /**
   * Reads every record in one directory. Two different ENOENTs live here and
   * they must stay different (QCLI-583): the DIRECTORY being absent is an empty
   * collection, but ONE listed file vanishing between `readdir` and `readFile`
   * (a concurrent move or removal) is that file's problem only. Before this, any
   * ENOENT emptied the whole directory, so a snapshot could report every record
   * in it as absent and `findTask` then threw `task_not_found` for a record that
   * exists. A vanished file is skipped and reported through `onVanished`, so
   * {@link snapshot} can re-read once.
   */
  private async recordsAt<T>(
    directory: string,
    kind: StoredRecordKind<T>,
    onVanished: () => void,
    broken: Map<string, RecordProblem[]>,
    sink: RecordSink | undefined,
  ): Promise<readonly T[]> {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      if (!sink?.doctor) throw error;
      broken.set(directory, [unopened(directory, null)]);
      sink.doctor.unlisted(directory);
      return [];
    }
    const records = await Promise.all(
      names
        // Journals live beside task records so recovery can acquire the same
        // lock. They are operational metadata, never authored records.
        .filter((name) => !name.startsWith(".") && name.endsWith(".json"))
        .sort()
        .map(async (name) => {
          let text: string;
          try {
            text = await this.readRecordFile(join(directory, name));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              onVanished();
              return undefined;
            }
            if (!sink?.doctor) throw error;
            const file = join(directory, name);
            broken.set(file, [
              unopened(file, shownId(name.slice(0, -".json".length))),
            ]);
            return undefined;
          }
          const found: RecordProblem[] = [];
          const path = join(directory, name);
          const record = readStoredRecord(
            { text },
            shownRecordPath(path),
            name.slice(0, -".json".length),
            kind,
            found,
            sink,
          );
          if (found.length > 0) broken.set(path, found);
          const id = (record as { readonly id?: string } | undefined)?.id;
          if (id) sink?.doctor?.located(id, shownRecordPath(path));
          return record;
        }),
    );
    return records.filter(
      (record): record is Awaited<T> => record !== undefined,
    );
  }

  /** Protected (not private) so tests can instrument scan counts on a subclass. */
  protected async snapshot(sink: RecordSink | undefined = this.partial) {
    const root = this.root();
    // By path, so the repeated scan below counts a broken file once.
    const broken = new Map<string, RecordProblem[]>();
    // QCLI-583: one record vanishing mid-scan may be a move between two of the
    // directories below (written to the new one, removed from the old), which a
    // single pass can miss in BOTH. So a scan that skipped a vanished file is
    // repeated once; a file that vanishes again on the repeat is skipped for
    // good, never allowed to fail the read or empty its directory.
    let vanished = 0;
    const onVanished = () => {
      vanished += 1;
    };
    const tasksAt = (directory: string) =>
      this.recordsAt(directory, TASK_RECORD, onVanished, broken, sink);
    const draftsAt = (directory: string) =>
      this.recordsAt(directory, DRAFT_RECORD, onVanished, broken, sink);
    const scan = () =>
      Promise.all([
        tasksAt(this.directory),
        tasksAt(join(root, "completed")),
        tasksAt(join(root, "archive", "tasks")),
        draftsAt(join(root, "drafts")),
        draftsAt(join(root, "archive", "drafts")),
      ]);
    let scanned = await scan();
    if (vanished > 0) scanned = await scan();
    const unreadable = [...broken.entries()].sort(([left], [right]) =>
      left < right ? -1 : 1,
    );
    reportBroken(
      unreadable.flatMap(([, problems]) => problems),
      sink,
    );
    const [active, completed, archived, drafts, archivedDrafts] = scanned;
    const taskRecords = [
      ...active.map((task) => ({ task, location: "tasks" as const })),
      ...completed.map((task) => ({ task, location: "completed" as const })),
      ...archived.map((task) => ({
        task,
        location: "archive/tasks" as const,
      })),
    ];
    const draftRecords = [
      ...drafts.map((draft) => ({ draft, location: "drafts" as const })),
      ...archivedDrafts.map((draft) => ({
        draft,
        location: "archive/drafts" as const,
      })),
    ];
    const taskDuplicates = await this.duplicatesOf(
      taskRecords.map((record) => ({
        id: record.task.id,
        location: record.location,
      })),
    );
    if (taskDuplicates.length > 0)
      this.duplicated(
        sink,
        "task_lifecycle_duplicate_identity",
        taskDuplicates,
      );
    const draftDuplicates = await this.duplicatesOf(
      draftRecords.map((record) => ({
        id: record.draft.id,
        location: record.location,
      })),
    );
    if (draftDuplicates.length > 0)
      this.duplicated(
        sink,
        "draft_lifecycle_duplicate_identity",
        draftDuplicates,
      );
    if (unreadable.length > 0) {
      const paths = unreadable.map(([path]) => path);
      await this.assertBrokenNamesFree(
        sink,
        paths,
        "task_lifecycle_duplicate_identity",
        taskRecords.map(({ task, location }) => ({
          names: [task.id, ...task.aliases],
          id: task.id,
          location,
        })),
      );
      await this.assertBrokenNamesFree(
        sink,
        paths,
        "draft_lifecycle_duplicate_identity",
        draftRecords.map(({ draft, location }) => ({
          names: [draft.id],
          id: draft.id,
          location,
        })),
      );
    }
    return {
      taskRecords,
      drafts: draftRecords,
      // Absent otherwise, so a healthy store keeps its revision.
      ...(unreadable.some(([path]) => !/[\\/]drafts[\\/][^\\/]*$/u.test(path))
        ? { brokenTasks: true }
        : {}),
    };
  }

  /**
   * OTSK-742: a broken file counts by its file name. A healthy record of that
   * id or alias would otherwise stand in for it, so that is refused.
   */
  private async assertBrokenNamesFree(
    sink: RecordSink | undefined,
    broken: readonly string[],
    message: ConstructorParameters<typeof RecordDuplicateIdentityError>[0],
    records: readonly {
      readonly names: readonly string[];
      readonly id: string;
      readonly location: TaskLocation | DraftLocation;
    }[],
  ): Promise<void> {
    const byName = new Map(
      records.flatMap((record) =>
        record.names.map((name) => [name.toLowerCase(), record] as const),
      ),
    );
    const duplicates: DuplicateIdentityRecord[] = [];
    for (const path of broken) {
      const holder = byName.get(basename(path, ".json").toLowerCase());
      if (holder)
        duplicates.push({
          id: basename(path, ".json"),
          paths: [
            path,
            ...(await this.filesMatchingId(holder.id, holder.location)),
          ],
        });
    }
    if (duplicates.length > 0) this.duplicated(sink, message, duplicates);
  }

  /** OTSK-745: `doctor` reports two files of one id; every other read stops. */
  private duplicated(
    sink: RecordSink | undefined,
    message: ConstructorParameters<typeof RecordDuplicateIdentityError>[0],
    duplicates: readonly DuplicateIdentityRecord[],
  ): void {
    if (!sink?.doctor)
      throw new RecordDuplicateIdentityError(message, duplicates);
    for (const { id, paths } of duplicates)
      sink.doctor.duplicate(message, id, paths.map(shownRecordPath));
  }

  /**
   * QCLI-261: groups by id and keeps only ids seen more than once, in
   * first-seen order, so a caller sees every colliding id at once rather
   * than learning about a second one only after fixing the first. Re-scans
   * each implicated location for the REAL filename(s) matching the id,
   * rather than reconstructing `<id>.json` -- a naive reconstruction reports
   * the identical (wrong) path twice for the corruption shape this exists to
   * diagnose in the first place: two files under the SAME location whose
   * content shares an id but whose filenames differ (e.g. a stray hand copy)
   * would otherwise look invisible in the diagnostic. Only runs once a
   * duplicate is already known to exist, so the extra directory reads cost
   * nothing on the normal, non-duplicated path.
   */
  private async duplicatesOf(
    records: readonly {
      readonly id: string;
      readonly location: TaskLocation | DraftLocation;
    }[],
  ): Promise<readonly DuplicateIdentityRecord[]> {
    const locationsById = new Map<string, Set<TaskLocation | DraftLocation>>();
    const occurrences = new Map<string, number>();
    for (const record of records) {
      occurrences.set(record.id, (occurrences.get(record.id) ?? 0) + 1);
      const locations = locationsById.get(record.id) ?? new Set();
      locations.add(record.location);
      locationsById.set(record.id, locations);
    }
    const duplicateIds = [...occurrences.entries()]
      .filter(([, count]) => count > 1)
      .map(([id]) => id);
    return Promise.all(
      duplicateIds.map(async (id) => {
        const paths = (
          await Promise.all(
            [...(locationsById.get(id) ?? [])].map((location) =>
              this.filesMatchingId(id, location),
            ),
          )
        ).flat();
        return { id, paths };
      }),
    );
  }

  /** Real on-disk filenames under `location` whose own `id` field matches -- not an assumption about naming. */
  private async filesMatchingId(
    id: string,
    location: TaskLocation | DraftLocation,
  ): Promise<readonly string[]> {
    const directory = join(this.root(), location);
    let names: readonly string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const matches: string[] = [];
    for (const name of names
      .filter((entry) => !entry.startsWith(".") && entry.endsWith(".json"))
      .sort()) {
      const path = join(directory, name);
      try {
        const parsed = JSON.parse(await readFile(path, "utf8"));
        if (
          parsed &&
          typeof parsed === "object" &&
          (parsed as { id?: unknown }).id === id
        )
          matches.push(path);
      } catch {
        // A file that fails to parse here already surfaces (or will) through
        // recordsAt's own decode path; this diagnostic scan just skips it.
      }
    }
    return matches;
  }

  private revision(
    snapshot: Awaited<ReturnType<LocalTaskRepository["snapshot"]>>,
  ): string {
    return new Bun.CryptoHasher("sha256")
      .update(JSON.stringify(snapshot))
      .digest("hex");
  }

  /**
   * Deterministically splices an upserted task record into an already
   * authoritative snapshot and derives the post-write revision without a
   * second full directory rescan (QCLI-122). The splice is only used when
   * the record replaces an existing active-row in place; every other case
   * falls back to an authoritative fresh read. Byte-equivalence with a
   * fresh read holds because the embedded record is reconstructed through
   * exactly the same JSON round trip (`taskState(JSON.parse(payload))`)
   * that `snapshot()` applies, and `recordsAt` sorts filenames so an
   * in-place replacement cannot change ordering.
   */
  private splicedSnapshotAfterUpsert(
    current: Awaited<ReturnType<LocalTaskRepository["readAll"]>>,
    payload: string,
  ): { snapshot: Awaited<ReturnType<LocalTaskRepository["snapshot"]>> } {
    const reparsed = taskState(JSON.parse(payload));
    const replaced = current.taskRecords.find(
      (record) => record.location === "tasks" && record.task.id === reparsed.id,
    );
    if (!replaced) throw new RecordValidationError("task_upsert_target_absent");
    return {
      snapshot: {
        taskRecords: current.taskRecords.map((record) =>
          record === replaced ? { ...record, task: reparsed } : record,
        ),
        drafts: current.drafts,
      },
    };
  }

  /** OTSK-742: strict unless this repository was built for a read command. A
   * partial read has no revision, so no write can start from it. */
  async readAll(sink: RecordSink | undefined = this.partial) {
    const snapshot = await this.snapshot(sink);
    return {
      revision: sink ? "" : this.revision(snapshot),
      tasks: snapshot.taskRecords
        .filter((record) => record.location === "tasks")
        .map((record) => record.task),
      taskRecords: snapshot.taskRecords,
      drafts: snapshot.drafts,
      ...(snapshot.brokenTasks ? { brokenTasks: true } : {}),
    };
  }

  /**
   * QCLI-122 batch session (corrected): amortizes per-operation directory
   * rescans and inter-process lock churn behind one locked session. Entry
   * performs the same revision CAS as a single write under the same lock;
   * EVERY non-locked exit (conflict, throw) releases the owned lock. Lock
   * ownership is journaled while held: an orphan journal proves the previous
   * holder died (its pid no longer exists), enabling real stale-lock
   * recovery instead of a permanent conflict.
   */
  async beginTaskBatch(expectedRevision: string): Promise<
    | {
        readonly kind: "locked";
        readonly session: TaskBatchSession;
        readonly recovered?: {
          readonly sessionId: string;
          readonly appliedOperationIds: readonly string[];
        };
      }
    | {
        readonly kind: "conflict";
        readonly expectedRevision: string;
        readonly actualRevision: string;
      }
  > {
    this.assertStrict();
    await mkdir(this.directory, { recursive: true });
    const lock = join(this.directory, ".write.lock");
    let recoveredReceipt:
      | {
          readonly sessionId: string;
          readonly appliedOperationIds: readonly string[];
        }
      | undefined;
    try {
      await acquireWriteLock(lock, LOCK_WAIT_MS);
    } catch (error) {
      if (!(error instanceof WriteLockHeldError)) throw error;
      // Real stale-lock recovery: an orphaned journal proves the previous
      // holder crashed before finishing. Bounded single retry — never
      // recursion — and the recovered receipt travels to the caller. Without
      // that proof the typed busy-lock error is what the caller receives.
      const orphan = await this.readOrphanJournal(lock);
      if (!orphan) throw error;
      // Window A (crash before any marked write) still carries the session
      // id with an EMPTY operation receipt; windows B/C list what was
      // durably marked before death.
      recoveredReceipt = {
        sessionId: orphan.sessionId,
        appliedOperationIds: orphan.appliedOperationIds,
      };
      await rm(lock, { recursive: true, force: true });
      await acquireWriteLock(lock, LOCK_WAIT_MS);
    }
    // From here on this process owns the newly-created lock: EVERY exit path
    // that does not hand ownership to a returned session must release it
    // exactly once. released tracks whether an early return cleaned up; a
    // throw falls through to the same cleanup before rethrowing.
    let released = false;
    const releaseOwnedLock = async (): Promise<void> => {
      if (!released) {
        released = true;
        await releaseWriteLock(lock);
      }
    };
    try {
      let current: Awaited<ReturnType<LocalTaskRepository["readAll"]>>;
      try {
        await this.recoverLifecycle();
        current = await this.readAll();
      } catch (error) {
        await releaseOwnedLock();
        throw this.surfaced(error);
      }
      if (current.revision !== expectedRevision) {
        await releaseOwnedLock();
        return {
          kind: "conflict",
          expectedRevision,
          actualRevision: current.revision,
        };
      }
      const sessionId = crypto.randomUUID();
      const session = new LocalTaskBatchSession(
        this,
        lock,
        sessionId,
        async () => {
          released = true;
        },
      );
      await session.journalReady();
      return {
        kind: "locked",
        session,
        ...(recoveredReceipt === undefined
          ? {}
          : { recovered: recoveredReceipt }),
      };
    } catch (error) {
      await releaseOwnedLock();
      throw error;
    }
  }

  async write(request: TaskWriteRequest) {
    this.assertStrict();
    await mkdir(this.directory, { recursive: true });
    const lock = join(this.directory, ".write.lock");
    await acquireWriteLock(lock, LOCK_WAIT_MS);
    try {
      // The revision check occurs while holding an inter-process lock, so a
      // stale read can only become a structured conflict, never a lost write.
      await this.recoverLifecycle();
      const current = await this.readAll();
      if (current.revision !== request.expectedRevision) {
        return {
          kind: "conflict" as const,
          expectedRevision: request.expectedRevision,
          actualRevision: current.revision,
          operationId: request.operationId,
          ownedPaths: request.ownedPaths,
        };
      }
      const destination = this.pathFor(request.task.id);
      assertNoneNewer(
        await this.newerAt(
          [{ path: destination, id: request.task.id }],
          this.knownIds(current),
        ),
      );
      await this.assertTargetHoldsId(destination, request.task.id);
      const payload = `${JSON.stringify(request.task)}\n`;
      const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
      await writeFile(temporary, payload, "utf8");
      await rename(temporary, destination);
      // QCLI-122: derive the post-write revision by splicing the written
      // record into the locked snapshot instead of rescanning every stored
      // record; fall back to an authoritative read whenever the upsert is
      // not a plain in-place replacement of an existing active row.
      let revision: string;
      try {
        const spliced = this.splicedSnapshotAfterUpsert(current, payload);
        revision = this.revision(spliced.snapshot);
      } catch (error) {
        if (
          error instanceof RecordValidationError &&
          (error as Error).message === "task_upsert_target_absent"
        ) {
          revision = (await this.readAfterWrite()).revision;
        } else {
          throw error;
        }
      }
      return {
        kind: "success" as const,
        revision,
      };
    } catch (error) {
      throw this.surfaced(error);
    } finally {
      await releaseWriteLock(lock);
    }
  }

  /** OTSK-764: runs under the task write lock, journals settled. */
  async locked<T>(operation: () => Promise<T>): Promise<T> {
    this.assertStrict();
    await mkdir(this.directory, { recursive: true });
    const lock = join(this.directory, ".write.lock");
    await acquireWriteLock(lock, LOCK_WAIT_MS);
    try {
      await this.recoverLifecycle();
      return await operation();
    } catch (error) {
      throw this.surfaced(error);
    } finally {
      await releaseWriteLock(lock);
    }
  }

  /** OTSK-764: an active task's file as it is stored. */
  async storedText(id: string): Promise<string> {
    await this.assertTargetHoldsId(this.pathFor(id), id);
    return readFile(this.pathFor(id), "utf8");
  }

  async writeLifecycle(request: LifecycleWriteRequest) {
    this.assertStrict();
    await mkdir(this.directory, { recursive: true });
    const lock = join(this.directory, ".write.lock");
    await acquireWriteLock(lock, LOCK_WAIT_MS);
    try {
      request = this.validateLifecycleRequest(request);
      await this.recoverLifecycle();
      const current = await this.readAll();
      if (current.revision !== request.expectedRevision)
        return {
          kind: "conflict" as const,
          expectedRevision: request.expectedRevision,
          actualRevision: current.revision,
          operationId: request.operationId,
          ownedPaths: request.ownedPaths,
        };
      const { writes, removals } = this.journalTargets(request);
      assertNoneNewer(
        await this.newerAt(
          [...writes, ...removals].map(({ key, id }) => ({
            path: join(this.root(), key),
            id,
          })),
          this.knownIds(current),
        ),
      );
      for (const { key, id } of [...writes, ...removals])
        await this.assertTargetHoldsId(join(this.root(), key), id);
      await this.writeLifecycleRecord(this.lifecycleJournalPath(), {
        ...request,
        base: await this.journalBase(request),
      });
      await this.applyLifecycle(request);
      await rm(this.lifecycleJournalPath(), { force: true });
      return {
        kind: "success" as const,
        revision: (await this.readAfterWrite()).revision,
      };
    } catch (error) {
      throw this.surfaced(error);
    } finally {
      await releaseWriteLock(lock);
    }
  }

  /**
   * OTSK-714: throws `WriteLockHeldError` now if the lock cannot be taken, and
   * settles a dead command's journal so that the caller reads settled records.
   */
  async probeWriteLock(): Promise<void> {
    this.assertStrict();
    await mkdir(this.directory, { recursive: true });
    const lock = join(this.directory, ".write.lock");
    await acquireWriteLock(lock, LOCK_WAIT_MS);
    try {
      await this.recoverLifecycle();
    } finally {
      await releaseWriteLock(lock);
    }
  }

  async applyTransaction(request: MigrationTransactionRequest) {
    this.assertStrict();
    if (!request.operationId.trim())
      throw new RecordValidationError("operation_id_required");
    await mkdir(this.directory, { recursive: true });
    const lock = join(this.directory, ".write.lock");
    await acquireWriteLock(lock, LOCK_WAIT_MS);
    try {
      await this.recoverLifecycle();
      const current = await this.readAll();
      if (current.revision !== request.expectedTaskRevision)
        return {
          kind: "conflict" as const,
          expectedRevision: request.expectedTaskRevision,
          actualRevision: current.revision,
          operationId: request.operationId,
          ownedPaths: request.ownedPaths,
        };

      // Fail loud instead of silently skipping the planning revision guard:
      // a transaction that claims cross-store atomicity must be able to
      // verify and compensate both stores.
      const planning = this.planningRepository;
      if (!planning)
        throw new RecordValidationError("planning_repository_unavailable");
      const planningSnapshot = await planning.read();
      if (planningSnapshot.revision !== request.expectedPlanningRevision)
        return {
          kind: "conflict" as const,
          expectedRevision: request.expectedPlanningRevision,
          actualRevision: planningSnapshot.revision,
          operationId: request.operationId,
          ownedPaths: request.ownedPaths,
        };

      const taskRecords = current.taskRecords ?? [];
      const byId = new Map<
        string,
        { task: TaskState; location: TaskLocation }
      >();
      for (const record of taskRecords) byId.set(record.task.id, record);

      const nextRecords = new Map(byId);
      for (const change of request.taskChanges) {
        if ("remove" in change) {
          nextRecords.delete(change.taskId);
        } else {
          nextRecords.set(change.task.id, {
            task: change.task,
            location: change.location,
          });
        }
      }

      const nextTasks = Array.from(nextRecords.values()).map((r) => r.task);
      const nextMilestones = request.milestones.map(milestone);
      const nextDecisions = request.decisions.map(decision);

      validateMilestoneClosure(nextTasks, nextMilestones);

      const nextRecordsArray = Array.from(nextRecords.values());
      const nextSnapshot = {
        taskRecords: nextRecordsArray,
        drafts: current.drafts ?? [],
      };
      // QCLI-261: structurally unreachable -- nextRecords is a Map keyed by
      // task id, so nextRecordsArray cannot itself contain a duplicate id.
      // Left as the original bare check deliberately: this validates an
      // in-memory, not-yet-written hypothetical snapshot, so there is no
      // real file for `duplicatesOf`'s on-disk filename scan to find, and
      // reconstructing a path here would repeat the exact flaw QCLI-261
      // fixed in the reachable `snapshot()` path (reporting a synthesized
      // `<id>.json` path rather than a real one).
      if (
        new Set(nextSnapshot.taskRecords.map((r) => r.task.id)).size !==
        nextSnapshot.taskRecords.length
      )
        throw new RecordConflictError("task_lifecycle_duplicate_identity");

      const nextTaskRevision = this.revision(nextSnapshot);

      const removedTaskIds = new Set(
        Array.from(byId.values())
          .filter((record) => !nextRecords.has(record.task.id))
          .map((record) => record.task.id),
      );
      const addedTaskIds = new Set(
        nextRecordsArray
          .filter((record) => !byId.has(record.task.id))
          .map((record) => record.task.id),
      );

      // OTSK-739: only the tasks this request names are touched. Their bytes
      // are kept before the first write, so a failure puts exactly them back.
      const changedIds = new Set(
        request.taskChanges.map((change) =>
          "remove" in change ? change.taskId : change.task.id,
        ),
      );
      const writes: { readonly path: string; readonly task: TaskState }[] = [];
      const removals: { readonly path: string; readonly id: string }[] = [];
      for (const id of changedIds) {
        const next = nextRecords.get(id);
        const previous = byId.get(id);
        if (next)
          writes.push({
            path: this.taskPath(id, next.location),
            task: next.task,
          });
        else if (previous)
          removals.push({ path: this.taskPath(id, previous.location), id });
      }
      // OTSK-740: every task and planning entry this would write, on what is
      // stored, before the first byte. planning.write checks again.
      assertNoneNewer([
        ...(await this.newerAt(
          [...changedIds].flatMap((id) => {
            const next = nextRecords.get(id);
            const location = next?.location ?? byId.get(id)?.location;
            return location ? [{ path: this.taskPath(id, location), id }] : [];
          }),
        )),
        ...((await planning.newerMarks?.({
          milestones: nextMilestones,
          decisions: nextDecisions,
        })) ?? []),
      ]);
      for (const { path, task } of writes)
        await this.assertTargetHoldsId(path, task.id);
      for (const { path, id } of removals)
        await this.assertTargetHoldsId(path, id);
      const backups = new Map<string, FileBackup>();
      for (const path of [
        ...writes.map((write) => write.path),
        ...removals.map((removal) => removal.path),
      ])
        backups.set(path, await backUpFile(path));

      const restoreTasks = async (cause: unknown): Promise<void> => {
        const failures = await restoreFiles([...backups.values()]);
        if (failures.length > 0)
          throw new RestoreFailedError(
            failures.map((failure) => failure.path),
            // A held lock says "Nothing was changed", which is now untrue.
            cause instanceof WriteLockHeldError
              ? cause.after("The task files were being written")
              : cause,
          );
      };

      // A busy planning lock throws `WriteLockHeldError`; that path restores
      // the tasks like any other and rethrows the typed error unchanged.
      let planningResult: Awaited<ReturnType<PlanningRepository["write"]>>;
      try {
        for (const { path, task } of writes) {
          const backup = backups.get(path);
          const lineEnd = backup?.bytes?.toString("utf8").endsWith("\r\n")
            ? "\r\n"
            : "\n";
          await mkdir(dirname(path), { recursive: true });
          await replaceFile(
            path,
            `${JSON.stringify(task)}${lineEnd}`,
            backup?.mode,
          );
        }
        for (const { path } of removals) await rm(path, { force: true });
        planningResult = await planning.write({
          expectedRevision: request.expectedPlanningRevision,
          milestones: nextMilestones,
          decisions: nextDecisions,
          operationId: request.operationId,
        });
      } catch (error) {
        await restoreTasks(error);
        throw error;
      }
      if (planningResult.kind === "conflict") {
        await restoreTasks(new Error("planning changed concurrently"));
        return {
          kind: "conflict" as const,
          expectedRevision: request.expectedPlanningRevision,
          actualRevision: planningSnapshot.revision,
          operationId: request.operationId,
          ownedPaths: request.ownedPaths,
        };
      }

      return {
        kind: "success" as const,
        revision: nextTaskRevision,
        operationId: request.operationId,
        taskIds: Array.from(addedTaskIds),
        removedTaskIds: Array.from(removedTaskIds),
        milestoneIds: nextMilestones.map((m) => m.id),
      };
    } catch (error) {
      throw this.surfaced(error);
    } finally {
      await releaseWriteLock(lock);
    }
  }
}

/** Public session contract consumed by the typed BatchTaskRepository port. */
export interface TaskBatchSession {
  /**
   * Persists one record atomically, identical to a single-op write payload.
   * `location` defaults to "tasks" (QCLI-243): a batch item resolved from a
   * completed or archived record must write back to that same location, or
   * a plain active-directory write would leave a stray duplicate in
   * `tasks/` while the real retained record stays untouched.
   */
  writeRecord(task: TaskState, location?: TaskLocation): Promise<void>;
  /** Appends one journaled, already-persisted operation for crash proofing. */
  markApplied(operationId: string, taskId: string): Promise<void>;
  /** Removes the journal then releases the owned lock; idempotent. */
  finish(): Promise<void>;
}

class LocalTaskBatchSession implements TaskBatchSession {
  private finished = false;
  constructor(
    private readonly repository: LocalTaskRepository,
    private readonly lock: string,
    readonly sessionId: string,
    private readonly onReleased?: () => Promise<void>,
  ) {
    this.startJournalWrite = appendFile(
      this.repository.batchJournalPath(),
      `${JSON.stringify({
        schemaVersion: 1,
        sessionId,
        pid: process.pid,
        at: new Date().toISOString(),
      })}\n`,
      "utf8",
    );
  }

  /** Resolves once the session-START journal line is durably appended. */
  async journalReady(): Promise<void> {
    await this.startJournalWrite;
  }

  private readonly startJournalWrite: Promise<void>;

  async writeRecord(
    task: TaskState,
    location: TaskLocation = "tasks",
  ): Promise<void> {
    if (location === "tasks") {
      await this.repository.writeActiveRecord(task);
    } else {
      await this.repository.writeRetiredRecord(task, location);
    }
  }

  /** Synchronous durable journal append (rename-before-append window aware). */
  async markApplied(operationId: string, taskId: string): Promise<void> {
    if (this.finished) return;
    await this.appendJournal(operationId, taskId);
  }

  private async appendJournal(
    operationId?: string,
    taskId?: string,
  ): Promise<void> {
    const path = this.repository.batchJournalPath();
    const line = `${JSON.stringify({
      schemaVersion: 1,
      sessionId: this.sessionId,
      pid: process.pid,
      at: new Date().toISOString(),
      ...(operationId ? { operationId } : {}),
      ...(taskId ? { taskId } : {}),
    })}\n`;
    await appendFile(path, line, "utf8");
  }

  async finish(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    // Journal first: once gone, a lingering lock can only be foreign work in
    // flight, never our own crashed session.
    try {
      await rm(this.repository.batchJournalPath(), { force: true });
    } finally {
      try {
        await releaseWriteLock(this.lock);
      } finally {
        await this.onReleased?.();
      }
    }
  }
}

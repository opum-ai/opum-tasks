import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type Decision,
  decision,
  decisionSchema,
  type Milestone,
  milestone,
  milestoneSchema,
} from "../../domain/planning/planning.ts";
import { LEGACY_DATA_DIRECTORY } from "../../domain/data-directory.ts";
import {
  readStoredRecord,
  type StoredRecordKind,
  unreadableFile,
} from "../../domain/record-problems.ts";
import {
  assertNoneNewer,
  newerMarks,
  noteOrigin,
  PLANNING_ID_FORM,
  type RecordProblem,
  type RecordSink,
  RecordValidationError,
  reportBroken,
  shownId,
  shownRecordPath,
} from "../../domain/records.ts";
import { backUpFile, replaceFile } from "../../ports/files.ts";
import type {
  PlanningRepository,
  PlanningSnapshot,
} from "../../ports/planning.ts";
import { acquireWriteLock, releaseWriteLock } from "../../ports/write-lock.ts";

interface StoredPlanning {
  readonly milestones: readonly Milestone[];
  readonly decisions: readonly Decision[];
}

function validateUniqueRecords<T extends { readonly id: string }>(
  values: readonly T[],
  name: string,
): readonly T[] {
  if (new Set(values.map((value) => value.id)).size !== values.length)
    throw new RecordValidationError(`${name}_duplicate_identity`);
  return values;
}

/**
 * OTSK-739: the file's entries with the request applied by `id`. An unchanged
 * entry stays as stored, a changed one is replaced where it is, a new one goes
 * at the end, and one the request no longer holds is removed. `stored` is the
 * checked form of `raw`, position by position.
 */
function mergeEntries<T extends { readonly id: string }>(
  raw: readonly unknown[],
  stored: readonly T[],
  next: readonly T[],
): unknown[] {
  const remaining = new Map(next.map((entry) => [entry.id, entry]));
  const merged: unknown[] = [];
  stored.forEach((before, position) => {
    const after = remaining.get(before.id);
    if (!after) return;
    merged.push(Bun.deepEquals(before, after) ? raw[position] : after);
    remaining.delete(before.id);
  });
  return [...merged, ...remaining.values()];
}

interface PlanningDocument {
  readonly milestones?: unknown[];
  readonly decisions?: unknown[];
}

/**
 * OTSK-740: the newer marks a write of `next` over the file would run into: the
 * file's own, and those of each stored entry it changes or removes. `stored` is
 * the checked form of `raw`, position by position.
 */
function newerEntries<T extends { readonly id: string }>(
  raw: readonly unknown[],
  stored: readonly T[],
  next: readonly T[],
  file: string,
): RecordProblem[] {
  const after = new Map(next.map((entry) => [entry.id, entry]));
  return stored.flatMap((before, position) => {
    const entry = after.get(before.id);
    return entry && Bun.deepEquals(before, entry)
      ? []
      : newerMarks(raw[position], file, before.id);
  });
}

/** Keeps the file's indentation, line ends and missing last line end. */
function serialize(document: unknown, previous: string | undefined): string {
  const indent = /^\s*\{\r?\n([ \t]+)/u.exec(previous ?? "")?.[1];
  const lineEnd = previous?.includes("\r\n") ? "\r\n" : "\n";
  const body = JSON.stringify(document, null, indent).replaceAll("\n", lineEnd);
  return previous === undefined || previous.endsWith("\n")
    ? `${body}${lineEnd}`
    : body;
}

/** A single replace-on-success planning snapshot; unlike task lifecycle it has no cross-file move. */
export class LocalPlanningRepository implements PlanningRepository {
  constructor(
    private readonly root: string,
    /** OTSK-601: the active data directory (DEC-305 (11)). The composition
     * root resolves it; the legacy default keeps direct constructions --
     * tests and migration -- on the path they already name. */
    private readonly dataDirectory: string = LEGACY_DATA_DIRECTORY,
    /** OTSK-742: given only by a read command. It makes `read` partial, and a
     * repository that holds one writes nothing. */
    private readonly partial?: RecordSink,
  ) {}

  private path(): string {
    return join(this.root, this.dataDirectory, "planning.json");
  }
  private lockPath(): string {
    return `${this.path()}.lock`;
  }
  private revision(value: StoredPlanning): string {
    return new Bun.CryptoHasher("sha256")
      .update(JSON.stringify(value))
      .digest("hex");
  }
  private async text(): Promise<string | undefined> {
    try {
      return await readFile(this.path(), "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw new RecordValidationError("Invalid planning storage.");
    }
  }
  private validated(value: StoredPlanning): StoredPlanning {
    return {
      milestones: validateUniqueRecords(
        value.milestones.map(milestone),
        "milestone",
      ),
      decisions: validateUniqueRecords(
        value.decisions.map(decision),
        "decision",
      ),
    };
  }
  /**
   * The read of one file content; `undefined` is no file. Strict without a
   * sink (OTSK-742): every broken entry is found, then the read stops.
   */
  private checked(text: string | undefined, sink?: RecordSink): StoredPlanning {
    const none = { milestones: [], decisions: [] };
    if (text === undefined) return none;
    const file = shownRecordPath(this.path());
    let raw: unknown;
    let lists: unknown[][];
    try {
      raw = JSON.parse(text);
      const document = raw as Record<string, unknown> | null;
      lists = [document?.milestones, document?.decisions] as unknown[][];
      if (!lists.every(Array.isArray)) throw new Error("not_a_planning_file");
    } catch {
      reportBroken(
        [unreadableFile(file, text, "is not a planning file")],
        sink,
      );
      return none;
    }
    if (sink)
      for (const mark of newerMarks(raw, file, null)) sink.add(mark, false);
    const broken: RecordProblem[] = [];
    const entries = <T>(
      name: "milestones" | "decisions",
      list: unknown[],
      kind: StoredRecordKind<T>,
    ): T[] =>
      list.flatMap((entry, position) => {
        const id = (entry as { id?: unknown } | null)?.id;
        // OTSK-742: the list that holds the entry, whatever its id says.
        const origin = { entry: `${name}[${position}]` };
        const before = broken.length;
        const record = readStoredRecord(
          { raw: entry },
          file,
          shownId(id, PLANNING_ID_FORM),
          kind,
          broken,
          sink && {
            add: (problem, isBroken) => {
              noteOrigin(problem, origin);
              sink.add(problem, isBroken);
            },
          },
        );
        for (const problem of broken.slice(before)) noteOrigin(problem, origin);
        return record === undefined ? [] : [record];
      });
    const milestones = entries("milestones", lists[0] as unknown[], {
      schema: milestoneSchema,
      check: milestone,
    });
    const decisions = entries("decisions", lists[1] as unknown[], {
      schema: decisionSchema,
      check: decision,
    });
    reportBroken(broken, sink);
    return {
      milestones: validateUniqueRecords(milestones, "milestone"),
      decisions: validateUniqueRecords(decisions, "decision"),
    };
  }
  /** OTSK-742: strict unless this repository was built for a read command. A
   * partial read has no revision, so no write can start from it. */
  async read(
    sink: RecordSink | undefined = this.partial,
  ): Promise<PlanningSnapshot> {
    const value = this.checked(await this.text(), sink);
    return { revision: sink ? "" : this.revision(value), ...value };
  }
  /** The document a write of `value` would leave, and whether it differs. */
  private merged(
    text: string | undefined,
    current: StoredPlanning,
    value: StoredPlanning,
  ) {
    const raw = (
      text === undefined ? {} : JSON.parse(text)
    ) as PlanningDocument;
    const document = {
      ...raw,
      milestones: mergeEntries(
        raw.milestones ?? [],
        current.milestones,
        value.milestones,
      ),
      decisions: mergeEntries(
        raw.decisions ?? [],
        current.decisions,
        value.decisions,
      ),
    };
    return {
      raw,
      document,
      changes:
        text === undefined || JSON.stringify(document) !== JSON.stringify(raw),
    };
  }
  private newer(
    raw: PlanningDocument,
    current: StoredPlanning,
    value: StoredPlanning,
  ): RecordProblem[] {
    const file = shownRecordPath(this.path());
    return [
      ...newerMarks(raw, file, null),
      ...newerEntries(
        raw.milestones ?? [],
        current.milestones,
        value.milestones,
        file,
      ),
      ...newerEntries(
        raw.decisions ?? [],
        current.decisions,
        value.decisions,
        file,
      ),
    ];
  }
  /**
   * OTSK-740: what a write of `next` would be refused for. Empty when it would
   * change nothing, unless `fileToo`, which asks about the file's own mark
   * whatever the entries are. Reads only.
   */
  async newerMarks(
    next: Pick<StoredPlanning, "milestones" | "decisions">,
    fileToo = false,
  ): Promise<readonly RecordProblem[]> {
    const text = await this.text();
    const current = this.checked(text);
    const value = this.validated(next);
    const { raw, changes } = this.merged(text, current, value);
    return changes || fileToo ? this.newer(raw, current, value) : [];
  }
  /** OTSK-714: throws `WriteLockHeldError` now if the lock cannot be taken. */
  async probeWriteLock(): Promise<void> {
    await mkdir(dirname(this.path()), { recursive: true });
    await acquireWriteLock(this.lockPath(), 500);
    await releaseWriteLock(this.lockPath());
  }
  async write(request: Parameters<PlanningRepository["write"]>[0]) {
    if (this.partial) throw new Error("partial_reader_cannot_write");
    if (!request.operationId.trim())
      throw new RecordValidationError("operation_id_required");
    await mkdir(dirname(this.path()), { recursive: true });
    const lockPath = this.lockPath();
    await acquireWriteLock(lockPath, 500);
    try {
      // OTSK-739: one read serves the strict check and the edit, so what is
      // edited is what was checked.
      const text = await this.text();
      const current = this.checked(text);
      if (this.revision(current) !== request.expectedRevision)
        return { kind: "conflict" as const };
      const value = this.validated(request);
      const { raw, document, changes } = this.merged(text, current, value);
      // Nothing to change: the file keeps its bytes.
      if (changes) {
        // OTSK-740: the last check, on what is stored, before the first byte.
        assertNoneNewer(this.newer(raw, current, value));
        const path = this.path();
        const { mode } = await backUpFile(path);
        await replaceFile(path, serialize(document, text), mode);
      }
      return {
        kind: "success" as const,
        revision: this.revision(
          this.validated(document as unknown as StoredPlanning),
        ),
      };
    } finally {
      await releaseWriteLock(lockPath);
    }
  }
}

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type Decision,
  decision,
  type Milestone,
  milestone,
} from "../../domain/planning/planning.ts";
import { LEGACY_DATA_DIRECTORY } from "../../domain/data-directory.ts";
import { RecordValidationError } from "../../domain/records.ts";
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

/** A single replace-on-success planning snapshot; unlike task lifecycle it has no cross-file move. */
export class LocalPlanningRepository implements PlanningRepository {
  constructor(
    private readonly root: string,
    /** OTSK-601: the active data directory (DEC-305 (11)). The composition
     * root resolves it; the legacy default keeps direct constructions --
     * tests and migration -- on the path they already name. */
    private readonly dataDirectory: string = LEGACY_DATA_DIRECTORY,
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
  private async stored(): Promise<StoredPlanning> {
    try {
      const value = JSON.parse(
        await readFile(this.path(), "utf8"),
      ) as StoredPlanning;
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
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT")
        return { milestones: [], decisions: [] };
      if (error instanceof RecordValidationError) throw error;
      throw new RecordValidationError("Invalid planning storage.");
    }
  }
  async read(): Promise<PlanningSnapshot> {
    const value = await this.stored();
    return { revision: this.revision(value), ...value };
  }
  /** OTSK-714: throws `WriteLockHeldError` now if the lock cannot be taken. */
  async probeWriteLock(): Promise<void> {
    await mkdir(dirname(this.path()), { recursive: true });
    await acquireWriteLock(this.lockPath(), 500);
    await releaseWriteLock(this.lockPath());
  }
  async write(request: Parameters<PlanningRepository["write"]>[0]) {
    if (!request.operationId.trim())
      throw new RecordValidationError("operation_id_required");
    await mkdir(dirname(this.path()), { recursive: true });
    const lockPath = this.lockPath();
    await acquireWriteLock(lockPath, 500);
    try {
      const current = await this.read();
      if (current.revision !== request.expectedRevision)
        return { kind: "conflict" as const };
      const value: StoredPlanning = {
        milestones: validateUniqueRecords(
          request.milestones.map(milestone),
          "milestone",
        ),
        decisions: validateUniqueRecords(
          request.decisions.map(decision),
          "decision",
        ),
      };
      const path = this.path();
      const temporary = `${path}.${crypto.randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(value)}\n`, "utf8");
      await rename(temporary, path);
      return { kind: "success" as const, revision: this.revision(value) };
    } finally {
      await releaseWriteLock(lockPath);
    }
  }
}

import type { Decision, Milestone } from "../domain/planning/planning.ts";
import type { RecordProblem } from "../domain/records.ts";

/** Complete planning state observed at one repository revision. */
export interface PlanningSnapshot {
  readonly revision: string;
  readonly milestones: readonly Milestone[];
  readonly decisions: readonly Decision[];
}

/** Persistence boundary required by planning application use cases. */
export interface PlanningRepository {
  read(): Promise<PlanningSnapshot>;
  /** OTSK-714: throws now if the write lock cannot be taken. */
  probeWriteLock?(): Promise<void>;
  /**
   * OTSK-740: the newer marks a write of `next` would be refused for; with
   * `fileToo`, the file's own mark even when nothing would change. Reads only.
   */
  newerMarks?(
    next: Pick<PlanningSnapshot, "milestones" | "decisions">,
    fileToo?: boolean,
  ): Promise<readonly RecordProblem[]>;
  write(request: {
    readonly expectedRevision: string;
    readonly milestones: readonly Milestone[];
    readonly decisions: readonly Decision[];
    readonly operationId: string;
  }): Promise<
    | { readonly kind: "success"; readonly revision: string }
    | { readonly kind: "conflict" }
  >;
}

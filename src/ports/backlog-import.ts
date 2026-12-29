import type { Decision, Milestone } from "../domain/planning/planning.ts";
import type { RecordProblem } from "../domain/records.ts";
import type { TaskLocation, TaskState } from "../domain/tasks/tasks.ts";

export interface BacklogImportRecord {
  readonly sourceFolder: string;
  readonly sourceIdentifier: string;
  readonly sourcePath: string;
  readonly contentFingerprint: string;
  readonly aliases: readonly string[];
  readonly rawMarkdown: string;
  readonly git: { readonly commit?: string; readonly blob?: string };
  readonly title: string;
  readonly status?: string;
  readonly priority?: string;
  readonly type?: string;
  readonly assignees: readonly string[];
  readonly labels: readonly string[];
  readonly ordinal?: number;
  readonly parentTaskId?: string;
  readonly dependencies: readonly string[];
  readonly milestone?: string;
  readonly acceptanceCriteria: readonly {
    readonly index: number;
    readonly text: string;
    readonly checked: boolean;
  }[];
  readonly definitionOfDone: readonly {
    readonly index: number;
    readonly text: string;
    readonly checked: boolean;
  }[];
  readonly implementationPlan?: string;
  readonly implementationNotes?: string;
  readonly finalSummary?: string;
  readonly comments: readonly {
    readonly index: number;
    readonly body: string;
    readonly author?: string;
    readonly createdAt?: string;
  }[];
  readonly references: readonly string[];
  readonly documentation: readonly string[];
  readonly modifiedFiles: readonly string[];
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface BacklogImportSource {
  readSnapshot(): Promise<{
    readonly fingerprint: string;
    readonly records: readonly BacklogImportRecord[];
    readonly crossFolderDuplicateIds: readonly string[];
  }>;
}

export interface PublicTaskRepository {
  readAll(): Promise<{
    readonly revision: string;
    readonly taskRecords: readonly {
      readonly task: TaskState;
      readonly location: TaskLocation;
    }[];
  }>;
  write(request: {
    readonly task: TaskState;
    readonly expectedRevision: string;
    readonly operationId: string;
    readonly ownedPaths: readonly string[];
  }): Promise<
    | { readonly kind: "success"; readonly revision: string }
    | { readonly kind: "conflict" }
  >;
  writeLifecycle(request: {
    readonly expectedRevision: string;
    readonly operationId: string;
    readonly ownedPaths: readonly string[];
    readonly taskChanges: readonly {
      readonly taskId: string;
      readonly location: TaskLocation;
      readonly remove: true;
    }[];
    readonly draftChanges: readonly [];
  }): Promise<
    | { readonly kind: "success"; readonly revision: string }
    | { readonly kind: "conflict" }
  >;
}

export interface MigrationTransactionRequest {
  readonly expectedTaskRevision: string;
  readonly expectedPlanningRevision: string;
  readonly operationId: string;
  readonly ownedPaths: readonly string[];
  readonly taskChanges: readonly (
    | { readonly task: TaskState; readonly location: TaskLocation }
    | {
        readonly taskId: string;
        readonly location: TaskLocation;
        readonly remove: true;
      }
  )[];
  readonly milestones: readonly Milestone[];
  readonly decisions: readonly Decision[];
}

export interface MigrationTransactionSuccess {
  readonly kind: "success";
  readonly revision: string;
  readonly operationId: string;
  readonly taskIds: readonly string[];
  readonly removedTaskIds: readonly string[];
  readonly milestoneIds: readonly string[];
}

export interface MigrationTransactionConflict {
  readonly kind: "conflict";
  readonly expectedRevision: string;
  readonly actualRevision: string;
  readonly operationId: string;
  readonly ownedPaths: readonly string[];
}

export type MigrationTransactionResult =
  | MigrationTransactionSuccess
  | MigrationTransactionConflict;

export interface MigrationTransactionRepository extends PublicTaskRepository {
  /** OTSK-714: throws now if the write lock cannot be taken. */
  probeWriteLock?(): Promise<void>;
  /** OTSK-742: a dead command left a journal, which the next write settles. */
  hasJournal?(): Promise<boolean>;
  /**
   * OTSK-740: the newer marks of the stored records at these places, and of a
   * leftover journal. Reads only.
   */
  newerRecords?(
    places: readonly {
      readonly id: string;
      readonly location: TaskLocation | "drafts" | "archive/drafts";
    }[],
  ): Promise<readonly RecordProblem[]>;
  applyTransaction(
    request: MigrationTransactionRequest,
  ): Promise<MigrationTransactionResult>;
}

import { RecordValidationError } from "../../domain/records.ts";
import { type DraftState, draftState } from "../../domain/tasks/tasks.ts";
import { mergeList } from "./edit-patch.ts";
import { draftRevision } from "./record-revision.ts";
import type {
  LifecycleTaskRepository,
  LocatedDraft,
  TaskWriteConflict,
} from "./tasks.ts";

/** What `draft edit` can change. An absent member leaves the field as it is. */
export interface DraftEdit {
  readonly title?: string;
  readonly description?: string;
  readonly addLabels?: readonly string[];
  readonly removeLabels?: readonly string[];
  /** Replaces the whole list, as `--doc` does on `task edit`. */
  readonly documentation?: readonly string[];
}

export interface DraftRepository extends LifecycleTaskRepository {
  hasJournal(): Promise<boolean>;
  probeWriteLock(): Promise<void>;
}

export type DraftWriteResult =
  | { readonly kind: "success"; readonly draft: DraftState }
  | TaskWriteConflict;

/** OTSK-760: changes to ideas that exist already. */
export class DraftService {
  constructor(
    private readonly repository: DraftRepository,
    private readonly dataDirectory: string,
  ) {}

  /** Edits an idea where it is, archived or not, as `task edit` does a task. */
  async edit(
    id: string,
    edit: DraftEdit,
    operationId: string,
    ifRevision?: string,
  ): Promise<DraftWriteResult> {
    const { snapshot, current } = await this.open(id);
    const refused = precondition(current, ifRevision, operationId);
    if (refused) return refused;
    const stored = current.draft;
    const draft = draftState({
      ...stored,
      ...(edit.title !== undefined ? { title: edit.title } : {}),
      ...(edit.description !== undefined
        ? { description: edit.description }
        : {}),
      ...(edit.addLabels?.length || edit.removeLabels?.length
        ? {
            labels: mergeList(
              stored.labels,
              edit.addLabels,
              edit.removeLabels,
              { recordId: stored.id, flag: "--remove-label" },
            ),
          }
        : {}),
      ...(edit.documentation !== undefined
        ? { documentation: edit.documentation }
        : {}),
    });
    const result = await this.repository.writeLifecycle({
      expectedRevision: snapshot.revision,
      operationId,
      ownedPaths: [this.path(current.location, id)],
      taskChanges: [],
      draftChanges: [{ draft, location: current.location }],
    });
    return result.kind === "success" ? { kind: "success", draft } : result;
  }

  /** Brings an archived idea back, with the record it was archived with. */
  async restore(
    id: string,
    operationId: string,
    ifRevision?: string,
  ): Promise<DraftWriteResult> {
    const { snapshot, current, settledJournal } = await this.open(id);
    const refused = precondition(current, ifRevision, operationId);
    if (refused) return refused;
    if (current.location === "drafts") {
      // A restore stopped between its two file steps has just been finished
      // by the journal's settle: the idea is already where it belongs.
      if (settledJournal && ifRevision === undefined)
        return { kind: "success", draft: current.draft };
      throw new RecordValidationError("draft_not_archived");
    }
    const result = await this.repository.writeLifecycle({
      expectedRevision: snapshot.revision,
      operationId,
      ownedPaths: [this.path("archive/drafts", id), this.path("drafts", id)],
      taskChanges: [],
      draftChanges: [
        { draftId: id, location: "archive/drafts", remove: true },
        { draft: current.draft, location: "drafts" },
      ],
    });
    return result.kind === "success"
      ? { kind: "success", draft: current.draft }
      : result;
  }

  private async open(id: string) {
    // A command stopped between its two file steps leaves the idea in both
    // folders, which no read accepts. Its journal is settled first.
    let settledJournal = false;
    if (await this.repository.hasJournal()) {
      await this.repository.probeWriteLock();
      settledJournal = true;
    }
    const snapshot = await this.repository.readAll();
    const current = snapshot.drafts?.find((record) => record.draft.id === id);
    if (!current) throw new RecordValidationError("draft_not_found");
    return { snapshot, current, settledJournal };
  }

  private path(location: LocatedDraft["location"], id: string): string {
    return `${this.dataDirectory}/${location}/${id}.json`;
  }
}

function precondition(
  current: LocatedDraft,
  ifRevision: string | undefined,
  operationId: string,
): TaskWriteConflict | undefined {
  if (ifRevision === undefined) return undefined;
  const actualRevision = draftRevision(current);
  if (ifRevision === actualRevision) return undefined;
  return {
    kind: "conflict",
    code: "revision_precondition_failed",
    expectedRevision: ifRevision,
    actualRevision,
    operationId,
    ownedPaths: [],
  };
}

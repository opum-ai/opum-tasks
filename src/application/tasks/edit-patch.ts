import { RecordValidationError } from "../../domain/records.ts";
import type { TaskCheckItem, TaskState } from "../../domain/tasks/tasks.ts";

/**
 * QCLI-297. A removal that matched nothing, raised where the removal is
 * applied rather than reported as an unchanged list at exit 0.
 *
 * Quest had two removal vocabularies with OPPOSITE miss behaviour: the
 * ordinal-addressed checklist family (`--remove-ac` and friends) threw
 * `check_index_out_of_range`, while every text- and id-addressed removal
 * filtered by exact equality and discarded a non-matching value silently --
 * exit 0, `kind=task.updated`, an unchanged list. An agent that had learned
 * the loud one reasonably tried the same shape on the quiet one and was told
 * its edit succeeded.
 *
 * The message is composed HERE, not mapped from a bare code at the CLI
 * boundary, because two things have to survive being lifted out of context
 * one line at a time (both asked for by the consumers who hit this):
 *
 * - The unmatched value is delimited with `JSON.stringify`, so a miss caused
 *   by a trailing space or a tab is VISIBLE. That case is the whole reason
 *   loud beats a payload count: the caller cannot see the difference unaided,
 *   and the natural defensive check ("is the value I asked to remove absent
 *   from the returned record?") returns TRUE on it -- it confirms the failure
 *   AS a success, because the value passed was never in the list under any
 *   outcome.
 * - The record id is named, because a consumer running a multi-record edit
 *   (lore's `link`/`unlink`/`rename` capture one error line per task) would
 *   otherwise carry a line that cannot say which record it was about.
 */
export class RemovalValueNotFoundError extends RecordValidationError {
  constructor(
    readonly recordId: string,
    readonly flag: string,
    readonly values: readonly string[],
  ) {
    super(
      `${recordId} ${flag}: no entry matches ${values.map((value) => JSON.stringify(value)).join(", ")}. Nothing was removed.`,
    );
  }
}

/** Public tracker edit vocabulary (QCLI-97.11.6) owned by the application layer. */
export interface EditPatchVocabulary {
  readonly status?: string;
  readonly title?: string;
  readonly priority?: string;
  readonly type?: string;
  readonly ordinal?: number;
  readonly summary?: string;
  readonly description?: string;
  readonly finalSummary?: string;
  /**
   * Final-summary retirement and extension (QCLI-149).
   *
   * `clearFinalSummary` is exactly `clearAcceptanceCriteria`'s shape: exclusive
   * with any value. Note it leaves `""` rather than removing the field, unlike
   * `clearParent` and `clearMilestone` which set it undefined — that matches
   * `--final-summary ""`, which already produced this state.
   *
   * `appendFinalSummary` is named after Backlog's `--append-final-summary`,
   * which is what this is parity with; Quest spells its list equivalents
   * `addPlan`/`addNotes`. It also behaves differently from them, deliberately:
   * see {@link foldFinalSummary}.
   */
  readonly clearFinalSummary?: boolean;
  readonly appendFinalSummary?: readonly string[];
  readonly labels?: readonly string[];
  readonly addLabels?: readonly string[];
  readonly removeLabels?: readonly string[];
  /**
   * OTSK-691 (DEC-317 (a53)(ii)): removes one stored alias by exact text --
   * the one CLI repair for a duplicate alias a merge left on two tasks.
   * Aliases are an ordinary non-empty string list with no minimum (a task
   * may hold zero) and unique by folded key within a task; a task's canonical
   * id is not one of them and stays resolvable after any alias, including a
   * redundant own-id entry, is removed. Like every other by-value removal the
   * text must match the stored alias EXACTLY and a miss fails loud (QCLI-297).
   */
  readonly removeAliases?: readonly string[];
  readonly documentation?: readonly string[];
  readonly plan?: readonly string[];
  readonly addPlan?: readonly string[];
  readonly removePlan?: readonly string[];
  readonly implementationNotes?: readonly string[];
  readonly addNotes?: readonly string[];
  readonly removeNotes?: readonly string[];
  readonly comments?: readonly unknown[];
  readonly addComments?: readonly unknown[];
  readonly removeComments?: readonly string[];
  readonly acceptanceCriteria?: readonly (
    | string
    | {
        readonly index: number;
        readonly text: string;
        readonly checked: boolean;
      }
  )[];
  readonly definitionOfDone?: readonly (
    | string
    | {
        readonly index: number;
        readonly text: string;
        readonly checked: boolean;
      }
  )[];
  /**
   * Checklist append (OTSK-323). Each value becomes a new, UNCHECKED entry at
   * the END of the existing list; existing entries keep their text, order,
   * `index` and `position` untouched, so a caller can add one criterion
   * without restating (and risking a clobber of) the whole list.
   *
   * Composition is fixed and tested:
   * - with a replacement (`acceptanceCriteria`/`definitionOfDone`): the
   *   replacement supplies the base and appended entries follow it, matching
   *   the replace-then-add rule `mergeList` applies to the other list fields
   *   (QCLI-150). The replacement still faces {@link assertNoCheckedLoss}.
   * - with index operations (`check*`/`uncheck*`/`remove*`): positions resolve
   *   against the existing list AS READ, before the append. Appended entries
   *   are not addressable by position in the same edit (a position past the
   *   old length is `check_index_out_of_range`), and the survivors keep their
   *   relative order with the appended entries after them.
   * - with `clear*`: refused with `check_operation_conflict`, because clear is
   *   exclusive with every other edit to the same checklist, as it already was
   *   with replacement and index operations.
   * - with a replacement AND index operations: still refused with
   *   `check_operation_conflict` even when an append is also present.
   *
   * Every supplied value is appended literally, in the order given (an empty
   * or repeated text is kept, not deduplicated or dropped).
   */
  readonly addAcceptanceCriteria?: readonly string[];
  readonly addDefinitionOfDone?: readonly string[];
  /**
   * Index-addressed checklist operations (QCLI-138). Positions are 1-based on
   * this public surface, matching the tracker vocabulary Quest is at parity
   * with; the domain {@link TaskCheckItem} index stays 0-based. Addressing one
   * entry keeps the other entries byte-identical, so two editors checking
   * different boxes no longer overwrite each other the way two wholesale
   * `acceptanceCriteria` replacements do.
   */
  readonly checkAcceptanceCriteria?: readonly number[];
  readonly uncheckAcceptanceCriteria?: readonly number[];
  readonly removeAcceptanceCriteria?: readonly number[];
  readonly clearAcceptanceCriteria?: boolean;
  readonly checkDefinitionOfDone?: readonly number[];
  readonly uncheckDefinitionOfDone?: readonly number[];
  readonly removeDefinitionOfDone?: readonly number[];
  readonly clearDefinitionOfDone?: boolean;
  readonly addDependencies?: readonly string[];
  readonly removeDependencies?: readonly string[];
  readonly parentId?: string;
  readonly clearParent?: boolean;
  readonly milestoneId?: string;
  readonly clearMilestone?: boolean;
  readonly addAssignees?: readonly string[];
  readonly removeAssignees?: readonly string[];
  readonly addReferences?: readonly string[];
  readonly removeReferences?: readonly string[];
  readonly addModifiedFiles?: readonly string[];
  readonly removeModifiedFiles?: readonly string[];
}

/**
 * Single source of truth for folding the public tracker edit vocabulary
 * (replace / add / remove / clear) into one deterministic domain patch
 * against a task's current state (QCLI-97.11.6 vocabulary, QCLI-122 batch).
 * Both the ordinary `task edit` dispatch and the batch executor consume this
 * fold so the two transports cannot drift.
 */
export function foldEditPatch(
  current: TaskState,
  patch: EditPatchVocabulary,
  resolveStatus: (status: string) => TaskState["status"],
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  // QCLI-297: every removal error names the record it was about, so a single
  // error line lifted into a multi-record report stays self-contained.
  const recordId = current.id;
  if (patch.status !== undefined) next.status = resolveStatus(patch.status);
  // Plain scalar replaces. The domain has always carried these (TaskState
  // title/priority/type/ordinal); only the public edit vocabulary omitted them,
  // which left a typo in a title permanently unfixable (QCLI-133).
  if (patch.title !== undefined) next.title = patch.title;
  // QCLI-539: an empty priority CLEARS the field, as the vocabulary check has
  // always documented ("an empty value (which clears the field)"). Storing the
  // empty string left a key outside every configured set and no way back.
  if (patch.priority !== undefined)
    next.priority = patch.priority === "" ? undefined : patch.priority;
  if (patch.type !== undefined) next.type = patch.type;
  if (patch.ordinal !== undefined) next.ordinal = patch.ordinal;
  if (patch.summary !== undefined) next.summary = patch.summary;
  if (patch.description !== undefined) next.description = patch.description;
  const finalSummary = foldFinalSummary(
    current.finalSummary,
    patch.finalSummary,
    patch.clearFinalSummary,
    patch.appendFinalSummary,
  );
  if (finalSummary !== undefined) next.finalSummary = finalSummary;
  // Replace-plus-add COMPOSES for these four list families (QCLI-150): a
  // wholesale replacement supplies the base in place of `current`, and any
  // add/remove given in the same patch still applies on top of it. See
  // mergeList's own doc comment for the exact rule.
  if (
    patch.labels !== undefined ||
    patch.addLabels?.length ||
    patch.removeLabels?.length
  )
    next.labels = mergeList(
      patch.labels ?? current.labels,
      patch.addLabels,
      patch.removeLabels,
      { recordId, flag: "--remove-label" },
    );
  if (patch.removeAliases?.length)
    next.aliases = mergeList(current.aliases, undefined, patch.removeAliases, {
      recordId,
      flag: "--remove-alias",
    });
  if (patch.documentation !== undefined)
    next.documentation = patch.documentation;
  if (
    patch.plan !== undefined ||
    patch.addPlan?.length ||
    patch.removePlan?.length
  )
    next.plan = mergeList(
      patch.plan ?? current.plan,
      patch.addPlan,
      patch.removePlan,
      { recordId, flag: "--remove-plan" },
    );
  if (
    patch.implementationNotes !== undefined ||
    patch.addNotes?.length ||
    patch.removeNotes?.length
  )
    next.implementationNotes = mergeList(
      patch.implementationNotes ?? current.implementationNotes,
      patch.addNotes,
      patch.removeNotes,
      { recordId, flag: "--remove-note" },
    );
  if (
    patch.comments !== undefined ||
    patch.addComments?.length ||
    patch.removeComments?.length
  )
    next.comments = mergeComments(
      patch.comments ?? current.comments,
      patch.addComments,
      patch.removeComments,
      { recordId, flag: "--remove-comment" },
      // OTSK-738: only a wholesale replacement matches stored comments by id.
      patch.comments !== undefined ? current.comments : undefined,
    );
  const acceptanceCriteria = foldCheckList(
    current.acceptanceCriteria,
    patch.acceptanceCriteria,
    patch.clearAcceptanceCriteria,
    patch.removeAcceptanceCriteria,
    patch.checkAcceptanceCriteria,
    patch.uncheckAcceptanceCriteria,
    patch.addAcceptanceCriteria,
  );
  if (acceptanceCriteria !== undefined)
    next.acceptanceCriteria = acceptanceCriteria;
  const definitionOfDone = foldCheckList(
    current.definitionOfDone,
    patch.definitionOfDone,
    patch.clearDefinitionOfDone,
    patch.removeDefinitionOfDone,
    patch.checkDefinitionOfDone,
    patch.uncheckDefinitionOfDone,
    patch.addDefinitionOfDone,
  );
  if (definitionOfDone !== undefined) next.definitionOfDone = definitionOfDone;
  if (patch.addDependencies?.length || patch.removeDependencies?.length)
    next.dependencies = mergeList(
      current.dependencies,
      patch.addDependencies,
      patch.removeDependencies,
      { recordId, flag: "--remove-dependency" },
    );
  if (patch.parentId !== undefined) next.parentId = patch.parentId;
  else if (patch.clearParent === true) next.parentId = undefined;
  if (patch.milestoneId !== undefined) next.milestoneId = patch.milestoneId;
  else if (patch.clearMilestone === true) next.milestoneId = undefined;
  if (patch.addAssignees?.length || patch.removeAssignees?.length)
    next.assignees = mergeList(
      current.assignees ?? [],
      patch.addAssignees,
      patch.removeAssignees,
      { recordId, flag: "--remove-assignee" },
    );
  if (patch.addReferences?.length || patch.removeReferences?.length)
    next.references = mergeList(
      current.references ?? [],
      patch.addReferences,
      patch.removeReferences,
      { recordId, flag: "--remove-reference" },
    );
  if (patch.addModifiedFiles?.length || patch.removeModifiedFiles?.length)
    next.modifiedFiles = mergeList(
      current.modifiedFiles ?? [],
      patch.addModifiedFiles,
      patch.removeModifiedFiles,
      { recordId, flag: "--remove-modified-file" },
    );
  return next;
}

/** Where a removal came from, so the error can name the record and the flag
 * the caller actually typed rather than an internal field name (QCLI-297). */
export interface RemovalSite {
  readonly recordId: string;
  readonly flag: string;
}

/**
 * QCLI-297. Raises {@link RemovalValueNotFoundError} for every removal value
 * that matches nothing, checked against the list BEFORE anything is filtered.
 *
 * All unmatched values in one flag are reported together rather than the
 * first alone: a caller passing three values wants to know which of them are
 * wrong, and failing on the first would hand back one miss per round trip.
 *
 * The predicate is passed in because identity differs by list -- exact string
 * equality for the seven text lists, comment id for comments -- while the
 * rule ("a removal that removes nothing is an error, not a no-op") is one
 * rule and belongs in one place. This runs inside the fold, so `task edit`
 * and `task edit-batch` cannot drift: the batch path reports it per item.
 */
function assertEveryRemovalMatched(
  removed: readonly string[] | undefined,
  matches: (value: string) => boolean,
  site: RemovalSite,
): void {
  if (!removed?.length) return;
  const unmatched = [...new Set(removed)].filter((value) => !matches(value));
  if (unmatched.length > 0)
    throw new RemovalValueNotFoundError(site.recordId, site.flag, unmatched);
}

/**
 * Folds the public replace/add/remove/clear vocabulary into one deterministic
 * list value: `current` minus removed, then new entries not already present.
 *
 * For labels, plan, implementationNotes and comments, `current` here may
 * already be a same-patch wholesale replacement rather than the task's prior
 * value (QCLI-150) — the caller substitutes the replacement in before
 * calling, so replace-plus-add COMPOSES exactly like {@link foldFinalSummary}
 * rather than silently dropping the add. This differs from
 * {@link foldCheckList}, which rejects replacement combined with an index
 * operation outright because an index addresses positions the caller never
 * saw the replacement assign.
 */
export function mergeList(
  current: readonly string[],
  added: readonly string[] | undefined,
  removed: readonly string[] | undefined,
  site: RemovalSite,
): readonly string[] {
  const dropped = new Set(removed ?? []);
  assertEveryRemovalMatched(removed, (value) => current.includes(value), site);
  const result = current.filter((value) => !dropped.has(value));
  for (const value of added ?? [])
    if (!result.includes(value)) result.push(value);
  return result;
}

/** Comment identity is the comment id; add appends unseen comments in order. */
function mergeComments(
  current: readonly unknown[],
  added: readonly unknown[] | undefined,
  removed: readonly string[] | undefined,
  site: RemovalSite,
  /** OTSK-738: the stored list, only when `current` is a wholesale replacement. */
  replaced: readonly unknown[] | undefined,
): readonly unknown[] {
  const dropped = new Set(removed ?? []);
  const isCommentId = (comment: unknown): boolean =>
    !!comment &&
    typeof comment === "object" &&
    typeof (comment as { id?: unknown }).id === "string";
  const commentIds = new Set(
    current
      .filter(isCommentId)
      .map((comment) => (comment as { id: string }).id),
  );
  assertEveryRemovalMatched(removed, (value) => commentIds.has(value), site);
  // OTSK-738: a replacement that restates a stored comment's id keeps the
  // stored comment's unknown fields, with the typed known fields winning; a
  // comment whose id is not stored is new and carries only what was typed.
  const enriched =
    replaced === undefined
      ? current
      : current.map((comment) => {
          const id = isCommentId(comment)
            ? (comment as { id: string }).id
            : undefined;
          if (id === undefined) return comment;
          const stored = replaced.find(
            (candidate) =>
              isCommentId(candidate) && (candidate as { id: string }).id === id,
          );
          return stored === undefined
            ? comment
            : { ...(stored as object), ...(comment as object) };
        });
  const result = enriched.filter((comment) => {
    const id = isCommentId(comment) ? (comment as { id: string }).id : "";
    return !dropped.has(id);
  });
  for (const comment of added ?? [])
    if (!result.includes(comment)) result.push(comment);
  return result;
}

/**
 * Folds the wholesale replacement, the index-addressed checklist operations
 * and the append list into one checklist value, or `undefined` when the patch
 * touches none of them.
 *
 * Index operations address the task's current list at its 1-based positions.
 * Removals, checks and unchecks all resolve against that one snapshot, so the
 * outcome never depends on operation order, and the survivors are re-indexed
 * exactly once at the end. The snapshot is the state the caller is about to
 * write against — the batch session's locked read, or the revision the single
 * `task edit` path passes to its compare-and-set write — so a racing writer
 * loses the CAS rather than silently reverting an entry it never addressed.
 * A wholesale replacement is passed through untouched so its authored indexes
 * still face the domain's own validation.
 *
 * Appends (OTSK-323) add unchecked entries after the base list and never
 * disturb existing entries' text, positions or checked state. They compose
 * with a replacement (the replacement is the base) and with index operations
 * (positions resolve against the existing list as read; appended entries are
 * not addressable in the same edit, because a position past the old length is
 * out of range). A replacement combined with index operations is still the
 * lost-update shape this vocabulary exists to remove and stays refused, and
 * `clear` remains exclusive with every other checklist operation — including
 * append — under `check_operation_conflict`.
 */
function foldCheckList(
  current: readonly (string | TaskCheckItem)[],
  replacement: readonly (string | TaskCheckItem)[] | undefined,
  clear: boolean | undefined,
  removed: readonly number[] | undefined,
  checked: readonly number[] | undefined,
  unchecked: readonly number[] | undefined,
  appended: readonly string[] | undefined,
): readonly (string | TaskCheckItem)[] | undefined {
  const addressed =
    (removed?.length ?? 0) > 0 ||
    (checked?.length ?? 0) > 0 ||
    (unchecked?.length ?? 0) > 0;
  const additions = appended ?? [];
  // Clear is mutually exclusive with every other edit to this checklist: silently
  // merging it with a replacement, index operations or an append would hand
  // back a list neither editor asked for, which is exactly the lost-update
  // shape this vocabulary exists to remove.
  if (clear === true) {
    if (addressed || replacement !== undefined || additions.length > 0)
      throw new RecordValidationError("check_operation_conflict");
    return [];
  }
  if (!addressed) {
    if (replacement !== undefined) {
      assertNoCheckedLoss(current, replacement);
      return withAppendedEntries(
        carryCheckListExtras(current, replacement),
        additions,
      );
    }
    if (additions.length === 0) return undefined;
    return withAppendedEntries(reindex(current), additions);
  }
  if (replacement !== undefined)
    throw new RecordValidationError("check_operation_conflict");
  const base = reindex(current);
  const drop = positions(removed, base.length);
  const check = positions(checked, base.length);
  const uncheck = positions(unchecked, base.length);
  for (const position of check)
    if (uncheck.has(position))
      throw new RecordValidationError("check_index_conflict");
  // Removing a position and also (un)checking it are contradictory requests
  // about the same entry; applying removal and discarding the checkmark would
  // silently honour only one of them.
  for (const position of [...check, ...uncheck])
    if (drop.has(position))
      throw new RecordValidationError("check_index_conflict");
  return withAppendedEntries(
    reindex(
      base
        .map((item, offset) => ({ item, position: offset + 1 }))
        .filter(({ position }) => !drop.has(position))
        .map(({ item, position }) => {
          if (check.has(position)) return { ...item, checked: true };
          if (uncheck.has(position)) return { ...item, checked: false };
          return item;
        }),
    ),
    additions,
  );
}

/**
 * Appends each value as one unchecked checklist item after `base` (OTSK-323).
 * `base` is left as authored so a replacement's explicit `{index,...}` entries
 * still face the domain's `check_item_index_mismatch` validation rather than
 * being silently re-indexed here; the new items carry the indexes that follow
 * the base length, in the order given. Returns `base` untouched when nothing
 * is appended.
 */
function withAppendedEntries(
  base: readonly (string | TaskCheckItem)[],
  appended: readonly string[],
): readonly (string | TaskCheckItem)[] {
  if (appended.length === 0) return base;
  return [
    ...base,
    ...appended.map((text, offset) => ({
      index: base.length + offset,
      text,
      checked: false,
    })),
  ];
}

/**
 * QCLI-313 / DEC-5. A wholesale checklist replacement drops whatever it does
 * not restate, and a BARE STRING restates no checked state at all -- so
 * `--acceptance-criteria '["a","b"]'` over a list with boxes ticked silently
 * unticked them, at exit 0 with `kind=task.updated` and an empty stderr.
 *
 * Three independent agent callers reached for that form within hours on
 * 2026-09-15, none of them knowing the `{index,text,checked}` form existed:
 * `quest manifest --json` advertised only `json-array`, and the object form
 * appeared nowhere in the CLI's output except the usage error for an object
 * array missing `index`. One caller reaching for the destructive path is a
 * caller mistake; three is the DISCOVERABLE path being the destructive one.
 *
 * The refusal fires IF AND ONLY IF a currently-checked position is replaced by
 * a BARE STRING -- so the refusal and the SILENT loss are the same event, with
 * no false refusals and no silent losses. A list with nothing checked has
 * nothing to lose and is replaced exactly as before, which covers every
 * creation and every existing caller who was never at risk.
 *
 * The test is on what the replacement CARRIES, not on the outcome, and that
 * distinction is the whole escape hatch: an entry that says `checked: false`
 * has stated its intent and is honoured, while a bare string has said nothing
 * and would have the box cleared out from under it. An outcome-based test --
 * refuse whenever a ticked box ends up unticked -- reads as equivalent and is
 * not: it refuses the deliberate reset too, leaving no way to express one.
 * Written that way first, and caught by running the deliberate-reset case
 * rather than by re-reading the rule, which had looked obviously correct.
 *
 * A checked position with NO entry opposite it is a removal, not a silent
 * clear: the item is gone, so there is no box left to preserve, and
 * `--remove-ac` says the same thing more precisely.
 *
 * Deliberately NOT a new flag. Resetting a box on purpose is already
 * expressible -- pass the object form with `checked: false` -- and the refusal
 * names that spelling, which closes the discoverability gap at the one moment
 * the caller is certainly reading. See DEC-5 for the alternatives weighed:
 * preserve-by-position is silent in the other direction and quietly redefines
 * an operation the contract already documents, and an unconditional refusal
 * breaks the harmless majority.
 */
function assertNoCheckedLoss(
  current: readonly (string | TaskCheckItem)[],
  replacement: readonly (string | TaskCheckItem)[],
): void {
  const before = reindex(current);
  // Cheap and, more to the point, exact: with nothing ticked there is no
  // state a replacement could destroy, so this is not a fast path around the
  // rule -- it IS the rule.
  if (!before.some((item) => item.checked)) return;
  for (const [offset, item] of before.entries())
    if (item.checked && typeof replacement[offset] === "string")
      throw new RecordValidationError("check_replacement_clears_checked");
}

/** Normalizes a legacy-or-item checklist to positionally indexed items. */
function reindex(
  list: readonly (string | TaskCheckItem)[],
): readonly TaskCheckItem[] {
  return list.map((entry, index) => {
    if (typeof entry === "string")
      return { index, text: entry, checked: false };
    // OTSK-738: spread first, so an entry's unknown fields ride the new index.
    return { ...entry, index };
  });
}

/**
 * OTSK-738: a wholesale checklist replacement keeps each stored element's
 * unknown fields when its text is restated exactly, as an item or as a plain
 * text. The match is by exact text, each stored element used once, in order; a
 * reworded element is new. A plain text stays a plain text unless the stored
 * element it restates has a field to keep, and then it is unchecked, as a
 * plain text always is.
 */
function carryCheckListExtras(
  current: readonly (string | TaskCheckItem)[],
  replacement: readonly (string | TaskCheckItem)[],
): readonly (string | TaskCheckItem)[] {
  const unused: (string | TaskCheckItem | undefined)[] = [...current];
  const textOf = (entry: string | TaskCheckItem) =>
    typeof entry === "string" ? entry : entry.text;
  return replacement.map((entry, index) => {
    const text = textOf(entry);
    const match = unused.findIndex(
      (candidate) => candidate !== undefined && textOf(candidate) === text,
    );
    if (match < 0) return entry;
    const stored = unused[match] as string | TaskCheckItem;
    unused[match] = undefined;
    if (typeof stored === "string") return entry;
    if (typeof entry !== "string")
      return {
        ...stored,
        index: entry.index,
        text: entry.text,
        checked: entry.checked,
      };
    const known = new Set(["index", "text", "checked"]);
    return Object.keys(stored).every((key) => known.has(key))
      ? entry
      : { ...stored, index, checked: false };
  });
}

/** Validates 1-based public positions against the base list length. */
function positions(
  values: readonly number[] | undefined,
  length: number,
): ReadonlySet<number> {
  const result = new Set<number>();
  for (const value of values ?? []) {
    if (!Number.isInteger(value) || value < 1 || value > length)
      throw new RecordValidationError("check_index_out_of_range");
    result.add(value);
  }
  return result;
}

/**
 * Folds the final-summary replacement, clear and append into one value, or
 * `undefined` when the patch touches none of them.
 *
 * A replacement and an append COMPOSE, in that order, so one command can
 * rewrite a summary and extend it. That is deliberately unlike the list fields
 * above, where a replacement short-circuits and any add is dropped — silently
 * discarding what the caller asked for is a lost-update shape, and there is no
 * reason to repeat it here. It is also unlike {@link foldCheckList}, which
 * rejects the combination outright because an index operation against a list
 * the same command replaced addresses positions the caller never saw.
 *
 * Appending joins with a blank line: a summary extended after review reads as
 * a second paragraph, not a run-on sentence.
 *
 * `clear` stays exclusive, for {@link foldCheckList}'s reason — combining it
 * with a value asks for two different outcomes at once.
 */
function foldFinalSummary(
  current: string | undefined,
  replacement: string | undefined,
  clear: boolean | undefined,
  appended: readonly string[] | undefined,
): string | undefined {
  // Empty appends contribute nothing, so drop them before deciding whether
  // this patch touches the field at all.
  const additions = (appended ?? []).filter((part) => part.length > 0);
  if (clear === true) {
    if (replacement !== undefined || (appended?.length ?? 0) > 0)
      throw new RecordValidationError("final_summary_operation_conflict");
    return "";
  }
  if (additions.length === 0) return replacement;
  // trimEnd so a stored summary already ending in a newline does not turn one
  // blank line into two.
  const base = (replacement ?? current ?? "").trimEnd();
  return base.length === 0
    ? additions.join("\n\n")
    : [base, ...additions].join("\n\n");
}

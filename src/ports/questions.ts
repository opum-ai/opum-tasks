import type { Question } from "../domain/questions/questions.ts";

/** What one locked operation asks the repository to persist. */
export interface QuestionTransaction<T> {
  /** The record to write before the lock is released, if the operation writes. */
  readonly write?: Question;
  /** The value the operation returns to its caller. */
  readonly value: T;
}

/**
 * Persistence boundary for the question record store (QCLI-445). One record per
 * file at `.quest/questions/<id>.json` -- the shape opum-doc's design specifies
 * -- so unlike the single-file planning snapshot there is no cross-record
 * snapshot revision to compare and swap.
 *
 * Id allocation and the read-modify-write are made atomic by the store's own
 * inter-process lock (see `transact`), the same mechanism the task store uses,
 * so a concurrent ask cannot mint a duplicate id and a concurrent answer or
 * withdraw cannot lose a write -- the loser never overwrites: it reports
 * `question_not_open` (exit 6) when the record already moved, or throws
 * `WriteLockHeldError` (exit 5 `write_lock_held`) when the lock wait expires.
 */
export interface QuestionRepository {
  /** Every stored question, in ascending id order. */
  readAll(): Promise<readonly Question[]>;
  /** OTSK-764: the file that would hold this record, under the data
   * directory, for a write over several stores. */
  plannedWrite(record: Question): {
    readonly path: string;
    readonly content: string;
  };
  /**
   * OTSK-740: refuses if the stored record with this id carries a newer mark.
   * Called inside `transact`, before the change is worked out.
   */
  assertWritable?(id: string): Promise<void>;
  /**
   * Run one read-modify-write while holding the store lock. The callback is
   * handed the records read WHILE the lock is held; whatever it returns as
   * `write` is persisted before the lock is released. Rejects with
   * `WriteLockHeldError` when the lock cannot be taken within the wait budget.
   */
  transact<T>(
    operation: (
      records: readonly Question[],
    ) => Promise<QuestionTransaction<T>>,
  ): Promise<
    | { readonly kind: "success"; readonly value: T }
    | { readonly kind: "conflict" }
  >;
}

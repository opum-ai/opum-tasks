import type { z } from "zod";

import { cleanUnknownFields } from "../domain/clean-addresses.ts";
import {
  decisionSchema,
  milestoneSchema,
} from "../domain/planning/planning.ts";
import { questionRecordSchema } from "../domain/questions/questions.ts";
import { draftSchema, taskSchema } from "../domain/tasks/tasks.ts";

/**
 * OTSK-738: the record kinds the CLI shows, paired with the schema each kind
 * is checked against. The cli layer may not import domain, so the pairing
 * lives here; the walk itself is {@link cleanUnknownFields} beside the
 * schemas it consumes.
 */
export type RecordKind =
  | "task"
  | "draft"
  | "milestone"
  | "decision"
  | "question";

const RECORD_SCHEMAS: Record<RecordKind, z.ZodType> = {
  task: taskSchema,
  draft: draftSchema,
  milestone: milestoneSchema,
  decision: decisionSchema,
  question: questionRecordSchema,
};

/**
 * The display copy of a record: unknown field names, and every string beneath
 * an unknown field, cleaned with `cleanAddresses`; known fields exactly as
 * today. Runs before `--fields` picks columns, and never on a value that is
 * about to be stored (OTSK-738).
 */
export function cleanRecordForDisplay<T>(record: T, kind: RecordKind): T {
  return cleanUnknownFields(record, RECORD_SCHEMAS[kind]);
}

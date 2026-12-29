import { z } from "zod";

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

// The record check takes a gate event as it comes, so showing one needs its
// known fields named here.
const gateEventShape = z.looseObject({
  eventId: z.string(),
  operationId: z.string(),
  taskId: z.string(),
  kind: z.string(),
  gateId: z.string().optional(),
  definition: z
    .looseObject({
      id: z.string(),
      title: z.string(),
      blocking: z.boolean(),
      separatedFromActorId: z.string().optional(),
      requiresHumanJudgement: z.boolean(),
      requiredRole: z.string().optional(),
    })
    .optional(),
  evidence: z
    .looseObject({
      id: z.string(),
      reference: z.string(),
      actor: z.looseObject({
        id: z.string(),
        kind: z.string(),
        roles: z.array(z.string()),
        accountableHumanId: z.string().optional(),
      }),
      submittedAt: z.string(),
    })
    .optional(),
});

const RECORD_SCHEMAS: Record<RecordKind, z.ZodType> = {
  task: taskSchema.extend({ gateEvents: z.array(gateEventShape) }),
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

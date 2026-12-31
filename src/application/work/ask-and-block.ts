import {
  askQuestion,
  type Question,
  type QuestionAskInput,
} from "../../domain/questions/questions.ts";
import {
  assertNoneNewer,
  RecordConflictError,
  RecordValidationError,
} from "../../domain/records.ts";
import {
  activeBlockers,
  allTerminalStatuses,
  defaultLifecyclePolicy,
  findTask,
  type TaskState,
} from "../../domain/tasks/tasks.ts";
import type { QuestionRepository } from "../../ports/questions.ts";
import type { LocalTaskRepository } from "../tasks/local-task-repository.ts";
import { contentHash, type WriteFileStep, writeAll } from "./write-set.ts";

export interface AskAndBlockRequest {
  readonly id: string;
  /** The caller named the id; see `QuestionService.ask`. */
  readonly explicit: boolean;
  readonly input: QuestionAskInput & { readonly createdAt: string };
  readonly blocks: readonly string[];
  readonly actorId: string;
}

export interface AskAndBlockStores {
  /** The data directory. */
  readonly directory: string;
  readonly tasks: LocalTaskRepository;
  readonly questions: QuestionRepository;
  readonly step?: WriteFileStep;
}

/**
 * `question ask --blocks` (ODOC-734): the question and every task's block are
 * written, or nothing is. In the task it is the blocker entry `task block`
 * writes, so older versions understand it.
 */
export async function askAndBlock(
  stores: AskAndBlockStores,
  request: AskAndBlockRequest,
): Promise<{
  readonly question: Question;
  readonly blocks: readonly string[];
}> {
  const question = askQuestion(request.id, request.input);
  const at = request.input.createdAt;
  return stores.tasks.locked(async () => {
    const outcome = await stores.questions.transact(async (questions) => {
      if (questions.some((existing) => existing.id === question.id))
        throw request.explicit
          ? new RecordValidationError("question_already_exists")
          : new RecordConflictError("question_id_taken");
      await stores.questions.assertWritable?.(question.id);
      const snapshot = await stores.tasks.readAll();
      const finished = allTerminalStatuses(defaultLifecyclePolicy);
      const targets = new Map<string, TaskState>();
      for (const reference of request.blocks) {
        const selected = findTask(
          snapshot.taskRecords.map((record) => record.task),
          reference,
        );
        const record = snapshot.taskRecords.find(
          (entry) => entry.task.id === selected.id,
        );
        if (record?.location !== "tasks" || finished.includes(selected.status))
          throw new RecordValidationError(
            `Task ${selected.id} is finished or archived, so nothing can wait for it. Nothing was written.`,
          );
        targets.set(selected.id, record.task);
      }
      assertNoneNewer(
        await stores.tasks.newerRecords(
          [...targets.keys()].map((id) => ({ id, location: "tasks" })),
        ),
      );
      const writes = [];
      for (const task of targets.values()) {
        // A task left waiting by a dropped write for this id waits already.
        if (
          activeBlockers(task.blockers).some(
            (event) => event.blockId === question.id,
          )
        )
          continue;
        const path = `tasks/${task.id}.json`;
        const next: TaskState = {
          ...task,
          blockers: [
            ...task.blockers,
            {
              kind: "opened",
              blockId: question.id,
              actorId: request.actorId,
              at,
              reason: `Asked ${question.id}: ${question.title}`,
            },
          ],
          updatedAt: at,
        };
        writes.push({
          path,
          before: contentHash(await stores.tasks.storedText(task.id)),
          content: `${JSON.stringify(next)}\n`,
        });
      }
      writes.push({ ...stores.questions.plannedWrite(question), before: null });
      await writeAll(
        stores.directory,
        { question: question.id, at, writes },
        stores.step,
      );
      return { value: [...targets.keys()] };
    });
    if (outcome.kind === "conflict")
      throw new RecordConflictError("question_store_conflict");
    return { question, blocks: outcome.value };
  });
}

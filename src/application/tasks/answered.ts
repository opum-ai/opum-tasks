import type { Question } from "../../domain/questions/questions.ts";
import { activeBlockers, type TaskState } from "../../domain/tasks/tasks.ts";

/**
 * `task list --answered` (ODOC-734): the tasks In Progress whose question was
 * answered after the task's last change, so nobody has acted on the answer yet.
 *
 * A task's questions are the ones its uncleared blockers name, so a block
 * cleared with `task unblock` takes that question out. One such answer is
 * enough. Every task write advances `updatedAt`, so any later edit takes the
 * task off; `createdAt` stands in for a record that has no `updatedAt`, and a
 * record with neither is never listed, because no order can be told.
 */
export function answeredSinceLastChange<Task extends TaskState>(
  tasks: readonly Task[],
  questions: readonly Question[],
): readonly Task[] {
  const answeredAt = new Map<string, number>();
  for (const question of questions)
    if (question.status === "answered" && question.answer)
      answeredAt.set(question.id, Date.parse(question.answer.answeredAt));
  return tasks.filter((task) => {
    if (task.status !== "In Progress") return false;
    const changed = Date.parse(task.updatedAt ?? task.createdAt ?? "");
    // An unreadable time is NaN, and nothing compares greater than NaN.
    return activeBlockers(task.blockers).some(
      (event) => (answeredAt.get(event.blockId) ?? Number.NaN) > changed,
    );
  });
}

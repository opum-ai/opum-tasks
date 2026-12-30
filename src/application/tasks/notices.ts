/**
 * OTSK-766: what a task write tells the caller besides its result. Nothing
 * here refuses a write, and nothing is stored.
 */

import { allTerminalStatuses } from "../../domain/tasks/tasks.ts";
import { fold } from "./tasks.ts";

export interface AssignedWarning {
  readonly code: "assigned_to_others";
  readonly taskId: string;
  readonly assignees: readonly string[];
}

interface Assigned {
  readonly id: string;
  readonly assignees?: readonly string[];
}

interface Dependent {
  readonly id: string;
  readonly aliases?: readonly string[];
  readonly status: string;
  readonly dependencies?: readonly string[];
}

/** For an agent that is not among the assignees. Never for a person, and not
 * for a task that nobody is assigned to. The actor's id and the assignees
 * are compared by the same folded rule `task list --assignee` uses, so an
 * actor whose id spells a stored assignee differently is still the assignee;
 * the names shown stay as they are stored. */
export function assignedToOthers(
  task: Assigned,
  actor: { readonly id: string; readonly kind: string },
): AssignedWarning | undefined {
  const assignees = task.assignees ?? [];
  if (actor.kind === "human") return undefined;
  if (
    assignees.length === 0 ||
    assignees.some((assignee) => fold(assignee) === fold(actor.id))
  )
    return undefined;
  return { code: "assigned_to_others", taskId: task.id, assignees };
}

const COMMENT_KEYS = new Set(["comments", "addComments", "removeComments"]);
const ASSIGNEE_KEYS = ["assignees", "addAssignees", "removeAssignees"];

const given = (patch: object) =>
  Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);

/** An edit that only comments is not work on the task. */
export function onlyComments(patch: object): boolean {
  const keys = given(patch);
  return keys.length > 0 && keys.every((key) => COMMENT_KEYS.has(key));
}

/** True when the edit moves the assignment, so the result no longer says who
 * the task belonged to. */
export function changesAssignees(patch: object): boolean {
  return given(patch).some((key) => ASSIGNEE_KEYS.includes(key));
}

/** The unfinished tasks that depend on this one, by its id or an alias. The
 * finished test reads `allTerminalStatuses`, the same rule every other "is
 * this task finished" question uses, never a status literal. */
export function waitingFor(
  finished: { readonly id: string; readonly aliases?: readonly string[] },
  tasks: readonly Dependent[],
): readonly string[] {
  const names = new Set(
    [finished.id, ...(finished.aliases ?? [])].map((name) =>
      name.toLowerCase(),
    ),
  );
  const terminal = allTerminalStatuses();
  return tasks
    .filter(
      (task) =>
        task.id !== finished.id &&
        !terminal.includes(task.status) &&
        task.dependencies?.some((name) => names.has(name.toLowerCase())),
    )
    .map((task) => task.id);
}

export function assignedLine(warning: AssignedWarning): string {
  return `Warning: ${warning.taskId} is assigned to ${warning.assignees.join(", ")}.`;
}

export function waitingLine(
  taskId: string,
  waiting: readonly string[],
): string {
  // OTSK-766: the shared contract tolerates only lines that begin with
  // warning, note or hint on an otherwise successful stderr, so this line
  // and the failed-read line in main.ts begin with "Note: ".
  return `Note: Waiting for ${taskId}: ${waiting.join(", ")}.`;
}

export interface TaskNotices {
  /** The keys for the JSON reply, absent when there is nothing to say. */
  readonly extras: {
    readonly warnings?: readonly AssignedWarning[];
    readonly waiting?: readonly string[];
  };
  /** The same for stderr. */
  readonly stderr: string;
}

export function taskNotices(
  warnings: readonly (AssignedWarning | undefined)[],
  finished?: { readonly taskId: string; readonly waiting: readonly string[] },
): TaskNotices {
  const found = warnings.filter((warning) => warning !== undefined);
  const waiting = finished?.waiting ?? [];
  const lines = found.map(assignedLine);
  if (finished && waiting.length > 0)
    lines.push(waitingLine(finished.taskId, waiting));
  return {
    extras: {
      ...(found.length > 0 ? { warnings: found } : {}),
      ...(waiting.length > 0 ? { waiting } : {}),
    },
    stderr: lines.map((line) => `${line}\n`).join(""),
  };
}

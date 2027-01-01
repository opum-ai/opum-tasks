import { COMMAND_NAME } from "../domain/command-name.ts";
import { orderIds } from "../domain/id-order.ts";
import { isQuestionId } from "../domain/questions/questions.ts";
import { graphProblems } from "../domain/tasks/graph-problems.ts";
import {
  activeBlockers,
  allTerminalStatuses,
  defaultLifecyclePolicy,
  type TaskState,
} from "../domain/tasks/tasks.ts";
import { isValidTaskIdPrefix, shownSetting } from "./workspaces/workspaces.ts";

/** OTSK-745: `doctor`'s issues for what `task list --ready` refuses, and for
 * settings that are ignored or refused elsewhere. It only reports. */

/** Also in the refusal every other command gives for two files with one id. */
export const COMPARE_DUPLICATES =
  "Compare the listed paths yourself (diff, updatedAt, status): if they are the same record duplicated, keep the one reflecting the record's actual current state and remove the other(s) directly with `rm`/`git rm`";
export const KEEP_DIFFERENT_RECORDS =
  "If the records genuinely differ (two unrelated tasks collided on the same id), this is not a stale copy -- do not delete either without reconciling which one keeps the id.";

const PROBLEMS: Readonly<Record<string, string>> = {
  dependency_cycle: "tasks depend on each other in a loop",
  parent_cycle: "tasks are each other's parent in a loop",
  dependency_target_not_found: "names a task that doesn't exist",
  dependency_target_ambiguous: "one name is claimed by two tasks",
  dependency_self_edge: "the task depends on itself",
  dependency_duplicate_edge: "one dependency is listed twice",
  parent_self_edge: "the task is its own parent",
  blocker_duplicate_open:
    "a blocker is opened without a reason, or opened twice",
  blocker_unknown_or_repeat_clear: "a blocker is cleared that isn't open",
  blocker_clear_requires_evidence:
    "a blocker is cleared without a reason or evidence",
  lease_invalid: "the claim's expiry isn't a date",
};

export function graphDoctorIssues(
  tasks: readonly TaskState[],
  options: Parameters<typeof graphProblems>[1] & {
    readonly fileOf: (id: string) => string;
  },
) {
  const found = graphProblems(tasks, options);
  return found.map(({ code, id, passes, ...rest }) => ({
    code,
    file: options.fileOf(id),
    id,
    ...rest,
    problem: `${PROBLEMS[code] ?? code}${
      rest.others
        ? `; ${rest.others.length} more in this group, not in the loop shown: ${rest.others.join(", ")}`
        : ""
    }`,
    hint: passes
      ? "Repair this in the task's file."
      : "`task list --ready` is refused until this is repaired in the task's file.",
  }));
}

/** OTSK-764: a task that waits for a question nobody can answer, as none
 * exists. It stays off the ready list, and older versions say nothing. */
export function questionMissingDoctorIssues(
  tasks: readonly TaskState[],
  questionIds: ReadonlySet<string>,
  fileOf: (id: string) => string,
) {
  const finished = allTerminalStatuses(defaultLifecyclePolicy);
  return tasks.flatMap((task) => {
    if (finished.includes(task.status)) return [];
    let open: ReturnType<typeof activeBlockers>;
    try {
      open = activeBlockers(task.blockers);
    } catch {
      // A broken history is its own issue.
      return [];
    }
    return open
      .filter(
        (event) =>
          isQuestionId(event.blockId) && !questionIds.has(event.blockId),
      )
      .map((event) => ({
        code: "question_missing",
        file: fileOf(task.id),
        id: task.id,
        question: event.blockId,
        problem: `waits for ${event.blockId}, which doesn't exist`,
        hint: `Run \`${COMMAND_NAME} task unblock ${task.id} --question ${event.blockId} --reason <text> --actor <name> --actor-kind human\`, then ask again.`,
      }));
  });
}

/** Two files that hold one id: every read but this one refuses them. */
export function duplicateDoctorIssues(
  found: readonly {
    readonly code: string;
    readonly id: string;
    readonly files: readonly string[];
  }[],
) {
  const ordered = [...found].sort((a, b) => orderIds(a.id, b.id));
  return ordered.map(({ code, id, files }) => ({
    code,
    file: files[0] as string,
    id,
    files,
    problem: "more than one file holds this id",
    hint: `A move writes the new file before it removes the old one, so first run \`${COMMAND_NAME} doctor\` again. ${COMPARE_DUPLICATES}. ${KEEP_DIFFERENT_RECORDS}`,
  }));
}

export function settingDoctorIssues(
  settings:
    | {
        readonly file: string;
        readonly taskIdPrefix?: unknown;
        readonly skillSource?: unknown;
      }
    | undefined,
) {
  if (!settings) return [];
  const { file, taskIdPrefix, skillSource } = settings;
  const issue = (
    code: string,
    field: string,
    raw: unknown,
    rule: string,
    hint: string,
  ) => ({
    code,
    file,
    id: null,
    field,
    value: shownSetting(raw),
    problem: rule,
    hint,
  });
  const issues: ReturnType<typeof issue>[] = [];
  const text = typeof taskIdPrefix === "string";
  if (
    taskIdPrefix !== undefined &&
    taskIdPrefix !== "" &&
    !(text && isValidTaskIdPrefix(taskIdPrefix))
  )
    issues.push(
      issue(
        "task_id_prefix_invalid",
        "taskIdPrefix",
        taskIdPrefix,
        text
          ? "must start with a letter and contain only letters and digits"
          : "isn't text, so it is ignored",
        `Correct the line, or run \`${COMMAND_NAME} init --reconfigure --task-id-prefix ABC\`.`,
      ),
    );
  if (
    skillSource !== undefined &&
    !["repo", "plugin", "none"].includes(skillSource as string)
  )
    issues.push(
      issue(
        "skill_source_invalid",
        "agents.skill_source",
        skillSource,
        'must be "repo", "plugin", or "none"',
        "Correct the line.",
      ),
    );
  return issues;
}

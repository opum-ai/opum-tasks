import { aliasKey, shownId } from "../records.ts";
import {
  activeBlockers,
  claimState,
  compareTaskIds,
  heldBeforeClaim,
  type QuestionStatusIndex,
  type TaskState,
  type TaskStatus,
} from "./tasks.ts";

/**
 * OTSK-745: everything in healthy records that `task list --ready` refuses,
 * all of it at once where the ready list stops at the first. `code` is the
 * ready list's own. Only ids are given, never other content of a record.
 */
export interface GraphProblem {
  readonly code: string;
  readonly id: string;
  readonly field: string;
  /** The missing target, when it has the form of an id. */
  readonly value: string | null;
  /** The tasks of a loop in order, or the tasks that claim one name. */
  readonly ids?: readonly string[];
  /** Tasks that reach the loop's tasks and back, but are not in the loop shown. */
  readonly others?: readonly string[];
  /** Set where `task list --ready` works although this is wrong. */
  readonly passes?: boolean;
}

interface Loop {
  readonly ids: readonly string[];
  readonly others: readonly string[];
}

/**
 * One loop per group of tasks that reach each other, its ids in the order of
 * the edges, and the rest of the group. Tarjan's search with its own stack, so
 * the time is linear and a long chain overflows nothing.
 */
function loops(edges: ReadonlyMap<string, readonly string[]>): Loop[] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const open: string[] = [];
  const isOpen = new Set<string>();
  const found: Loop[] = [];
  const lower = (id: string, to: number) =>
    low.set(id, Math.min(low.get(id) as number, to));
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    const path: { id: string; next: number }[] = [];
    const enter = (id: string) => {
      index.set(id, index.size);
      low.set(id, index.get(id) as number);
      open.push(id);
      isOpen.add(id);
      path.push({ id, next: 0 });
    };
    enter(root);
    while (path.length > 0) {
      const frame = path[path.length - 1] as { id: string; next: number };
      const to = edges.get(frame.id)?.[frame.next++];
      if (to !== undefined) {
        if (!index.has(to)) enter(to);
        else if (isOpen.has(to)) lower(frame.id, index.get(to) as number);
        continue;
      }
      path.pop();
      const above = path[path.length - 1];
      if (above) lower(above.id, low.get(frame.id) as number);
      if (low.get(frame.id) !== index.get(frame.id)) continue;
      const group = new Set<string>();
      let member: string;
      do {
        member = open.pop() as string;
        isOpen.delete(member);
        group.add(member);
      } while (member !== frame.id);
      if (group.size > 1) {
        const ids = loopIn(group, edges);
        for (const id of ids) group.delete(id);
        found.push({ ids, others: [...group].sort(compareTaskIds) });
      }
    }
  }
  return found.sort((a, b) =>
    compareTaskIds(a.ids[0] as string, b.ids[0] as string),
  );
}

/** Follows edges inside one group until a task repeats; smallest id first. */
function loopIn(
  group: ReadonlySet<string>,
  edges: ReadonlyMap<string, readonly string[]>,
): string[] {
  const seen = new Map<string, number>();
  const walked: string[] = [];
  let at = group.values().next().value as string;
  while (!seen.has(at)) {
    seen.set(at, walked.length);
    walked.push(at);
    at = edges.get(at)?.find((to) => group.has(to)) as string;
  }
  const loop = walked.slice(seen.get(at));
  let first = 0;
  for (let i = 1; i < loop.length; i += 1)
    if (compareTaskIds(loop[i] as string, loop[first] as string) < 0) first = i;
  return [...loop.slice(first), ...loop.slice(0, first)];
}

export function graphProblems(
  records: readonly TaskState[],
  options: {
    readonly now: Date;
    /** The status a ready task has; only there is a claim looked at. */
    readonly initialStatus: string;
    /** Ids of broken task files, which exist all the same. */
    readonly broken: readonly string[];
    /** The ready list reads around a broken task file. */
    readonly brokenTasks?: boolean;
    /** A task folder can't be opened, so no task can be said to be missing. */
    readonly unlisted?: boolean;
    readonly finished: readonly TaskStatus[];
    readonly questionStatuses?: QuestionStatusIndex;
  },
): GraphProblem[] {
  const tasks = [
    ...new Map(records.map((task) => [String(task.id), task])).values(),
  ].sort((a, b) => compareTaskIds(a.id, b.id));
  const problems: GraphProblem[] = [];
  const add = (
    code: string,
    id: string,
    field: string,
    value: string | null = null,
    ids?: readonly string[],
    passes = false,
  ) =>
    problems.push({
      code,
      id,
      field,
      value,
      ...(ids ? { ids } : {}),
      ...(passes ? { passes } : {}),
    });

  const names = new Map<string, string>();
  for (const task of tasks)
    for (const name of [task.id, ...task.aliases]) {
      const key = aliasKey(name);
      const holder = names.get(key);
      if (holder === undefined) names.set(key, task.id);
      else if (holder !== task.id)
        add("dependency_target_ambiguous", task.id, "aliases", null, [
          holder,
          task.id,
        ]);
    }
  const broken = new Set(options.broken.map(aliasKey));
  const byId = new Map(tasks.map((task) => [String(task.id), task]));
  const dependencies = new Map<string, string[]>();
  const parents = new Map<string, string[]>();
  for (const task of tasks) {
    let waiting = false;
    const target = (raw: string, field: string): string | undefined => {
      // A blank name, which `aliasKey` refuses, names no task.
      const key = raw.trim() ? aliasKey(raw) : "";
      const id = names.get(key);
      if (id !== undefined) return id;
      // Beside a broken task file the ready list waits for a missing
      // dependency and ignores a missing parent; an empty name it refuses.
      const passes = options.brokenTasks === true && raw !== "";
      if (passes && field === "dependencies") waiting = true;
      if (!broken.has(key) && !(options.unlisted && key))
        add(
          "dependency_target_not_found",
          task.id,
          field,
          shownId(raw),
          undefined,
          passes,
        );
      return undefined;
    };
    const targets = task.dependencies.flatMap(
      (raw) => target(raw, "dependencies") ?? [],
    );
    const distinct = new Set(targets);
    if (distinct.size !== targets.length)
      add("dependency_duplicate_edge", task.id, "dependencies");
    if (distinct.delete(task.id))
      add("dependency_self_edge", task.id, "dependencies");
    dependencies.set(task.id, [...distinct]);
    const parent = task.parentId
      ? target(task.parentId, "parentId")
      : undefined;
    if (parent === task.id) add("parent_self_edge", task.id, "parentId");
    else if (parent !== undefined) parents.set(task.id, [parent]);

    let blockersRead = true;
    try {
      activeBlockers(task.blockers);
    } catch (error) {
      blockersRead = false;
      add((error as Error).message, task.id, "blockers");
    }
    if (task.status === options.initialStatus)
      try {
        claimState(task, options.now);
      } catch (error) {
        // The ready list reads the claim only of a task nothing else holds.
        const held =
          blockersRead &&
          heldBeforeClaim(
            task,
            { waiting, dependencies: targets.map((id) => byId.get(id)) },
            options.finished,
            options.questionStatuses,
          );
        add(
          (error as Error).message,
          task.id,
          "claim",
          null,
          undefined,
          Boolean(held),
        );
      }
  }
  // A task has one parent, so a group of parents is its loop and no more.
  for (const [code, field, edges] of [
    ["dependency_cycle", "dependencies", dependencies],
    ["parent_cycle", "parentId", parents],
  ] as const)
    for (const { ids, others } of loops(edges))
      problems.push({
        code,
        id: ids[0] as string,
        field,
        value: null,
        ids,
        ...(others.length > 0 ? { others } : {}),
      });
  return problems;
}

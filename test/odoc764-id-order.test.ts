import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LocalQuestionRepository } from "../src/adapters/questions/local-question-repository.ts";
import { duplicateDoctorIssues } from "../src/application/doctor-graph.ts";
import { BacklogImportService } from "../src/application/migration/backlog-public.ts";
import { PlanningService } from "../src/application/planning/planning.ts";
import {
  EnrolledWorkspaceQueries,
  WorkspaceTaskQueries,
} from "../src/application/queries/queries.ts";
import {
  type AcrossRefsFilter,
  AcrossRefsViewService,
} from "../src/application/refs/across-refs.ts";
import {
  type LocatedDraft,
  type LocatedTask,
  type TaskListQuery,
  TaskService,
} from "../src/application/tasks/tasks.ts";
import type { WorkspaceEntry } from "../src/application/workspaces/workspaces.ts";
import { LEGACY_DATA_DIRECTORY } from "../src/domain/data-directory.ts";
import { orderIds } from "../src/domain/id-order.ts";
import type { Decision, Milestone } from "../src/domain/planning/planning.ts";
import { askQuestion } from "../src/domain/questions/questions.ts";
import { RecordValidationError } from "../src/domain/records.ts";
import { graphProblems } from "../src/domain/tasks/graph-problems.ts";
import {
  closeMilestoneReference,
  createDraft,
  createTask,
  searchTasks,
  type TaskInput,
  type TaskState,
  validateTaskGraph,
} from "../src/domain/tasks/tasks.ts";
import type {
  BacklogImportRecord,
  MigrationTransactionRepository,
} from "../src/ports/backlog-import.ts";
import type { GitPort } from "../src/ports/git.ts";
import type { PlanningRepository } from "../src/ports/planning.ts";
import { runCommand } from "./helpers/spawn.ts";

/**
 * ODOC-764. Every list of ids has one order: the family without regard to
 * case, then the number by its value, then the exact text, and text that isn't
 * an id at the end. The expected orders below come from the specification.
 *
 * The rule is tested on its own first, then in each place that uses it. Most
 * places are asked through their service with records held in memory; the last
 * tests run the command.
 */

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const HUMAN = ["--actor", "person-1", "--actor-kind", "human"] as const;

const MIXED = ["b-2", "AB-10", "T-1", "ab-2", "Aa-5", "B-1"];
const MIXED_ORDERED = ["Aa-5", "ab-2", "AB-10", "B-1", "b-2", "T-1"];

function ordered(ids: readonly string[]): string[] {
  return [...ids].sort(orderIds);
}

function idsOf(records: readonly { readonly id: string }[]): string[] {
  return records.map((record) => record.id);
}

function permutations(items: readonly string[]): string[][] {
  if (items.length < 2) return [[...items]];
  return items.flatMap((item, index) =>
    permutations(items.filter((_, other) => other !== index)).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

function task(id: string, input: Partial<TaskInput> = {}): TaskState {
  return createTask(id, { title: "Same title", ...input });
}

function reader(tasks: readonly TaskState[]) {
  return { readAll: async () => ({ revision: "1", tasks }) };
}

function taskService(
  tasks: readonly TaskState[],
  drafts: readonly LocatedDraft[] = [],
): TaskService {
  return new TaskService({
    readAll: async () => ({
      revision: "1",
      tasks,
      taskRecords: tasks.map((entry) => ({ task: entry, location: "tasks" })),
      drafts,
    }),
    write: async () => ({ kind: "success", revision: "2" }),
  });
}

async function listed(
  tasks: readonly TaskState[],
  query: TaskListQuery = {},
): Promise<string[]> {
  return idsOf(await taskService(tasks).listFiltered(query));
}

function milestoneOf(
  number: number,
  taskIds: readonly string[] = [],
  rest: Partial<Milestone> = {},
): Milestone {
  return {
    id: `M-${number}`,
    title: `Plan ${number}`,
    status: "open",
    taskIds,
    ...rest,
  };
}

function decisionOf(
  number: number,
  status: Decision["status"] = "accepted",
): Decision {
  return {
    id: `DEC-${number}`,
    title: `Plan ${number}`,
    outcome: "Yes",
    status,
  };
}

function planningStore(
  milestones: readonly Milestone[],
  decisions: readonly Decision[] = [],
) {
  let snapshot = { revision: "1", milestones, decisions };
  const repository: PlanningRepository = {
    read: async () => snapshot,
    write: async (request) => {
      snapshot = {
        revision: String(Number(snapshot.revision) + 1),
        milestones: request.milestones,
        decisions: request.decisions,
      };
      return { kind: "success", revision: snapshot.revision };
    },
  };
  return {
    repository,
    service: new PlanningService(repository),
    stored: () => snapshot,
    taskIds: (id: string) =>
      snapshot.milestones.find((item) => item.id === id)?.taskIds,
  };
}

async function inTemporaryFolder(
  work: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "odoc764-"));
  try {
    await work(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the specification's examples come out as it gives them (ODOC-764)", () => {
  expect(ordered(["T-10", "T-2", "T-1", "T-100"])).toEqual([
    "T-1",
    "T-2",
    "T-10",
    "T-100",
  ]);
  expect(ordered(MIXED)).toEqual(MIXED_ORDERED);
});

test("numbers too long for JavaScript to count are ordered by value (ODOC-764)", () => {
  expect(
    ordered([
      "T-100000000000000000000",
      "T-99999999999999999999",
      "T-99999999999999999998",
      "T-3",
    ]),
  ).toEqual([
    "T-3",
    "T-99999999999999999998",
    "T-99999999999999999999",
    "T-100000000000000000000",
  ]);
  const long = `T-${"9".repeat(400)}`;
  expect(ordered([`T-1${"0".repeat(400)}`, long])[0]).toBe(long);
});

test("ids that differ only in case are ordered by their exact text (ODOC-764)", () => {
  expect(ordered(["t-3", "T-3"])).toEqual(["T-3", "t-3"]);
  expect(ordered(["T-3", "t-3"])).toEqual(["T-3", "t-3"]);
  // The number still decides before the case does.
  expect(ordered(["t-4", "T-4", "t-3", "T-10"])).toEqual([
    "t-3",
    "T-4",
    "t-4",
    "T-10",
  ]);
  // By character code; a language's own order would put `ab` first.
  expect(ordered(["ab-3", "aB-3", "Ab-3", "AB-3"])).toEqual([
    "AB-3",
    "Ab-3",
    "aB-3",
    "ab-3",
  ]);
});

test("digits in a family are text (ODOC-764)", () => {
  // 1.0.2 lists A2-1 before A10-1: an intended difference.
  expect(ordered(["B-1", "A2-1", "a10-2", "A10-1", "A-1"])).toEqual([
    "A-1",
    "A10-1",
    "a10-2",
    "A2-1",
    "B-1",
  ]);
});

test("text that isn't an id comes after all ids, by its characters (ODOC-764)", () => {
  expect(
    ordered(["note", "T-", "Z-1", "", "-1", "T-x", "a-10", "T-1.2", "T-5"]),
  ).toEqual(["a-10", "T-5", "Z-1", "", "-1", "T-", "T-1.2", "T-x", "note"]);
});

test("what the commands refuse as an id comes after all ids (ODOC-764)", () => {
  expect(ordered(["É-1", "T-8", "T-007", "T-7", "T-0", "Z-1"])).toEqual([
    "T-7",
    "T-8",
    "Z-1",
    "T-0",
    "T-007",
    "É-1",
  ]);
});

test("the order never depends on the order of reading (ODOC-764)", () => {
  for (const ids of permutations(MIXED))
    expect(ordered(ids)).toEqual(MIXED_ORDERED);
  const awkward = ["t-3", "T-3", "note", "T-", "T-20"];
  for (const ids of permutations(awkward))
    expect(ordered(ids)).toEqual(["T-3", "t-3", "T-20", "T-", "note"]);
});

test("swapping the arguments gives the exact reverse (ODOC-764)", () => {
  const ids = [...MIXED, "t-1", "T-01", "note", "T-", "", "T-10"];
  expect([...ids].sort((a, b) => orderIds(b, a))).toEqual(
    ordered(ids).reverse(),
  );
  for (const left of ids)
    for (const right of ids)
      expect(Math.sign(orderIds(left, right)) === 0).toBe(left === right);
});

test("the rule asks nothing of the computer's language (ODOC-764)", () => {
  const refuse = () => {
    throw new Error("the order used the computer's language");
  };
  const spies = [
    spyOn(String.prototype, "localeCompare").mockImplementation(refuse),
    spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(refuse),
  ];
  try {
    expect(ordered(["II-2", "ii-1", "z-1"])).toEqual(["ii-1", "II-2", "z-1"]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("task list follows the rule, and id:desc is its exact reverse (ODOC-764)", async () => {
  const tasks = MIXED.map((id) => task(id));
  const sort = { field: "id" };
  expect(await listed(tasks)).toEqual(MIXED_ORDERED);
  expect(await listed([...tasks].reverse())).toEqual(MIXED_ORDERED);
  // 1.0.2 kept `ab` and `AB` apart here: an intended difference.
  expect(await listed(tasks, { sort })).toEqual(MIXED_ORDERED);
  expect(await listed(tasks, { sort: { ...sort, direction: "desc" } })).toEqual(
    [...MIXED_ORDERED].reverse(),
  );
  expect(idsOf(await taskService(tasks).list())).toEqual(MIXED_ORDERED);
  expect(idsOf(await taskService(tasks).listIncludingRetained())).toEqual(
    MIXED_ORDERED,
  );
});

test("task list --sort title goes by title, and equal titles by id (ODOC-764)", async () => {
  const tasks = [
    task("T-10", { title: "Beta" }),
    task("T-2", { title: "Beta" }),
    task("T-30", { title: "Alpha" }),
  ];
  expect(await listed(tasks, { sort: { field: "title" } })).toEqual([
    "T-30",
    "T-2",
    "T-10",
  ]);
  // Only the titles turn round; equal ones still go up by id.
  expect(
    await listed(tasks, { sort: { field: "title", direction: "desc" } }),
  ).toEqual(["T-2", "T-10", "T-30"]);
});

test("every other sort field puts equal values up by id in both directions (ODOC-764)", async () => {
  const tasks = ["T-10", "T-2", "T-1"].map((id) =>
    task(id, {
      priority: "high",
      type: "bug",
      ordinal: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  for (const field of [
    "status",
    "priority",
    "type",
    "ordinal",
    "createdAt",
    "updatedAt",
  ])
    for (const direction of ["asc", "desc"] as const)
      expect({
        field,
        direction,
        ids: await listed(tasks, { sort: { field, direction } }),
      }).toEqual({ field, direction, ids: ["T-1", "T-2", "T-10"] });
});

test("task list --ready and task searches follow the rule (ODOC-764)", async () => {
  const tasks = MIXED.map((id) => task(id));
  expect(await listed(tasks, { ready: true })).toEqual(MIXED_ORDERED);
  expect((await taskService(tasks).listFiltered({ ready: true })).length).toBe(
    MIXED.length,
  );
  expect(await listed(tasks, { search: "same" })).toEqual(MIXED_ORDERED);
  expect(idsOf(searchTasks(tasks, "same"))).toEqual(MIXED_ORDERED);
  expect(idsOf(searchTasks(tasks, " "))).toEqual(MIXED_ORDERED);
});

test("draft list follows the rule (ODOC-764)", async () => {
  const drafts = ["D-10", "D-2", "D-1"].map((id) => ({
    draft: createDraft(id, { title: "Draft" }),
    location: "drafts" as const,
  }));
  const found = await taskService([], drafts).listDrafts();
  expect(found.map((entry) => entry.draft.id)).toEqual(["D-1", "D-2", "D-10"]);
});

test("task list --across-refs follows the rule and leaves equal titles alone (ODOC-764)", async () => {
  const stored = new Map(
    MIXED.map((id) => [
      `${LEGACY_DATA_DIRECTORY}/tasks/${id}.json`,
      JSON.stringify(task(id)),
    ]),
  );
  const missing = async (): Promise<never> => {
    throw new Error("not here");
  };
  const git: Partial<GitPort> = {
    readRevision: async () => "a".repeat(40),
    hasRevision: async () => true,
    batchCheck: missing,
    commonDirectory: missing,
    treeHash: async (_repository, _revision, path) =>
      path === LEGACY_DATA_DIRECTORY ? "b".repeat(40) : missing(),
    listBlobsRequired: async (_repository, _revision, prefix) =>
      prefix === `${LEGACY_DATA_DIRECTORY}/tasks`
        ? [...stored.keys()].map((path) => ({ path, oid: path }))
        : [],
    readBlob: async (_repository, _revision, path) => stored.get(path) ?? null,
  };
  const view = async (sort?: AcrossRefsFilter["sort"]) => {
    const service = new AcrossRefsViewService(git as GitPort, {
      origin: async () => ({ kind: "absent" }),
      listOpenPullRequests: async () => [],
    });
    const outcome = await service.view({
      repositoryPath: "/repository",
      refs: ["main"],
      allowPartial: false,
      ...(sort === undefined ? {} : { filter: { sort } }),
    });
    if (outcome.kind !== "view") throw new Error(outcome.message);
    return idsOf(outcome.entries);
  };
  expect(await view()).toEqual(MIXED_ORDERED);
  expect(await view({ field: "id" })).toEqual(MIXED_ORDERED);
  expect(await view({ field: "id", direction: "desc" })).toEqual(
    [...MIXED_ORDERED].reverse(),
  );
  // Not changed: equal titles stay in the order in which they were read.
  expect(await view({ field: "title" })).toEqual(MIXED);
});

test("a workspace query follows the rule in every repository (ODOC-764)", async () => {
  const tasks = MIXED.map((id) => task(id));
  const fromProjection = new WorkspaceTaskQueries("one", reader(tasks), {
    readAll: async () => ({ workspaceId: "one", revision: "1", tasks }),
  });
  const fromRecords = new WorkspaceTaskQueries("two", reader(tasks));
  const workspace = { state: "present" } as WorkspaceEntry;
  const queries = new EnrolledWorkspaceQueries([
    { workspace, queries: fromProjection },
    { workspace, queries: fromRecords },
  ]);
  const listing = await queries.list();
  expect(listing.workspaces.map((entry) => entry.source)).toEqual([
    "projection",
    "authoritative",
  ]);
  for (const found of [listing, await queries.search("same")])
    expect(found.workspaces.map((entry) => idsOf(entry.tasks))).toEqual([
      MIXED_ORDERED,
      MIXED_ORDERED,
    ]);
});

test("milestones and decisions are listed and searched by the rule (ODOC-764)", async () => {
  const { service } = planningStore(
    [milestoneOf(10), milestoneOf(2), milestoneOf(1)],
    [decisionOf(10), decisionOf(2), decisionOf(1)],
  );
  expect(idsOf(await service.listMilestones())).toEqual(["M-1", "M-2", "M-10"]);
  expect(idsOf(await service.listDecisions())).toEqual([
    "DEC-1",
    "DEC-2",
    "DEC-10",
  ]);
  const found = await service.search("plan");
  expect(idsOf(found.milestones)).toEqual(["M-1", "M-2", "M-10"]);
  expect(idsOf(found.decisions)).toEqual(["DEC-1", "DEC-2", "DEC-10"]);
});

test("milestone list orders very long numbers by value (ODOC-764)", async () => {
  // JavaScript counts both as 9007199254740992, so 1.0.2 couldn't tell them
  // apart: an intended difference.
  const { service } = planningStore([
    { ...milestoneOf(1), id: "M-9007199254740993" },
    { ...milestoneOf(1), id: "M-9007199254740992" },
  ]);
  expect(idsOf(await service.listMilestones())).toEqual([
    "M-9007199254740992",
    "M-9007199254740993",
  ]);
});

test("the planning board follows the rule (ODOC-764)", async () => {
  const { service } = planningStore([
    milestoneOf(10),
    milestoneOf(2, ["T-10", "T-2"]),
  ]);
  const board = await service.board(reader(MIXED.map((id) => task(id))));
  expect(board.columns).toEqual([{ status: "To Do", taskIds: MIXED_ORDERED }]);
  expect(idsOf(board.milestones)).toEqual(["M-2", "M-10"]);
  expect(board.milestones[0]?.taskIds).toEqual(["T-2", "T-10"]);
});

test("cleanup names ids by the rule and removes those it named (ODOC-764)", async () => {
  const closed = { status: "closed" } as const;
  const { service, stored } = planningStore(
    [milestoneOf(10, [], closed), milestoneOf(2, [], closed), milestoneOf(3)],
    [decisionOf(10, "superseded"), decisionOf(2, "superseded")],
  );
  expect(await service.cleanup({ dryRun: true }, "preview")).toEqual({
    milestoneIds: ["M-2", "M-10"],
    decisionIds: ["DEC-2", "DEC-10"],
    dryRun: true,
  });
  await service.cleanup({ dryRun: false, confirmed: true }, "confirm");
  expect(idsOf(stored().milestones)).toEqual(["M-3"]);
  expect(stored().decisions).toEqual([]);
});

test("a milestone stores its tasks by the rule each time it is written (ODOC-764)", async () => {
  const mixed = ["T-10", "T-2", "ab-3", "AB-1"];
  const expected = ["AB-1", "ab-3", "T-2", "T-10"];
  const { service, taskIds } = planningStore([
    milestoneOf(2, mixed),
    milestoneOf(3, mixed),
    milestoneOf(4, mixed),
  ]);
  // 1.0.2 kept the given order on create: an intended difference.
  const created = await service.createMilestone(milestoneOf(1, mixed), "one");
  expect(created.record.taskIds).toEqual(expected);
  expect(taskIds("M-1")).toEqual(expected);
  await service.updateMilestone(
    milestoneOf(2, mixed, { title: "Renamed" }),
    "two",
  );
  expect(taskIds("M-2")).toEqual(expected);
  await service.archiveMilestone("M-3", "three");
  expect(taskIds("M-3")).toEqual(expected);
  // Never written here, so it stays as it was stored.
  expect(taskIds("M-4")).toEqual(mixed);
});

test("linking and unlinking a task store the rule's order (ODOC-764)", () => {
  const taskIds = ["T-10", "T-2"];
  const linked = closeMilestoneReference(
    task("T-3"),
    { id: "M-1", taskIds },
    true,
  );
  expect(linked.milestone.taskIds).toEqual(["T-2", "T-3", "T-10"]);
  const unlinked = closeMilestoneReference(
    linked.task,
    { id: "M-1", taskIds: ["T-10", "T-3", "T-2"] },
    false,
  );
  expect(unlinked.milestone.taskIds).toEqual(["T-2", "T-10"]);
});

test("problems of the task graph name ids by the rule (ODOC-764)", () => {
  const options = {
    now: new Date("2026-01-01T00:00:00.000Z"),
    initialStatus: "To Do",
    broken: [],
    finished: ["Done"],
  };
  const missing = ["T-10", "T-2"].map((id) =>
    task(id, { dependencies: ["T-99"] }),
  );
  expect(idsOf(graphProblems(missing, options))).toEqual(["T-2", "T-10"]);
  const group = [
    task("T-10", { dependencies: ["T-1"] }),
    task("T-9", { dependencies: ["T-1"] }),
    task("T-2", { dependencies: ["T-1"] }),
    task("T-1", { dependencies: ["T-2", "T-9", "T-10"] }),
  ];
  expect(graphProblems(group, options)).toMatchObject([
    {
      code: "dependency_cycle",
      id: "T-1",
      ids: ["T-1", "T-2"],
      others: ["T-9", "T-10"],
    },
  ]);
});

test("a refused dependency loop names its tasks by the rule (ODOC-764)", () => {
  let refusal: unknown;
  try {
    validateTaskGraph([
      task("T-10", { dependencies: ["T-2"] }),
      task("T-2", { dependencies: ["T-10"] }),
    ]);
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(RecordValidationError);
  expect((refusal as RecordValidationError).details).toEqual({
    code: "dependency_cycle",
    cycle: ["T-2", "T-10", "T-2"],
    tasks: ["T-2", "T-10"],
    repair: { taskId: "T-2", dependencyId: "T-10" },
  });
});

test("doctor names ids by the rule (ODOC-764)", async () => {
  const { service } = planningStore([
    milestoneOf(10, ["T-30", "T-4"]),
    milestoneOf(2, ["T-7"]),
  ]);
  const odd = ["T-10", "T-2"].map((id) => ({ ...task(id), status: "Odd" }));
  const report = await service.doctor(reader(odd));
  expect(report.issues).toMatchObject([
    { code: "milestone_task_not_found", milestoneId: "M-2", taskId: "T-7" },
    { code: "milestone_task_not_found", milestoneId: "M-10", taskId: "T-4" },
    { code: "milestone_task_not_found", milestoneId: "M-10", taskId: "T-30" },
    { code: "task_status_off_flow", taskId: "T-2" },
    { code: "task_status_off_flow", taskId: "T-10" },
  ]);
  const twice = ["T-10", "T-2"].map((id) => ({
    code: "task_lifecycle_duplicate_identity",
    id,
    files: ["one.json", "two.json"],
  }));
  expect(idsOf(duplicateDoctorIssues(twice))).toEqual(["T-2", "T-10"]);
});

test("questions are read by the rule (ODOC-764)", async () => {
  await inTemporaryFolder(async (root) => {
    const questions = new LocalQuestionRepository(root);
    for (const id of ["Q-10", "Q-2", "Q-1"])
      await questions.transact(async () => ({
        write: askQuestion(id, {
          title: "Which one?",
          options: [
            { key: "a", label: "A", description: "" },
            { key: "b", label: "B", description: "" },
          ],
          recommended: "a",
        }),
        value: undefined,
      }));
    expect(idsOf(await questions.readAll())).toEqual(["Q-1", "Q-2", "Q-10"]);
  });
});

function backlogRecord(sourceIdentifier: string): BacklogImportRecord {
  return {
    sourceFolder: "tasks",
    sourceIdentifier,
    sourcePath: `backlog/tasks/${sourceIdentifier}.md`,
    contentFingerprint: sourceIdentifier,
    aliases: [sourceIdentifier],
    rawMarkdown: "",
    git: {},
    title: sourceIdentifier,
    assignees: [],
    labels: [],
    dependencies: [],
    milestone: "Release",
    acceptanceCriteria: [],
    definitionOfDone: [],
    comments: [],
    references: [],
    documentation: [],
    modifiedFiles: [],
  };
}

/** An import into a project whose milestone M-1 already holds two tasks. */
function backlogImport(root: string, sourceIds: readonly string[]) {
  const planning = planningStore([
    milestoneOf(1, ["X-30", "X-4"], { title: "Release" }),
  ]);
  let records: readonly LocatedTask[] = [];
  let revision = 1;
  const repository: MigrationTransactionRepository = {
    readAll: async () => ({ revision: String(revision), taskRecords: records }),
    write: async () => ({ kind: "conflict" }),
    writeLifecycle: async (request) => {
      const gone = new Set(request.taskChanges.map((change) => change.taskId));
      records = records.filter((record) => !gone.has(record.task.id));
      revision += 1;
      return { kind: "success", revision: String(revision) };
    },
    applyTransaction: async (request) => {
      records = [
        ...records,
        ...request.taskChanges.flatMap((change) =>
          "task" in change ? [change] : [],
        ),
      ];
      await planning.repository.write({
        expectedRevision: request.expectedPlanningRevision,
        milestones: request.milestones,
        decisions: request.decisions,
        operationId: request.operationId,
      });
      revision += 1;
      return {
        kind: "success",
        revision: String(revision),
        operationId: request.operationId,
        taskIds: [],
        removedTaskIds: [],
        milestoneIds: [],
      };
    },
  };
  const service = new BacklogImportService(
    root,
    {
      readSnapshot: async () => ({
        fingerprint: "source",
        records: sourceIds.map(backlogRecord),
        crossFolderDuplicateIds: [],
      }),
    },
    repository,
    planning.repository,
    "T",
    {
      git: {} as GitPort,
      worktreeRoot: root,
      commonDirectory: async () => null,
      idsOnOtherRefs: async () => [],
      releaseIds: async () => true,
    },
  );
  const rename = (ids: readonly string[]) => {
    records = records.map((record) =>
      ids.includes(record.task.id)
        ? { ...record, task: { ...record.task, title: "Edited since" } }
        : record,
    );
  };
  return { planning, service, rename };
}

test("the import from Backlog.md writes milestone lists by the rule and numbers as before (ODOC-764)", async () => {
  await inTemporaryFolder(async (root) => {
    // Out of order in the source, so the new numbers show whose turn it was.
    const sourceIds = [12, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(
      (number) => `BACK-${number}`,
    );
    const { planning, service } = backlogImport(root, sourceIds);
    const newIds = sourceIds.map((_, index) => `T-${index + 1}`);
    const preview = await service.preview();
    expect(
      preview.mappings.map((mapping) => [
        mapping.sourceIdentifier,
        mapping.targetIdentifier,
      ]),
    ).toEqual(sourceIds.map((id, index) => [id, newIds[index] as string]));
    const receipt = await service.apply(preview.digest);
    expect(receipt.state).toBe("applied");
    expect(receipt.survivors).toEqual(newIds);
    expect(planning.taskIds("M-1")).toEqual([...newIds, "X-4", "X-30"]);
  });
});

test("an import that keeps its ids, and its rollback, follow the rule (ODOC-764)", async () => {
  await inTemporaryFolder(async (root) => {
    const { planning, service, rename } = backlogImport(root, [
      "BACK-10",
      "BACK-2",
      "BACK-1",
    ]);
    const family = { family: "BACK" };
    const { digest } = await service.preview(family);
    const applied = await service.apply(digest, family);
    expect(applied.survivors).toEqual(["BACK-1", "BACK-2", "BACK-10"]);
    const imported = ["BACK-1", "BACK-2", "BACK-10", "X-4", "X-30"];
    expect(planning.taskIds("M-1")).toEqual(imported);

    // As an earlier version could have left it.
    const before = planning.stored();
    await planning.repository.write({
      expectedRevision: before.revision,
      milestones: before.milestones.map((item) => ({
        ...item,
        taskIds: [...item.taskIds].reverse(),
      })),
      decisions: before.decisions,
      operationId: "unordered",
    });
    rename(["BACK-10", "BACK-2"]);
    const rolled = await service.rollback(digest);
    expect(rolled.survivors).toEqual(["BACK-2", "BACK-10"]);
    expect(planning.taskIds("M-1")).toEqual([
      "BACK-2",
      "BACK-10",
      "X-4",
      "X-30",
    ]);
  });
});

function opumTasks(root: string, args: readonly string[]) {
  const result = runCommand([process.execPath, MAIN, ...args, "--json"], {
    cwd: root,
  });
  expect({ args, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
    args,
    exitCode: 0,
    stderr: expect.any(String),
  });
  return JSON.parse(result.stdout).data;
}

async function project(root: string): Promise<void> {
  await Bun.spawn(["git", "init", "-q"], { cwd: root }).exited;
  runCommand([process.execPath, MAIN, "init"], { cwd: root });
}

test("the command lists tasks by the rule, across families that differ in case (ODOC-764)", async () => {
  await inTemporaryFolder(async (root) => {
    await project(root);
    for (const id of ["T-10", "ab-10", "T-2", "AB-2"])
      opumTasks(root, ["task", "create", "Same", "--id", id, ...HUMAN]);
    const list = (...args: string[]) =>
      idsOf(opumTasks(root, ["task", "list", ...args]));
    const expected = ["AB-2", "ab-10", "T-2", "T-10"];
    expect(list()).toEqual(expected);
    expect(list("--sort", "id")).toEqual(expected);
    expect(list("--sort", "id:desc")).toEqual([...expected].reverse());
    expect(list("--sort", "title")).toEqual(expected);
    expect(list("--ready")).toEqual(expected);
  });
}, 60_000);

test("the command stores and names milestones by the rule (ODOC-764)", async () => {
  await inTemporaryFolder(async (root) => {
    await project(root);
    const create = (id: string, ...args: string[]) =>
      opumTasks(root, [
        "milestone",
        "create",
        "Plan",
        "--id",
        id,
        ...args,
        ...HUMAN,
      ]);
    const stored = () =>
      opumTasks(root, ["milestone", "view", "M-10"]).taskIds as string[];
    create("M-10", "--task", "T-10", "--task", "T-2", "--task", "T-1");
    expect(stored()).toEqual(["T-1", "T-2", "T-10"]);
    // 1.0.2 kept the given order on each of these edits: an intended difference.
    const edit = (...args: string[]) =>
      opumTasks(root, ["milestone", "edit", "M-10", ...args, ...HUMAN]);
    edit("--add-task", "T-3");
    expect(stored()).toEqual(["T-1", "T-2", "T-3", "T-10"]);
    edit("--remove-task", "T-2", "--add-task", "T-4");
    expect(stored()).toEqual(["T-1", "T-3", "T-4", "T-10"]);
    edit("--replace-task", "T-20", "--replace-task", "T-5");
    expect(stored()).toEqual(["T-5", "T-20"]);

    create("M-11", "--status", "closed");
    create("M-9", "--status", "closed");
    expect(idsOf(opumTasks(root, ["milestone", "list"]))).toEqual([
      "M-9",
      "M-10",
      "M-11",
    ]);
    const plan = opumTasks(root, ["cleanup", "--dry-run", ...HUMAN]);
    expect(plan.milestoneIds).toEqual(["M-9", "M-11"]);
  });
}, 60_000);

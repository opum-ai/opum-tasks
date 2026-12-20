import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalTaskRepository } from "../../../src/application/tasks/local-task-repository.ts";
import { TaskService } from "../../../src/application/tasks/tasks.ts";
import {
  createTask,
  evaluateReadySet,
  type TaskState,
  taskState,
  transitionTask,
} from "../../../src/domain/tasks/tasks.ts";

/**
 * OTSK-253 / opum-doc ruling 2026-12-20, A: the gates/gateEvents write and
 * enforcement path is removed. The record reader still TOLERATES the legacy
 * fields -- it ignores them and never rejects a store that carries them --
 * and nothing reads them for readiness or a terminal transition.
 */

/** A legacy record carrying a pending blocking gate and its define event. */
const legacyRecord = (overrides: Record<string, unknown> = {}) => ({
  id: "T-1",
  aliases: ["gate"],
  title: "Legacy gated task",
  status: "In Progress",
  acceptanceCriteria: [],
  definitionOfDone: [],
  plan: [],
  implementationNotes: [],
  comments: [],
  labels: [],
  documentation: [],
  dependencies: [],
  blockers: [],
  gates: [
    {
      id: "review",
      title: "Independent review",
      blocking: true,
      state: "pending",
      evidence: [],
    },
  ],
  gateEvents: [
    {
      eventId: "g-1",
      operationId: "define",
      taskId: "T-1",
      kind: "gate-defined",
      definition: {
        id: "review",
        title: "Independent review",
        blocking: true,
        requiresHumanJudgement: true,
      },
    },
  ],
  ...overrides,
});

test("a record carrying legacy gates and gateEvents is tolerated, ignored and never rejected", async () => {
  // taskState is the record reader every read path uses. Valid and malformed
  // legacy field values alike are ignored, never rejected.
  for (const [label, fields] of [
    ["a pending blocking gate", legacyRecord()],
    ["malformed gates", legacyRecord({ gates: "not-an-array" })],
    ["malformed gateEvents", legacyRecord({ gateEvents: { bad: true } })],
  ] as const) {
    const parsed = taskState(JSON.parse(JSON.stringify(fields)) as TaskState);
    expect(parsed.id, label).toBe("T-1");
    expect("gates" in parsed, label).toBe(false);
    expect("gateEvents" in parsed, label).toBe(false);
  }

  // The real file-backed reader loads the same legacy record without failing.
  const root = await mkdtemp(join(tmpdir(), "otsk253-legacy-"));
  try {
    const directory = join(root, ".quest", "tasks");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "T-1.json"),
      `${JSON.stringify(legacyRecord())}\n`,
    );
    const repository = new LocalTaskRepository(directory);
    const snapshot = await repository.readAll();
    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.tasks[0]?.id).toBe("T-1");
    expect("gates" in (snapshot.tasks[0] ?? {})).toBe(false);
    expect("gateEvents" in (snapshot.tasks[0] ?? {})).toBe(false);

    const service = new TaskService(repository);
    expect((await service.view("gate")).title).toBe("Legacy gated task");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a pending blocking gate no longer blocks a terminal transition or readiness", () => {
  const legacy = taskState(legacyRecord() as unknown as TaskState);
  // In Progress -> Done is the terminal transition that used to throw
  // task_terminal_transition_gate_blocked.
  expect(transitionTask(legacy, "Done").status).toBe("Done");

  const toDo = taskState(
    legacyRecord({ status: "To Do" }) as unknown as TaskState,
  );
  expect(evaluateReadySet([toDo], new Date("2026-01-01T00:00:00Z"))).toEqual({
    ready: ["T-1"],
    excluded: [],
  });
});

test("createTask ignores forged gate fields and stores no gate fields", () => {
  const forged = createTask("T-2", {
    title: "forged",
    gates: [
      {
        id: "forged",
        title: "Forged",
        state: "satisfied",
        evidence: ["forged"],
        satisfiedBy: "attacker",
      },
    ],
    gateEvents: [],
  } as never);
  expect("gates" in forged).toBe(false);
  expect("gateEvents" in forged).toBe(false);
});

test("a TaskService edit of a legacy gated record succeeds and drops the gate fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk253-edit-"));
  try {
    const directory = join(root, ".quest", "tasks");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "T-1.json"),
      `${JSON.stringify(legacyRecord())}\n`,
    );
    const service = new TaskService(new LocalTaskRepository(directory));
    const edited = await service.edit(
      "T-1",
      { title: "Renamed" },
      "edit-legacy",
    );
    expect(edited.kind).toBe("success");
    if (edited.kind !== "success") return;
    expect(edited.task.title).toBe("Renamed");
    expect("gates" in edited.task).toBe(false);
    expect("gateEvents" in edited.task).toBe(false);
    const onDisk = JSON.parse(
      await readFile(join(directory, "T-1.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(onDisk.title).toBe("Renamed");
    expect("gates" in onDisk).toBe(false);
    expect("gateEvents" in onDisk).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

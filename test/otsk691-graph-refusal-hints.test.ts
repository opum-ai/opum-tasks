import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runQuest } from "../src/cli/main.ts";
import {
  createTask,
  createTaskLinkSession,
} from "../src/domain/tasks/tasks.ts";

/**
 * OTSK-691: the dependency_cycle, dependency_target_ambiguous and
 * dependency_target_not_found refusals name the exact task ids involved and
 * the one command that repairs each, while leaving the error_type, message
 * and clean-graph behaviour unchanged.
 */

const ACTOR = ["--actor", "person-1", "--actor-kind", "human"] as const;

type Run = (argv: readonly string[]) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}>;

interface Refusal {
  error_type: string;
  message: string;
  hint?: string;
  input?: Record<string, unknown>;
  principal: unknown;
}

async function withStore(
  body: (run: Run, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "otsk691-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = root;
  try {
    await body((argv) => runQuest(argv, false), root);
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(root, { recursive: true, force: true });
  }
}

function diagnostic(result: { stderr: string }): Refusal {
  return JSON.parse(result.stderr) as Refusal;
}

async function createTaskAt(
  run: Run,
  id: string,
  ...extra: readonly string[]
): Promise<void> {
  const result = await run([
    "task",
    "create",
    `Task ${id}`,
    "--id",
    id,
    ...extra,
    ...ACTOR,
    "--json",
  ]);
  expect(result.exitCode).toBe(0);
}

async function mutateTask(
  root: string,
  id: string,
  patch: (record: Record<string, unknown>) => void,
): Promise<void> {
  const path = join(root, ".opum", "tasks", "tasks", `${id}.json`);
  const record = JSON.parse(await readFile(path, "utf8")) as Record<
    string,
    unknown
  >;
  patch(record);
  await writeFile(path, `${JSON.stringify(record)}\n`);
}

test("OTSK-691: dependency_cycle names every task in the cycle and its deterministic repair command", async () => {
  await withStore(async (run, root) => {
    await createTaskAt(run, "T-1");
    await createTaskAt(run, "T-2");
    // A merged pair of otherwise-valid edits leaves T-1 <-> T-2 in the store.
    await mutateTask(root, "T-1", (record) => {
      record.dependencies = ["T-2"];
    });
    await mutateTask(root, "T-2", (record) => {
      record.dependencies = ["T-1"];
    });

    for (const argv of [
      ["task", "create", "Blocked by cycle", ...ACTOR, "--json"],
      ["task", "edit", "T-1", "--add-label", "probe", ...ACTOR, "--json"],
      ["task", "list", "--ready", "--json"],
    ] as const) {
      const result = await run(argv);
      expect(result.exitCode).toBe(6);
      expect(result.stdout).toBe("");
      const error = diagnostic(result);
      expect(error).toMatchObject({
        error_type: "validation",
        message: "dependency_cycle",
        input: {
          tasks: ["T-1", "T-2"],
          cycle: ["T-1", "T-2", "T-1"],
          repair: { taskId: "T-1", dependencyId: "T-2" },
        },
      });
      expect(error.hint).toContain(
        "opum-tasks task edit T-1 --remove-dependency T-2",
      );
    }

    expect(
      (
        await run([
          "task",
          "edit",
          "T-1",
          "--remove-dependency",
          "T-2",
          ...ACTOR,
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      (await run(["task", "create", "After repair", ...ACTOR, "--json"]))
        .exitCode,
    ).toBe(0);
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: a three-task cycle reports all participants and removes the lexicographically first edge", async () => {
  await withStore(async (run, root) => {
    await createTaskAt(run, "T-1");
    await createTaskAt(run, "T-2");
    await createTaskAt(run, "T-3");
    await mutateTask(root, "T-1", (record) => {
      record.dependencies = ["T-3"];
    });
    await mutateTask(root, "T-3", (record) => {
      record.dependencies = ["T-2"];
    });
    await mutateTask(root, "T-2", (record) => {
      record.dependencies = ["T-1"];
    });

    const result = await run(["task", "list", "--ready", "--json"]);
    expect(result.exitCode).toBe(6);
    const error = diagnostic(result);
    expect(error).toMatchObject({
      error_type: "validation",
      message: "dependency_cycle",
      input: {
        tasks: ["T-1", "T-2", "T-3"],
        cycle: ["T-1", "T-3", "T-2", "T-1"],
        repair: { taskId: "T-1", dependencyId: "T-3" },
      },
    });
    expect(error.hint).toContain("T-1");
    expect(error.hint).toContain("T-2");
    expect(error.hint).toContain("T-3");
    expect(error.hint).toContain(
      "opum-tasks task edit T-1 --remove-dependency T-3",
    );
  });
});

test("OTSK-691: a stored dangling dependency names holder, field and target with --remove-dependency", async () => {
  await withStore(async (run, root) => {
    await createTaskAt(run, "T-1");
    await createTaskAt(run, "T-2");
    await mutateTask(root, "T-1", (record) => {
      record.dependencies = ["T-404"];
    });

    for (const argv of [
      ["task", "create", "Unrelated", ...ACTOR, "--json"],
      ["task", "edit", "T-2", "--add-label", "probe", ...ACTOR, "--json"],
      ["task", "list", "--ready", "--json"],
    ] as const) {
      const result = await run(argv);
      expect(result.exitCode).toBe(6);
      const error = diagnostic(result);
      expect(error).toMatchObject({
        error_type: "validation",
        message: "dependency_target_not_found",
        input: {
          holderId: "T-1",
          field: "dependencies",
          targetId: "T-404",
          origin: "existing",
        },
      });
      expect(error.hint).toContain("T-1");
      expect(error.hint).toContain("T-404");
      expect(error.hint).toContain(
        "opum-tasks task edit T-1 --remove-dependency T-404",
      );
    }

    expect(
      (
        await run([
          "task",
          "edit",
          "T-1",
          "--remove-dependency",
          "T-404",
          ...ACTOR,
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      (await run(["task", "create", "After repair", ...ACTOR, "--json"]))
        .exitCode,
    ).toBe(0);
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: a stored dangling parentId names holder, field and target with --clear-parent", async () => {
  await withStore(async (run, root) => {
    await createTaskAt(run, "T-1");
    await createTaskAt(run, "T-2");
    await mutateTask(root, "T-1", (record) => {
      record.parentId = "T-404";
    });

    for (const argv of [
      ["task", "create", "Unrelated", ...ACTOR, "--json"],
      ["task", "edit", "T-2", "--add-label", "probe", ...ACTOR, "--json"],
      ["task", "list", "--ready", "--json"],
    ] as const) {
      const result = await run(argv);
      expect(result.exitCode).toBe(6);
      const error = diagnostic(result);
      expect(error).toMatchObject({
        error_type: "validation",
        message: "dependency_target_not_found",
        input: {
          holderId: "T-1",
          field: "parentId",
          targetId: "T-404",
          origin: "existing",
        },
      });
      expect(error.hint).toContain("T-1");
      expect(error.hint).toContain("T-404");
      expect(error.hint).toContain("opum-tasks task edit T-1 --clear-parent");
    }

    expect(
      (await run(["task", "edit", "T-1", "--clear-parent", ...ACTOR, "--json"]))
        .exitCode,
    ).toBe(0);
    expect(
      (await run(["task", "create", "After repair", ...ACTOR, "--json"]))
        .exitCode,
    ).toBe(0);
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: a proposed edge to a missing target keeps the create-first remedy and names holder and target", async () => {
  await withStore(async (run) => {
    await createTaskAt(run, "T-2");

    const dependencyEdit = await run([
      "task",
      "edit",
      "T-2",
      "--add-dependency",
      "T-99",
      ...ACTOR,
      "--json",
    ]);
    expect(dependencyEdit.exitCode).toBe(6);
    const dependencyError = diagnostic(dependencyEdit);
    expect(dependencyError).toMatchObject({
      error_type: "validation",
      message: "dependency_target_not_found",
      input: {
        holderId: "T-2",
        field: "dependencies",
        targetId: "T-99",
        origin: "proposed",
      },
    });
    expect(dependencyError.hint).toContain("opum-tasks task create");
    expect(dependencyError.hint).toContain("--add-dependency");
    expect(dependencyError.hint).toContain(
      "opum-tasks task edit T-2 --add-dependency T-99",
    );

    const parentEdit = await run([
      "task",
      "edit",
      "T-2",
      "--parent",
      "T-99",
      ...ACTOR,
      "--json",
    ]);
    expect(parentEdit.exitCode).toBe(6);
    const parentError = diagnostic(parentEdit);
    expect(parentError).toMatchObject({
      error_type: "validation",
      message: "dependency_target_not_found",
      input: {
        holderId: "T-2",
        field: "parentId",
        targetId: "T-99",
        origin: "proposed",
      },
    });
    expect(parentError.hint).toContain("opum-tasks task create");
    expect(parentError.hint).toContain(
      "opum-tasks task edit T-2 --parent T-99",
    );

    const createMissing = await run([
      "task",
      "create",
      "New",
      "--id",
      "T-3",
      "--dependency",
      "T-99",
      ...ACTOR,
      "--json",
    ]);
    expect(createMissing.exitCode).toBe(6);
    expect(diagnostic(createMissing)).toMatchObject({
      error_type: "validation",
      message: "dependency_target_not_found",
      input: {
        holderId: "T-3",
        field: "dependencies",
        targetId: "T-99",
        origin: "proposed",
      },
    });

    // Clean graph is unaffected: create the missing target, set the edge, and
    // readiness still succeeds.
    await createTaskAt(run, "T-99");
    expect(
      (
        await run([
          "task",
          "edit",
          "T-2",
          "--add-dependency",
          "T-99",
          ...ACTOR,
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: duplicate aliases in the committed store are exit-6 validation, name both tasks, the key and the --remove-alias repair", async () => {
  await withStore(async (run, root) => {
    await createTaskAt(run, "T-2");
    await createTaskAt(run, "T-3");
    // The post-merge state: two branches each introduced the same alias.
    await mutateTask(root, "T-2", (record) => {
      record.aliases = ["dup"];
    });
    await mutateTask(root, "T-3", (record) => {
      record.aliases = ["dup"];
    });

    for (const argv of [
      ["task", "create", "Blocked by alias", ...ACTOR, "--json"],
      ["task", "edit", "T-2", "--add-label", "probe", ...ACTOR, "--json"],
      ["task", "list", "--ready", "--json"],
    ] as const) {
      const result = await run(argv);
      expect(result.exitCode).toBe(6);
      expect(result.stdout).toBe("");
      const error = diagnostic(result);
      expect(error).toMatchObject({
        error_type: "validation",
        message: "dependency_target_ambiguous",
        input: {
          key: "dup",
          alias: "dup",
          taskIds: ["T-2", "T-3"],
          kind: "alias",
          aliasOwnerId: "T-3",
          claims: [
            { taskId: "T-2", value: "dup", source: "alias" },
            { taskId: "T-3", value: "dup", source: "alias" },
          ],
        },
      });
      expect(error.hint).toContain("T-2");
      expect(error.hint).toContain("T-3");
      expect(error.hint).toContain('"dup"');
      // The one repair command names the task that stores the colliding
      // alias and its exact spelling (DEC-317 (a53)(ii)).
      expect(error.hint).toContain(
        'opum-tasks task edit T-3 --remove-alias "dup"',
      );
      expect(error.hint).not.toContain("hand-edit");
      expect(error.hint).not.toContain(
        "Read the latest task state and retry the operation.",
      );
    }
  });
});

test("OTSK-691: a clean graph is unaffected by the refusal naming", async () => {
  await withStore(async (run) => {
    await createTaskAt(run, "T-1");
    await createTaskAt(run, "T-2");
    await createTaskAt(run, "T-3", "--dependency", "T-1", "--parent", "T-1");
    expect(
      (
        await run([
          "task",
          "edit",
          "T-2",
          "--add-dependency",
          "T-1",
          ...ACTOR,
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: createTaskLinkSession.apply attaches cycle details for a proposed graph edge", () => {
  const first = createTask("T-1", { title: "A" });
  const second = createTask("T-2", { title: "B" });
  const session = createTaskLinkSession([
    { ...first, dependencies: ["T-2"] },
    second,
  ]);
  let caught: unknown;
  try {
    session.apply({ ...second, dependencies: ["T-1"] });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("dependency_cycle");
  expect((caught as { details?: unknown }).details).toEqual({
    code: "dependency_cycle",
    cycle: ["T-2", "T-1", "T-2"],
    tasks: ["T-1", "T-2"],
    repair: { taskId: "T-1", dependencyId: "T-2" },
  });
});

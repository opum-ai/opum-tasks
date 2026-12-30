import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commandHelp } from "../src/application/command-help.ts";
import { TaskService } from "../src/application/tasks/tasks.ts";
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-766: an agent is told when a task it works on is assigned to others,
 * and a finished or closed task names the tasks that wait for it.
 */

const PERSON = ["--actor", "pat", "--actor-kind", "human"] as const;
const agent = (id: string) =>
  [
    ...["--actor", id, "--actor-kind", "delegated-agent"],
    ...["--accountable-human", "pat"],
  ] as const;
const KIM = agent("kim");
const OTHER = agent("other");

async function withStore(
  body: (
    run: (...argv: string[]) => Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }>,
    json: (...argv: string[]) => Promise<Record<string, unknown>>,
    root: string,
  ) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "otsk766-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = root;
  const run = (...argv: string[]) => runQuest(argv, false);
  try {
    await body(
      run,
      async (...argv) => {
        const result = await run(...argv, "--json");
        expect({ argv, exit: result.exitCode }).toEqual({ argv, exit: 0 });
        return JSON.parse(result.stdout);
      },
      root,
    );
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(root, { recursive: true, force: true });
  }
}

const warned = (taskId: string, ...assignees: string[]) => [
  { code: "assigned_to_others", taskId, assignees },
];

test("an agent that isn't assigned is warned at start, tick, edit and finish", async () => {
  await withStore(async (run, json) => {
    await json(
      ...["task", "create", "A", "--assignee", "kim"],
      ...["--acceptance-criteria", '["c"]', ...PERSON],
    );
    for (const argv of [
      ["task", "start", "T-1"],
      ["task", "edit", "T-1", "--check-ac", "1"],
      ["task", "edit", "T-1", "--title", "B"],
    ]) {
      const reply = await json(...argv, ...OTHER);
      expect({ argv, warnings: reply.warnings }).toEqual({
        argv,
        warnings: warned("T-1", "kim"),
      });
    }
    const finished = await run("task", "complete", "T-1", ...OTHER);
    expect(finished.exitCode).toBe(0);
    expect(finished.stderr).toContain("Warning: T-1 is assigned to kim.");
  });
});

test("no warning for a person, the assignee, nobody assigned or a comment", async () => {
  await withStore(async (run, json) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    await json("task", "create", "Free", ...PERSON);
    const quiet: readonly (readonly string[])[] = [
      ["task", "edit", "T-1", "--title", "p", ...PERSON],
      ["task", "edit", "T-1", "--title", "k", ...KIM],
      ["task", "edit", "T-2", "--title", "o", ...OTHER],
      [
        "task",
        "edit",
        "T-1",
        "--add-comment",
        '[{"id":"c1","authorId":"other","body":"hello","createdAt":"2026-12-29T00:00:00Z"}]',
        ...OTHER,
      ],
      ["task", "start", "T-1", ...KIM],
    ];
    for (const argv of quiet) {
      const reply = await json(...argv);
      expect({ argv, keys: Object.keys(reply) }).toEqual({
        argv,
        keys: ["schemaVersion", "contractVersion", "kind", "data", "principal"],
      });
    }
    const human = await run("task", "complete", "T-1", ...PERSON);
    expect(human.stderr).not.toContain("assigned to");
  });
});

test("an edit that moves the assignment names who had the task before", async () => {
  await withStore(async (_run, json) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    const taken = await json(
      ...["task", "edit", "T-1", "--remove-assignee", "kim"],
      ...["--add-assignee", "other", ...OTHER],
    );
    expect(taken.warnings).toEqual(warned("T-1", "kim"));
  });
});

test("edit-batch warns once for each task of another that it changed", async () => {
  await withStore(async (_run, json, root) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    await json("task", "create", "B", "--assignee", "other", ...PERSON);
    await json("task", "create", "C", "--assignee", "lee", ...PERSON);
    const file = join(root, "ops.jsonl");
    const operations = [
      { reference: "T-1", patch: { summary: "s" } },
      { reference: "T-2", patch: { summary: "s" } },
      { reference: "T-3", patch: { removeAssignees: ["lee"] } },
      { reference: "T-1", patch: { description: "d" } },
      { reference: "T-9", patch: { summary: "s" } },
    ];
    await writeFile(
      file,
      operations
        .map((entry, index) =>
          JSON.stringify({ operationId: `op-${index}`, ...entry }),
        )
        .join("\n"),
    );
    const reply = await json("task", "edit-batch", "--file", file, ...OTHER);
    expect(reply.warnings).toEqual([
      ...warned("T-1", "kim"),
      ...warned("T-3", "lee"),
    ]);
  });
});

test("edit-batch names who had a finished task when it moves the assignment", async () => {
  await withStore(async (_run, json, root) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    await json("task", "start", "T-1", ...PERSON);
    await json("task", "complete", "T-1", ...PERSON);
    const file = join(root, "ops.jsonl");
    await writeFile(
      file,
      `${JSON.stringify({
        operationId: "1",
        reference: "T-1",
        patch: { addAssignees: ["x"] },
      })}\n`,
    );
    const reply = await json("task", "edit-batch", "--file", file, ...OTHER);
    expect(reply.warnings).toEqual(warned("T-1", "kim"));
  });
});

test("edit-batch names who had an archived task when it moves the assignment", async () => {
  await withStore(async (_run, json, root) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    await json("task", "archive", "T-1", ...PERSON);
    const file = join(root, "ops.jsonl");
    await writeFile(
      file,
      `${JSON.stringify({
        operationId: "1",
        reference: "T-1",
        patch: { addAssignees: ["x"] },
      })}\n`,
    );
    const reply = await json("task", "edit-batch", "--file", file, ...OTHER);
    expect(reply.warnings).toEqual(warned("T-1", "kim"));
  });
});

test("a broken question file does not change what start, edit, complete and close answer", async () => {
  await withStore(async (_run, json, root) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    await json("task", "create", "Waits", "--dependency", "T-1", ...PERSON);
    await json("task", "create", "Second", "--assignee", "kim", ...PERSON);
    await json(
      "task",
      "create",
      "Waits for it",
      "--dependency",
      "T-3",
      ...PERSON,
    );
    // ONE broken question file, at the path the question store reads: a
    // `question list` on this store exits 6 naming it, so the store really is
    // broken where questions live.
    await mkdir(join(root, ".opum", "tasks", "questions"), { recursive: true });
    await writeFile(
      join(root, ".opum", "tasks", "questions", "Q-1.json"),
      "{not json",
    );
    // Measured 2026-12-29: none of these four writes reads the question
    // store, so each one does its work -- exit 0, and the write really
    // happened -- and its answer is complete: the warnings and waiting
    // entries are all there. Hold that: a command that silently stopped
    // answering them, or started refusing the write, would fail this test.
    const started = await json("task", "start", "T-1", ...OTHER);
    expect(started.data).toMatchObject({ status: "In Progress" });
    expect(started.warnings).toEqual(warned("T-1", "kim"));

    const edited = await json("task", "edit", "T-1", "--title", "B", ...OTHER);
    expect(edited.data).toMatchObject({ title: "B" });
    expect(edited.warnings).toEqual(warned("T-1", "kim"));

    const completed = await json("task", "complete", "T-1", ...OTHER);
    expect(completed.data).toMatchObject({ status: "Done" });
    expect(completed.warnings).toEqual(warned("T-1", "kim"));
    expect(completed.waiting).toEqual(["T-2"]);

    const closed = await json(
      ...["task", "close", "T-3", "--resolution", "wont-do", ...OTHER],
    );
    expect(closed.data).toMatchObject({ status: "Closed" });
    expect(closed.warnings).toEqual(warned("T-3", "kim"));
    expect(closed.waiting).toEqual(["T-4"]);
  });
});

test("the five write helps name the keys their replies carry", () => {
  for (const name of [
    "task start",
    "task edit",
    "task edit-batch",
    "task complete",
    "task close",
  ] as const) {
    const summary = commandHelp[name]?.summary ?? "";
    expect({ name, mentionsWarnings: summary.includes("`warnings`") }).toEqual({
      name,
      mentionsWarnings: true,
    });
    const wantsWaiting = name === "task complete" || name === "task close";
    expect({ name, mentionsWaiting: summary.includes("`waiting`") }).toEqual({
      name,
      mentionsWaiting: wantsWaiting,
    });
  }
});

test("complete and close name the tasks that wait, also through an alias", async () => {
  await withStore(async (run, json, root) => {
    await json("task", "create", "A", "--alias", "OLD-7", ...PERSON);
    await json("task", "create", "Waits", "--dependency", "T-1", ...PERSON);
    await json("task", "create", "By alias", ...PERSON);
    // A dependency written with the alias, as a hand edit or an import leaves it.
    const path = join(root, ".opum", "tasks", "tasks", "T-3.json");
    const stored = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
      path,
      `${JSON.stringify({ ...stored, dependencies: ["old-7"] })}\n`,
    );
    await json("task", "create", "Second", ...PERSON);
    await json(
      "task",
      "create",
      "Waits for it",
      "--dependency",
      "T-4",
      ...PERSON,
    );

    await json("task", "start", "T-1", ...PERSON);
    const finished = await json("task", "complete", "T-1", ...PERSON);
    expect(finished.waiting).toEqual(["T-2", "T-3"]);

    const closed = await run(
      ...["task", "close", "T-4", "--resolution", "wont-do", ...PERSON],
    );
    expect(closed.stderr).toContain("Note: Waiting for T-4: T-5.");
  });
});

test("an agent whose id spells an assignee differently is the assignee", async () => {
  await withStore(async (_run, json) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    const started = await json("task", "start", "T-1", ...agent("Kim"));
    expect(Object.keys(started)).toEqual([
      "schemaVersion",
      "contractVersion",
      "kind",
      "data",
      "principal",
    ]);
  });
});

test("waiting leaves out dependents that are finished or closed", async () => {
  await withStore(async (_run, json, root) => {
    await json("task", "create", "A", ...PERSON);
    await json("task", "create", "Done dep", "--dependency", "T-1", ...PERSON);
    await json("task", "start", "T-2", ...PERSON);
    await json("task", "edit", "T-2", "--status", "Done", ...PERSON);
    await json(
      "task",
      "create",
      "Closed dep",
      "--dependency",
      "T-1",
      ...PERSON,
    );
    // A hand edit leaves a Closed record in the active folder, as an import
    // or an older store can.
    const path = join(root, ".opum", "tasks", "tasks", "T-3.json");
    const stored = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
      path,
      `${JSON.stringify({ ...stored, status: "Closed" })}\n`,
    );
    await json(
      "task",
      "create",
      "Waiting dep",
      "--dependency",
      "T-1",
      ...PERSON,
    );
    await json("task", "start", "T-1", ...PERSON);
    const finished = await json("task", "complete", "T-1", ...PERSON);
    expect(finished.waiting).toEqual(["T-4"]);
  });
});

test("an agent among several assignees is not warned, and all names are shown", async () => {
  await withStore(async (_run, json) => {
    await json(
      ...["task", "create", "A", "--assignee", "kim", "--assignee", "lee"],
      ...PERSON,
    );
    const second = await json("task", "start", "T-1", ...agent("lee"));
    expect(Object.keys(second)).toEqual([
      "schemaVersion",
      "contractVersion",
      "kind",
      "data",
      "principal",
    ]);
    const outsider = await json(
      "task",
      "edit",
      "T-1",
      "--title",
      "B",
      ...OTHER,
    );
    expect(outsider.warnings).toEqual(warned("T-1", "kim", "lee"));
  });
});

test("edit-batch: a comment-only item and an item that failed warn nobody", async () => {
  await withStore(async (_run, json, root) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    const file = join(root, "ops.jsonl");
    const operations = [
      {
        reference: "T-1",
        patch: {
          addComments: [
            {
              id: "c1",
              authorId: "other",
              body: "hello",
              createdAt: "2026-12-29T00:00:00Z",
            },
          ],
        },
      },
      // Moves the assignment but FAILS on the stale revision, so it must
      // warn nobody: a failed item did no work.
      {
        reference: "T-1",
        patch: { removeAssignees: ["kim"] },
        ifRevision: "not-the-stored-revision",
      },
    ];
    await writeFile(
      file,
      operations
        .map((entry, index) =>
          JSON.stringify({ operationId: `op-${index}`, ...entry }),
        )
        .join("\n"),
    );
    const reply = await json("task", "edit-batch", "--file", file, ...OTHER);
    expect(reply.warnings).toBeUndefined();
    const items = (reply.data as { items: { kind: string }[] }).items;
    expect(items.map((item) => item.kind)).toEqual(["updated", "error"]);
  });
});

test("an edit with a comment and another field still warns", async () => {
  await withStore(async (_run, json) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    const reply = await json(
      ...["task", "edit", "T-1", "--title", "B"],
      ...[
        "--add-comment",
        '[{"id":"c1","authorId":"other","body":"hello","createdAt":"2026-12-29T00:00:00Z"}]',
      ],
      ...OTHER,
    );
    expect(reply.warnings).toEqual(warned("T-1", "kim"));
  });
});

test("pause and archive give no warning", async () => {
  await withStore(async (_run, json) => {
    await json("task", "create", "A", "--assignee", "kim", ...PERSON);
    await json("task", "create", "B", "--assignee", "kim", ...PERSON);
    await json("task", "start", "T-1", ...KIM);
    for (const argv of [
      ["task", "pause", "T-1"],
      ["task", "archive", "T-2"],
    ]) {
      const reply = await json(...argv, ...OTHER);
      expect({ argv, keys: Object.keys(reply) }).toEqual({
        argv,
        keys: ["schemaVersion", "contractVersion", "kind", "data", "principal"],
      });
    }
  });
});

test("a read that fails after the write leaves exit 0 and a note", async () => {
  await withStore(async (run, json) => {
    await json("task", "create", "A", ...PERSON);
    await json("task", "start", "T-1", ...PERSON);
    const list = spyOn(TaskService.prototype, "list");
    list.mockImplementation(() => Promise.reject(new Error("simulated")));
    try {
      const finished = await run("task", "complete", "T-1", ...PERSON);
      expect(finished.exitCode).toBe(0);
      expect(finished.stderr).toContain(
        "Note: The tasks that wait for T-1 could not be read.",
      );
    } finally {
      list.mockRestore();
    }
    const viewed = await json("task", "view", "T-1");
    expect((viewed.data as { status: string }).status).toBe("Done");
  });
});

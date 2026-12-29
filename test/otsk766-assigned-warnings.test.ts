import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commandHelp } from "../src/application/command-help.ts";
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
    expect(closed.stderr).toContain("Waiting for T-4: T-5.");
  });
});

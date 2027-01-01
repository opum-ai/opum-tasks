import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  moveInstruction,
  unlinkInstruction,
} from "../src/domain/shell-quote.ts";
import { runQuest } from "../src/cli/main.ts";
import { LocalPlanningRepository } from "../src/adapters/planning/local-planning-repository.ts";
import { LocalTaskRepository } from "../src/application/tasks/local-task-repository.ts";

/** OTSK-781: a write refuses to replace a file that holds another record. */

const OPERATOR = ["--actor", "operator-1", "--actor-kind", "human"] as const;

type Mark = Readonly<Record<string, unknown>>;

const task = (id: string, extra: Mark = {}) => ({
  id,
  aliases: [],
  title: `Task ${id}`,
  status: "To Do",
  acceptanceCriteria: [],
  definitionOfDone: [],
  plan: [],
  implementationNotes: [],
  comments: [],
  labels: [],
  documentation: [],
  dependencies: [] as readonly string[],
  blockers: [],
  gates: [],
  gateEvents: [],
  ...extra,
});

const draft = (id: string, extra: Mark = {}) => ({
  id,
  title: `Draft ${id}`,
  labels: [],
  documentation: [],
  ...extra,
});

const question = (id: string, extra: Mark = {}) => ({
  id,
  title: `Question ${id}`,
  options: [
    { key: "a", label: "One", description: "first" },
    { key: "b", label: "Two", description: "second" },
  ],
  recommended: "a",
  status: "open",
  createdAt: "2026-12-29T00:00:00.000Z",
  updatedAt: "2026-12-29T00:00:00.000Z",
  ...extra,
});

type Result = Awaited<ReturnType<typeof runQuest>>;

async function withStore(
  files: Readonly<Record<string, unknown>>,
  body: (
    store: string,
    run: (...argv: string[]) => Promise<Result>,
  ) => Promise<void>,
) {
  const store = await mkdtemp(join(tmpdir(), "otsk781-file-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = store;
  try {
    for (const [path, value] of Object.entries(files)) {
      const target = join(store, ".opum", "tasks", path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, `${JSON.stringify(value)}\n`);
    }
    await body(store, (...argv) => runQuest([...argv, "--json"], false));
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(store, { recursive: true, force: true });
  }
}

const textOf = (store: string, path: string) =>
  readFile(join(store, ".opum", "tasks", path), "utf8");

const askArgs = (id: string, ...more: string[]) => [
  "question",
  "ask",
  "--id",
  id,
  "--title",
  "Which?",
  "--option",
  "a=One::first",
  "--option",
  "b=Two::second",
  "--recommend",
  "a",
  ...more,
  ...OPERATOR,
];

test("question ask with an explicit id refuses a file that holds another question and gives the mv command when the name is free", async () => {
  await withStore(
    { "questions/Q-1.json": question("Q-2") },
    async (store, run) => {
      const before = await textOf(store, "questions/Q-1.json");
      const result = await run(...askArgs("Q-1"));
      expect(result.exitCode).toBe(6);
      expect(result.stdout).toBe("");
      const error = JSON.parse(result.stderr) as {
        error_type: string;
        message: string;
      };
      expect(error.error_type).toBe("validation");
      expect(error.message).toContain(
        "record_file_name_mismatch: .opum/tasks/questions/Q-1.json holds Q-2, not Q-1; nothing was written.",
      );
      expect(error.message).toContain(
        moveInstruction(
          resolve(join(store, ".opum/tasks/questions/Q-1.json")),
          resolve(join(store, ".opum/tasks/questions/Q-2.json")),
        ),
      );
      expect(await textOf(store, "questions/Q-1.json")).toBe(before);
    },
  );
});

test("question answer refuses a file that holds another question and asks to compare both files when that name is taken", async () => {
  await withStore(
    {
      "questions/Q-1.json": question("Q-2"),
      "questions/Q-2.json": question("Q-1"),
    },
    async (store, run) => {
      const q1 = await textOf(store, "questions/Q-1.json");
      const q2 = await textOf(store, "questions/Q-2.json");
      const result = await run(
        "question",
        "answer",
        "Q-1",
        "--choice",
        "a",
        ...OPERATOR,
      );
      expect(result.exitCode).toBe(6);
      const error = JSON.parse(result.stderr) as {
        error_type: string;
        message: string;
      };
      expect(error.error_type).toBe("validation");
      expect(error.message).toContain(
        "record_file_name_mismatch: .opum/tasks/questions/Q-1.json holds Q-2, not Q-1; nothing was written.",
      );
      expect(error.message).toContain("Compare both files first");
      expect(error.message).toContain(
        ".opum/tasks/questions/Q-1.json and .opum/tasks/questions/Q-2.json",
      );
      expect(error.message).not.toContain("run the command again: mv");
      expect(await textOf(store, "questions/Q-1.json")).toBe(q1);
      expect(await textOf(store, "questions/Q-2.json")).toBe(q2);
    },
  );
});

test("task edit refuses a file that holds another task and writes nothing", async () => {
  await withStore(
    {
      "tasks/T-1.json": task("T-2"),
      "tasks/T-2.json": task("T-1"),
    },
    async (store, run) => {
      const t1 = await textOf(store, "tasks/T-1.json");
      const t2 = await textOf(store, "tasks/T-2.json");
      const result = await run(
        "task",
        "edit",
        "T-1",
        "--title",
        "Edited",
        ...OPERATOR,
      );
      expect(result.exitCode).toBe(6);
      const error = JSON.parse(result.stderr) as {
        error_type: string;
        message: string;
      };
      expect(error.error_type).toBe("validation");
      expect(error.message).toContain(
        "record_file_name_mismatch: .opum/tasks/tasks/T-1.json holds T-2, not T-1; nothing was written.",
      );
      expect(error.message).toContain("Compare both files first");
      expect(error.message).toContain(
        ".opum/tasks/tasks/T-1.json and .opum/tasks/tasks/T-2.json",
      );
      expect(await textOf(store, "tasks/T-1.json")).toBe(t1);
      expect(await textOf(store, "tasks/T-2.json")).toBe(t2);
    },
  );
});

test("draft edit refuses a file that holds another draft and writes no journal or record", async () => {
  await withStore(
    {
      "drafts/D-1.json": draft("D-2"),
      "drafts/D-2.json": draft("D-1"),
    },
    async (store, run) => {
      const d1 = await textOf(store, "drafts/D-1.json");
      const d2 = await textOf(store, "drafts/D-2.json");
      const result = await run(
        "draft",
        "edit",
        "D-1",
        "--title",
        "Edited",
        ...OPERATOR,
      );
      expect(result.exitCode).toBe(6);
      const error = JSON.parse(result.stderr) as {
        error_type: string;
        message: string;
      };
      expect(error.error_type).toBe("validation");
      expect(error.message).toContain(
        "record_file_name_mismatch: .opum/tasks/drafts/D-1.json holds D-2, not D-1; nothing was written.",
      );
      expect(error.message).toContain("Compare both files first");
      expect(error.message).toContain(
        ".opum/tasks/drafts/D-1.json and .opum/tasks/drafts/D-2.json",
      );
      expect(await textOf(store, "drafts/D-1.json")).toBe(d1);
      expect(await textOf(store, "drafts/D-2.json")).toBe(d2);
    },
  );
});

test("question ask --blocks refuses a wrongly named question file before blocking any task", async () => {
  await withStore(
    {
      "tasks/T-1.json": task("T-1"),
      "questions/Q-1.json": question("Q-2"),
    },
    async (store, run) => {
      const t1 = await textOf(store, "tasks/T-1.json");
      const q1 = await textOf(store, "questions/Q-1.json");
      const result = await run(...askArgs("Q-1", "--blocks", "T-1"));
      expect(result.exitCode).toBe(6);
      const error = JSON.parse(result.stderr) as {
        error_type: string;
        message: string;
      };
      expect(error.error_type).toBe("validation");
      expect(error.message).toContain(
        "record_file_name_mismatch: .opum/tasks/questions/Q-1.json holds Q-2, not Q-1; nothing was written.",
      );
      expect(error.message).toContain(
        moveInstruction(
          resolve(join(store, ".opum/tasks/questions/Q-1.json")),
          resolve(join(store, ".opum/tasks/questions/Q-2.json")),
        ),
      );
      expect(await textOf(store, "tasks/T-1.json")).toBe(t1);
      expect(await textOf(store, "questions/Q-1.json")).toBe(q1);
    },
  );
});

test("doctor names a question id twice, while question list still reads both records", async () => {
  await withStore(
    {
      "questions/Q-1.json": question("Q-1"),
      "questions/Q-2.json": question("Q-1"),
    },
    async (_store, run) => {
      const doctor = await run("doctor");
      expect(doctor.exitCode).toBe(0);
      const issues = (
        JSON.parse(doctor.stdout) as {
          data: {
            issues: {
              code: string;
              id: string;
              files: string[];
              problem: string;
            }[];
          };
        }
      ).data.issues;
      const found = issues.filter(
        (issue) => issue.code === "question_duplicate_identity",
      );
      expect(found.length).toBeGreaterThan(0);
      expect(found[0]?.id).toBe("Q-1");
      expect(found[0]?.files).toEqual([
        ".opum/tasks/questions/Q-1.json",
        ".opum/tasks/questions/Q-2.json",
      ]);
      expect(found[0]?.problem).toBe("more than one file holds this id");
      const list = await run("question", "list");
      expect(list.exitCode).toBe(0);
      expect(
        (JSON.parse(list.stdout) as { data: { id: string }[] }).data,
      ).toHaveLength(2);
    },
  );
});

test("question ask --blocks refuses swapped task files and writes no question or journal", async () => {
  await withStore(
    {
      "tasks/A-1.json": task("A-2"),
      "tasks/A-2.json": task("A-1"),
    },
    async (store, run) => {
      const a1 = await textOf(store, "tasks/A-1.json");
      const a2 = await textOf(store, "tasks/A-2.json");
      const result = await run(...askArgs("Q-1", "--blocks", "A-1"));
      expect(result.exitCode).toBe(6);
      expect(result.stdout).toBe("");
      const error = JSON.parse(result.stderr) as {
        error_type: string;
        message: string;
      };
      expect(error.error_type).toBe("validation");
      expect(error.message).toContain(
        "record_file_name_mismatch: .opum/tasks/tasks/A-1.json holds A-2, not A-1; nothing was written.",
      );
      expect(error.message).toContain("Compare both files first");
      expect(error.message).toContain(
        ".opum/tasks/tasks/A-1.json and .opum/tasks/tasks/A-2.json",
      );
      expect(await textOf(store, "tasks/A-1.json")).toBe(a1);
      expect(await textOf(store, "tasks/A-2.json")).toBe(a2);
      expect(existsSync(join(store, ".opum/tasks/questions/Q-1.json"))).toBe(
        false,
      );
      expect(existsSync(join(store, ".opum/tasks/.work.journal.json"))).toBe(
        false,
      );
    },
  );
});

test("question ask --blocks refuses when A-1 is stored under another file name and A-1.json holds A-2", async () => {
  await withStore(
    {
      "tasks/A-1.json": task("A-2"),
      "tasks/A-1-old.json": task("A-1"),
    },
    async (store, run) => {
      const a2 = await textOf(store, "tasks/A-1.json");
      const old = await textOf(store, "tasks/A-1-old.json");
      const result = await run(...askArgs("Q-1", "--blocks", "A-1"));
      expect(result.exitCode).toBe(6);
      expect(result.stdout).toBe("");
      const error = JSON.parse(result.stderr) as {
        error_type: string;
        message: string;
      };
      expect(error.error_type).toBe("validation");
      expect(error.message).toContain(
        "record_file_name_mismatch: .opum/tasks/tasks/A-1.json holds A-2, not A-1; nothing was written.",
      );
      expect(error.message).toContain(
        moveInstruction(
          resolve(join(store, ".opum/tasks/tasks/A-1.json")),
          resolve(join(store, ".opum/tasks/tasks/A-2.json")),
        ),
      );
      expect(await textOf(store, "tasks/A-1.json")).toBe(a2);
      expect(await textOf(store, "tasks/A-1-old.json")).toBe(old);
      expect(existsSync(join(store, ".opum/tasks/questions/Q-1.json"))).toBe(
        false,
      );
      expect(existsSync(join(store, ".opum/tasks/.work.journal.json"))).toBe(
        false,
      );
    },
  );
});

const swappedTasks = {
  "tasks/A-1.json": task("A-2"),
  "tasks/A-2.json": task("A-1", { status: "In Progress" }),
};

const swappedDrafts = {
  "drafts/D-1.json": draft("D-2"),
  "drafts/D-2.json": draft("D-1"),
};

const noJournal = (store: string) => {
  expect(
    existsSync(join(store, ".opum/tasks/tasks/.lifecycle.journal.json")),
  ).toBe(false);
  expect(existsSync(join(store, ".opum/tasks/.work.journal.json"))).toBe(false);
};

async function expectMoveRefused(
  store: string,
  run: (...argv: string[]) => Promise<Result>,
  argv: readonly string[],
  file: string,
  storedId: string,
  id: string,
  other: string,
) {
  const before = await textOf(store, file);
  const beforeOther = await textOf(store, other);
  const result = await run(...argv);
  expect(result.exitCode).toBe(6);
  expect(result.stdout).toBe("");
  const error = JSON.parse(result.stderr) as {
    error_type: string;
    message: string;
  };
  expect(error.error_type).toBe("validation");
  expect(error.message).toContain(
    `record_file_name_mismatch: .opum/tasks/${file} holds ${storedId}, not ${id}; nothing was written.`,
  );
  expect(error.message).toContain("Compare both files first");
  expect(error.message).toContain(
    `.opum/tasks/${file} and .opum/tasks/${other}`,
  );
  expect(await textOf(store, file)).toBe(before);
  expect(await textOf(store, other)).toBe(beforeOther);
  noJournal(store);
}

test("task archive refuses swapped task files and writes nothing", async () => {
  await withStore(swappedTasks, async (store, run) => {
    await expectMoveRefused(
      store,
      run,
      ["task", "archive", "A-1", ...OPERATOR],
      "tasks/A-1.json",
      "A-2",
      "A-1",
      "tasks/A-2.json",
    );
  });
});

test("task close refuses swapped task files and writes nothing", async () => {
  await withStore(swappedTasks, async (store, run) => {
    await expectMoveRefused(
      store,
      run,
      ["task", "close", "A-1", "--resolution", "wont-do", ...OPERATOR],
      "tasks/A-1.json",
      "A-2",
      "A-1",
      "tasks/A-2.json",
    );
  });
});

test("task complete refuses swapped task files and writes nothing", async () => {
  await withStore(swappedTasks, async (store, run) => {
    await expectMoveRefused(
      store,
      run,
      ["task", "complete", "A-1", ...OPERATOR],
      "tasks/A-1.json",
      "A-2",
      "A-1",
      "tasks/A-2.json",
    );
  });
});

test("draft promote refuses swapped draft files and writes nothing", async () => {
  await withStore(swappedDrafts, async (store, run) => {
    await expectMoveRefused(
      store,
      run,
      ["draft", "promote", "D-1", "--task-id", "T-9", ...OPERATOR],
      "drafts/D-1.json",
      "D-2",
      "D-1",
      "drafts/D-2.json",
    );
    expect(existsSync(join(store, ".opum/tasks/tasks/T-9.json"))).toBe(false);
  });
});

test("draft archive refuses swapped draft files and writes nothing", async () => {
  await withStore(swappedDrafts, async (store, run) => {
    await expectMoveRefused(
      store,
      run,
      ["draft", "archive", "D-1", ...OPERATOR],
      "drafts/D-1.json",
      "D-2",
      "D-1",
      "drafts/D-2.json",
    );
    expect(existsSync(join(store, ".opum/tasks/archive/drafts/D-1.json"))).toBe(
      false,
    );
  });
});

test("applyTransaction refuses a removal of a file that holds another task id and writes nothing", async () => {
  await withStore(swappedTasks, async (store) => {
    const planning = new LocalPlanningRepository(store, ".opum/tasks");
    const repository = new LocalTaskRepository(
      join(store, ".opum/tasks/tasks"),
      planning,
    );
    const before = await repository.readAll();
    const planningBefore = await planning.read();
    const a1 = await textOf(store, "tasks/A-1.json");
    const a2 = await textOf(store, "tasks/A-2.json");
    const failure = await repository
      .applyTransaction({
        expectedTaskRevision: before.revision,
        expectedPlanningRevision: planningBefore.revision,
        operationId: "swap-remove",
        ownedPaths: [],
        taskChanges: [{ taskId: "A-1", location: "tasks", remove: true }],
        milestones: planningBefore.milestones,
        decisions: planningBefore.decisions,
      })
      .then(
        () => new Error("the removal was not refused"),
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(
      "record_file_name_mismatch: .opum/tasks/tasks/A-1.json holds A-2, not A-1; nothing was written.",
    );
    expect((failure as Error).message).toContain("Compare both files first");
    expect((failure as Error).message).toContain(
      ".opum/tasks/tasks/A-1.json and .opum/tasks/tasks/A-2.json",
    );
    expect(await textOf(store, "tasks/A-1.json")).toBe(a1);
    expect(await textOf(store, "tasks/A-2.json")).toBe(a2);
    noJournal(store);
  });
});

test("ordinary task and draft moves still work", async () => {
  await withStore({ "tasks/A-1.json": task("A-1") }, async (store, run) => {
    expect(await run("task", "archive", "A-1", ...OPERATOR)).toMatchObject({
      exitCode: 0,
    });
    expect(existsSync(join(store, ".opum/tasks/archive/tasks/A-1.json"))).toBe(
      true,
    );
    expect(existsSync(join(store, ".opum/tasks/tasks/A-1.json"))).toBe(false);
  });
  await withStore(
    { "tasks/A-1.json": task("A-1", { status: "In Progress" }) },
    async (store, run) => {
      expect(await run("task", "complete", "A-1", ...OPERATOR)).toMatchObject({
        exitCode: 0,
      });
      expect(existsSync(join(store, ".opum/tasks/completed/A-1.json"))).toBe(
        true,
      );
      expect(existsSync(join(store, ".opum/tasks/tasks/A-1.json"))).toBe(false);
    },
  );
  await withStore({ "tasks/A-1.json": task("A-1") }, async (store, run) => {
    expect(
      await run("task", "close", "A-1", "--resolution", "wont-do", ...OPERATOR),
    ).toMatchObject({ exitCode: 0 });
    expect(existsSync(join(store, ".opum/tasks/completed/A-1.json"))).toBe(
      true,
    );
    expect(existsSync(join(store, ".opum/tasks/tasks/A-1.json"))).toBe(false);
  });
  await withStore({ "drafts/D-1.json": draft("D-1") }, async (store, run) => {
    expect(
      await run("draft", "promote", "D-1", "--task-id", "T-9", ...OPERATOR),
    ).toMatchObject({ exitCode: 0 });
    expect(existsSync(join(store, ".opum/tasks/tasks/T-9.json"))).toBe(true);
    expect(existsSync(join(store, ".opum/tasks/drafts/D-1.json"))).toBe(false);
  });
  await withStore({ "drafts/D-1.json": draft("D-1") }, async (store, run) => {
    expect(await run("draft", "archive", "D-1", ...OPERATOR)).toMatchObject({
      exitCode: 0,
    });
    expect(existsSync(join(store, ".opum/tasks/archive/drafts/D-1.json"))).toBe(
      true,
    );
    expect(existsSync(join(store, ".opum/tasks/drafts/D-1.json"))).toBe(false);
  });
});

test("a journal left for an interrupted archive refuses swapped files and settles once they are renamed", async () => {
  const at = "2026-12-29T00:00:00.000Z";
  const a1 = task("A-1", { updatedAt: at });
  const a2 = task("A-2", { updatedAt: at });
  await withStore(
    { "tasks/A-1.json": a2, "tasks/A-2.json": a1 },
    async (store, run) => {
      const dir = join(store, ".opum/tasks/tasks");
      const journalPath = join(dir, ".lifecycle.journal.json");
      const journalText = JSON.stringify({
        expectedRevision: "old-revision",
        operationId: "archive-A-1",
        ownedPaths: [
          ".opum/tasks/tasks/A-1.json",
          ".opum/tasks/archive/tasks/A-1.json",
        ],
        taskChanges: [
          { taskId: "A-1", location: "tasks", remove: true },
          { task: a1, location: "archive/tasks" },
        ],
        draftChanges: [],
      });
      await writeFile(journalPath, journalText);
      const a1Text = await textOf(store, "tasks/A-1.json");
      const a2Text = await textOf(store, "tasks/A-2.json");
      const archived = join(store, ".opum/tasks/archive/tasks/A-1.json");

      const refused = await run(
        "task",
        "edit",
        "A-2",
        "--title",
        "Edited",
        ...OPERATOR,
      );
      expect(refused.exitCode).toBe(6);
      expect(refused.stdout).toBe("");
      const error = JSON.parse(refused.stderr) as {
        error_type: string;
        message: string;
      };
      expect(error.error_type).toBe("validation");
      expect(error.message).toContain(
        "record_file_name_mismatch: .opum/tasks/tasks/A-1.json holds A-2, not A-1; nothing was written.",
      );
      expect(error.message).toContain("Compare both files first");
      expect(await textOf(store, "tasks/A-1.json")).toBe(a1Text);
      expect(await textOf(store, "tasks/A-2.json")).toBe(a2Text);
      expect(await readFile(journalPath, "utf8")).toBe(journalText);
      expect(existsSync(archived)).toBe(false);

      const temporary = join(store, "swap.tmp");
      await rename(join(dir, "A-1.json"), temporary);
      await rename(join(dir, "A-2.json"), join(dir, "A-1.json"));
      await rename(temporary, join(dir, "A-2.json"));

      const next = await run(
        "task",
        "edit",
        "A-2",
        "--title",
        "Edited",
        ...OPERATOR,
      );
      expect([0, 5]).toContain(next.exitCode);
      expect(existsSync(journalPath)).toBe(false);
      expect(existsSync(archived)).toBe(true);
      const archivedRecord = JSON.parse(await readFile(archived, "utf8")) as {
        id: string;
      };
      expect(archivedRecord.id).toBe("A-1");
      const retry =
        next.exitCode === 0
          ? next
          : await run("task", "edit", "A-2", "--title", "Edited", ...OPERATOR);
      expect(retry.exitCode, retry.stderr).toBe(0);
      const kept = JSON.parse(await textOf(store, "tasks/A-2.json")) as {
        id: string;
        title: string;
      };
      expect(kept.id).toBe("A-2");
      expect(kept.title).toBe("Edited");
      const view1 = await run("task", "view", "A-1");
      expect(view1.exitCode, view1.stderr).toBe(0);
      const view2 = await run("task", "view", "A-2");
      expect(view2.exitCode, view2.stderr).toBe(0);
    },
  );
});

function git(root: string, args: readonly string[]) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

async function withQuotedStore(
  files: Readonly<Record<string, unknown>>,
  body: (
    store: string,
    run: (...argv: string[]) => Promise<Result>,
  ) => Promise<void>,
  name = "pro ject’s !# $HOME; `x` #",
) {
  const parent = await mkdtemp(join(tmpdir(), "otsk781-quoted-"));
  const store = join(parent, name);
  await mkdir(store, { recursive: true });
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = store;
  try {
    for (const [path, value] of Object.entries(files)) {
      const target = join(store, ".opum", "tasks", path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, `${JSON.stringify(value)}\n`);
    }
    await body(store, (...argv) => runQuest([...argv, "--json"], false));
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(parent, { recursive: true, force: true });
  }
}

function printedMove(message: string): string {
  for (const marker of [
    "run the command again. In PowerShell: ",
    "run the command again: ",
  ]) {
    const at = message.lastIndexOf(marker);
    if (at !== -1) return message.slice(at + marker.length).trim();
  }
  throw new Error(`message names no command: ${message}`);
}

/** Run the printed move command the way the shell named for the platform
 * reads it. */
function runMove(command: string, cwd: string) {
  return process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-Command", command], {
        cwd,
        encoding: "utf8",
      })
    : spawnSync("sh", ["-c", command], { cwd, encoding: "utf8" });
}

test("the printed mv command works from a subfolder for a tracked file in a path with a space and shell characters", async () => {
  await withQuotedStore(
    { "tasks/A-1.json": task("A-2") },
    async (store, run) => {
      git(store, ["init", "-q", "-b", "work"]);
      git(store, ["add", ".opum/tasks/tasks/A-1.json"]);
      git(store, [
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "-m",
        "tracked",
      ]);
      const args = ["task", "create", "New", "--id", "A-1", ...OPERATOR];
      const refused = await run(...args);
      expect(refused.exitCode).toBe(6);
      const { message } = JSON.parse(refused.stderr) as { message: string };
      expect(message).toContain(
        "record_file_name_mismatch: .opum/tasks/tasks/A-1.json holds A-2, not A-1; nothing was written.",
      );
      const command = printedMove(message);
      // The answer is JSON: what a person copies is the text as it is printed.
      expect(refused.stderr).toContain(command);
      expect(
        command.startsWith(process.platform === "win32" ? "Move-Item " : "mv "),
      ).toBe(true);
      const subfolder = join(store, "sub folder");
      await mkdir(subfolder);
      const moved = runMove(command, subfolder);
      expect(moved.status, moved.stderr).toBe(0);
      const retried = await run(...args);
      expect(retried.exitCode, retried.stderr).toBe(0);
      expect(await textOf(store, "tasks/A-1.json")).toContain('"id":"A-1"');
      expect(await textOf(store, "tasks/A-2.json")).toContain('"id":"A-2"');
    },
  );
});

test("the printed mv command works from a subfolder for an untracked file in a path with a space and shell characters", async () => {
  await withQuotedStore(
    { "questions/Q-1.json": question("Q-2") },
    async (store, run) => {
      git(store, ["init", "-q", "-b", "work"]);
      await writeFile(join(store, "README.md"), "readme\n");
      git(store, ["add", "README.md"]);
      git(store, [
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "-m",
        "readme",
      ]);
      const args = askArgs("Q-1");
      const refused = await run(...args);
      expect(refused.exitCode).toBe(6);
      const { message } = JSON.parse(refused.stderr) as { message: string };
      expect(message).toContain(
        "record_file_name_mismatch: .opum/tasks/questions/Q-1.json holds Q-2, not Q-1; nothing was written.",
      );
      const command = printedMove(message);
      // The answer is JSON: what a person copies is the text as it is printed.
      expect(refused.stderr).toContain(command);
      expect(
        command.startsWith(process.platform === "win32" ? "Move-Item " : "mv "),
      ).toBe(true);
      const subfolder = join(store, "sub folder");
      await mkdir(subfolder);
      const moved = runMove(command, subfolder);
      expect(moved.status, moved.stderr).toBe(0);
      const retried = await run(...args);
      expect(retried.exitCode, retried.stderr).toBe(0);
      expect(await textOf(store, "questions/Q-1.json")).toContain('"id":"Q-1"');
      expect(await textOf(store, "questions/Q-2.json")).toContain('"id":"Q-2"');
      // Pasted once more, it replaces nothing: mv -n and Move-Item without
      // -Force both refuse an existing destination.
      runMove(command, subfolder);
      expect(await textOf(store, "questions/Q-1.json")).toContain('"id":"Q-1"');
      expect(await textOf(store, "questions/Q-2.json")).toContain('"id":"Q-2"');
    },
  );
});

test("a path that no quoting carries through JSON and the shell gives no command", async () => {
  await withQuotedStore(
    { "tasks/A-1.json": task("A-2") },
    async (store, run) => {
      const args = ["task", "create", "New", "--id", "A-1", ...OPERATOR];
      const { message } = JSON.parse((await run(...args)).stderr);
      const from = resolve(join(store, ".opum/tasks/tasks/A-1.json"));
      const to = resolve(join(store, ".opum/tasks/tasks/A-2.json"));
      const quoted = (path: string) =>
        `'${path.replaceAll("\\", "/").replaceAll("'", "''")}'`;
      expect(message).toEndWith(
        process.platform === "win32"
          ? `\nRename the file to A-2.json first, then run the command again. In PowerShell: Move-Item -LiteralPath ${quoted(from)} -Destination ${quoted(to)}`
          : "\nRename the file to A-2.json first, then run the command again.",
      );
    },
    "pro ject's",
  );
});

const PRINTED = [
  ["linux", moveInstruction, ": mv -n FROM TO"],
  ["darwin", unlinkInstruction, ": rm TO && cp FROM TO"],
  [
    "win32",
    moveInstruction,
    ". In PowerShell: Move-Item -LiteralPath FROM -Destination TO",
  ],
  [
    "win32",
    unlinkInstruction,
    ". In PowerShell: Remove-Item -LiteralPath TO; Copy-Item -LiteralPath FROM -Destination TO",
  ],
] as const;

test.each(PRINTED)(
  "%s: %p prints a command only for paths that stay one word",
  (platform, instruction, shape) => {
    const windows = platform === "win32";
    const step = instruction("/a/1", "/a/2", platform).split(/: |\. In/u)[0];
    const printed = (from: string, to: string) =>
      `${step}${shape.replaceAll("FROM", () => from).replaceAll("TO", () => to)}`;
    expect(instruction("/a/1.json", "/a b/$x; `y` !#.json", platform)).toBe(
      printed("'/a/1.json'", "'/a b/$x; `y` !#.json'"),
    );
    for (const quote of ["\u2018", "\u2019", "\u201a", "\u201b"]) {
      const kept = windows ? quote.repeat(2) : quote;
      expect(instruction(`/x${quote}/1`, `/y${quote}/2`, platform)).toBe(
        printed(`'/x${kept}/1'`, `'/y${kept}/2'`),
      );
    }
    expect(instruction("C:\\a's\\1", "/a/2", platform)).toBe(
      windows ? printed("'C:/a''s/1'", "'/a/2'") : `${step}.`,
    );
    for (const bad of ['/a"b', "/a\nb", "/a\u0007b", "/a\u009bb"]) {
      expect(instruction(bad, "/a/2", platform)).toBe(`${step}.`);
      expect(instruction("/a/1", bad, platform)).toBe(`${step}.`);
    }
  },
);

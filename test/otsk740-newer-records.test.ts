import { expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { LocalPlanningRepository } from "../src/adapters/planning/local-planning-repository.ts";
import { commandManifest } from "../src/application/command-contract.ts";
import { LocalTaskRepository } from "../src/application/tasks/local-task-repository.ts";
import { QUEST_VERSION } from "../src/application/version.ts";
import { runQuest } from "../src/cli/main.ts";
import { RecordNewerError } from "../src/domain/records.ts";
import type { TaskState } from "../src/domain/tasks/tasks.ts";
import type { PlanningRepository } from "../src/ports/planning.ts";

/** OTSK-740: a record of a newer version is read, not written. */

const OPERATOR = ["--actor", "operator-1", "--actor-kind", "human"] as const;
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const HINT =
  "Update Opum Tasks (npm install -g @opum-ai/tasks@latest) and retry. Reading still works.";
const SCHEMA_HINT = `${HINT} If you added $schema yourself, remove it.`;

type Mark = Readonly<Record<string, unknown>>;
const NEWER: Mark = { schemaVersion: 2 };

/** Every group of the version table that is known. */
const KNOWN: readonly Mark[] = [
  {},
  { schemaVersion: 1 },
  { $schema: "../schemas/task.json" },
  { $schema: "..\\schemas\\draft.json" },
  { $schema: "schemas/question.json" },
  { $schema: "../../.quest/schemas/planning.json" },
];
/** And every group that is newer. */
const UNKNOWN: readonly Mark[] = [
  { schemaVersion: 2 },
  { schemaVersion: "1" },
  { schemaVersion: 0 },
  { schemaVersion: 1.5 },
  { schemaVersion: null },
  { $schema: "https://host.example/schemas/task.json" },
  { $schema: "../schemas/page.json" },
  { $schema: "../myschemas/task.json" },
  { $schema: 1 },
];

function task(id: string, extra: Mark = {}): TaskState {
  return {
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
    dependencies: [],
    blockers: [],
    gates: [],
    gateEvents: [],
    ...extra,
  } as unknown as TaskState;
}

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
    { key: "a", label: "A", description: "" },
    { key: "b", label: "B", description: "" },
  ],
  recommended: "a",
  status: "open",
  ...extra,
});

const milestone = (id: string, extra: Mark = {}) => ({
  id,
  title: `Milestone ${id}`,
  status: "open",
  taskIds: [] as string[],
  ...extra,
});

const decision = (id: string, extra: Mark = {}) => ({
  id,
  title: `Decision ${id}`,
  outcome: "Undecided",
  status: "proposed",
  ...extra,
});

const at = (root: string, path: string) => join(root, ".opum", "tasks", path);

async function put(root: string, path: string, value: unknown): Promise<void> {
  const target = at(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(value)}\n`);
}

const planning = (
  root: string,
  milestones: readonly unknown[],
  decisions: readonly unknown[] = [],
  extra: Mark = {},
) => put(root, "planning.json", { ...extra, milestones, decisions });

const text = (root: string, path: string) => readFile(at(root, path), "utf8");

/** Every file below `root`, Git's folder and the id ledger included. */
async function files(root: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(root, {
    recursive: true,
    withFileTypes: true,
  }))
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      found[path] = await readFile(path, "base64");
    }
  return found;
}

type Result = Awaited<ReturnType<typeof runQuest>>;

async function withStore(
  body: (
    store: string,
    run: (...argv: string[]) => Promise<Result>,
  ) => Promise<void>,
) {
  const store = await mkdtemp(join(tmpdir(), "otsk740-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = store;
  try {
    await body(store, (...argv) => runQuest([...argv, "--json"], false));
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(store, { recursive: true, force: true });
  }
}

/** A real repository with a workspace, so ids are reserved in its ledger. */
async function withProject(
  body: (root: string, run: (...argv: string[]) => Result) => Promise<void>,
  folder = ".opum/tasks",
) {
  const root = await mkdtemp(join(tmpdir(), "otsk740-project-"));
  try {
    Bun.spawnSync(["git", "init", "-q", root]);
    await mkdir(join(root, folder, "tasks"), { recursive: true });
    await writeFile(
      join(root, folder, "workspace.toml"),
      "schemaVersion = 1\n",
    );
    const env = { ...process.env };
    delete env.OPUM_TASKS_TASK_STORE;
    await body(root, (...argv) => {
      const result = Bun.spawnSync([process.execPath, MAIN, ...argv], {
        cwd: root,
        env,
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The one refusal, whole. */
function expectNewer(result: Result, ...named: string[]): void {
  expect({ exit: result.exitCode, stdout: result.stdout }).toEqual({
    exit: 6,
    stdout: "",
  });
  const error = JSON.parse(result.stderr) as {
    error_type: string;
    message: string;
    hint: string;
    input: {
      reason: string;
      records: { file: string; field: string; value: string | null }[];
    };
  };
  expect(error.error_type).toBe("drift");
  expect(error.input.reason).toBe("record_newer");
  // OTSK-742: `value` is always null; only the text names a whole-number
  // schemaVersion.
  const tail = `, which Opum Tasks ${QUEST_VERSION} does not know. Nothing was written.`;
  expect(error.message).toEndWith(tail);
  const parts = error.message.slice(0, -tail.length).split("; ");
  expect(parts).toHaveLength(error.input.records.length);
  for (const [index, entry] of error.input.records.entries()) {
    expect(entry.value).toBeNull();
    const shown = parts[index] as string;
    expect(shown).toStartWith(`${entry.file} has `);
    const rest = shown.slice(`${entry.file} has `.length);
    if (rest !== `a ${entry.field} value`)
      expect(rest).toMatch(/^schemaVersion \d+$/u);
  }
  expect(error.hint).toBe(
    error.input.records.some((entry) => entry.field === "$schema")
      ? SCHEMA_HINT
      : HINT,
  );
  for (const name of named) expect(error.message).toContain(name);
}

/** Runs `argv`, expects the refusal and that no file changed. */
async function refused(
  root: string,
  run: (...argv: string[]) => Result | Promise<Result>,
  argv: readonly string[],
  ...named: string[]
): Promise<void> {
  const before = await files(root);
  expectNewer(await run(...argv), ...named);
  expect(await files(root)).toEqual(before);
}

async function succeeds(result: Result | Promise<Result>): Promise<Result> {
  const done = await result;
  expect({ exit: done.exitCode, stderr: done.stderr }).toEqual({
    exit: 0,
    stderr: "",
  });
  return done;
}

test("cleanup --confirm: planning.json changed by somebody else between read and write is a conflict", async () => {
  await withStore(async (store, run) => {
    await planning(store, [milestone("M-1", { status: "closed" })]);
    const read = LocalPlanningRepository.prototype.read;
    const changed = [milestone("M-1", { status: "closed" }), milestone("M-2")];
    const spy = spyOn(
      LocalPlanningRepository.prototype,
      "read",
    ).mockImplementation(async function (this: LocalPlanningRepository) {
      const snapshot = await read.call(this);
      await planning(store, changed);
      return snapshot;
    });
    try {
      const result = await run("cleanup", "--confirm", ...OPERATOR);
      expect({ exit: result.exitCode, stdout: result.stdout }).toEqual({
        exit: 5,
        stdout: "",
      });
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(await text(store, "planning.json")).milestones).toEqual(
      changed,
    );
  });
});

/** One kind per row: where it is stored, a write on it, and its view. */
const KINDS: readonly {
  readonly kind: string;
  readonly path: string;
  readonly seed: (store: string, mark: Mark) => Promise<void>;
  readonly write: readonly string[];
  readonly view: readonly string[];
}[] = [
  {
    kind: "task",
    path: "tasks/T-1.json",
    seed: (store, mark) => put(store, "tasks/T-1.json", task("T-1", mark)),
    write: ["task", "edit", "T-1", "--summary", "s", ...OPERATOR],
    view: ["task", "view", "T-1"],
  },
  {
    kind: "draft",
    path: "drafts/D-1.json",
    seed: (store, mark) => put(store, "drafts/D-1.json", draft("D-1", mark)),
    write: ["draft", "archive", "D-1", ...OPERATOR],
    view: ["draft", "view", "D-1"],
  },
  {
    kind: "question",
    path: "questions/Q-1.json",
    seed: (store, mark) =>
      put(store, "questions/Q-1.json", question("Q-1", mark)),
    write: ["question", "answer", "Q-1", "--choice", "a", ...OPERATOR],
    view: ["question", "view", "Q-1"],
  },
  {
    kind: "milestone entry",
    path: "planning.json",
    seed: (store, mark) => planning(store, [milestone("M-1", mark)]),
    write: ["milestone", "edit", "M-1", "--title", "n", ...OPERATOR],
    view: ["milestone", "view", "M-1"],
  },
  {
    kind: "decision entry",
    path: "planning.json",
    seed: (store, mark) => planning(store, [], [decision("DEC-1", mark)]),
    write: ["decision", "edit", "DEC-1", "--title", "n", ...OPERATOR],
    view: ["decision", "view", "DEC-1"],
  },
  {
    kind: "planning.json itself",
    path: "planning.json",
    seed: (store, mark) => planning(store, [milestone("M-1")], [], mark),
    write: ["milestone", "edit", "M-1", "--title", "n", ...OPERATOR],
    view: ["milestone", "view", "M-1"],
  },
];

test("test 13: every value of the version table, for every kind", async () => {
  for (const row of KINDS) {
    for (const mark of UNKNOWN)
      await withStore(async (store, run) => {
        await row.seed(store, mark);
        const before = await files(store);
        const result = await run(...row.write);
        expect({
          kind: row.kind,
          mark,
          exit: result.exitCode,
        }).toEqual({ kind: row.kind, mark, exit: 6 });
        expectNewer(result, `.opum/tasks/${row.path} has`);
        expect(await files(store)).toEqual(before);
        // OTSK-742: reading works, and says that the record is newer.
        const view = await run(...row.view);
        expect({ kind: row.kind, mark, exit: view.exitCode }).toEqual({
          kind: row.kind,
          mark,
          exit: 0,
        });
        expect(view.stderr).toStartWith(`Warning: .opum/tasks/${row.path} has`);
      });
    for (const mark of KNOWN)
      await withStore(async (store, run) => {
        await row.seed(store, mark);
        const result = await run(...row.write);
        expect({
          kind: row.kind,
          mark,
          exit: result.exitCode,
          stderr: result.stderr,
        }).toEqual({ kind: row.kind, mark, exit: 0, stderr: "" });
      });
  }
}, 120_000);

test("the message names the file as read, and never shows a $schema", async () => {
  await withStore(async (store, run) => {
    await put(
      store,
      "tasks/T-1.json",
      task("T-1", {
        $schema: `https://host.ex​ample/${"a".repeat(200)}`,
      }),
    );
    const result = await run(
      ...["task", "edit", "T-1", "--summary", "s", ...OPERATOR],
    );
    expectNewer(result, ".opum/tasks/tasks/T-1.json has a $schema value");
    expect(result.stderr).not.toContain("aaaa");
    const [entry] = JSON.parse(result.stderr).input.records;
    expect(entry).toEqual({
      file: ".opum/tasks/tasks/T-1.json",
      id: "T-1",
      field: "$schema",
      value: null,
      problem: "newer_version",
    });
  });
});

/** Every task command of the table, each on one newer task. */
const TASK_WRITES: Readonly<
  Record<
    string,
    {
      readonly argv: readonly string[];
      readonly status?: string;
      readonly folder?: string;
      readonly blocked?: boolean;
    }
  >
> = {
  "task complete": { argv: ["complete", "T-1"], status: "Done" },
  "task close": {
    argv: ["close", "T-1", "--resolution", "wont-do"],
  },
  "task archive": { argv: ["archive", "T-1"] },
  "task demote": { argv: ["demote", "T-1", "--to", "To Do"] },
  "task start": { argv: ["start", "T-1"] },
  "task pause": { argv: ["pause", "T-1"], status: "In Progress" },
  "task block": {
    argv: ["block", "T-1", "--question", "Q-1", "--reason", "r"],
  },
  "task unblock": {
    argv: ["unblock", "T-1", "--question", "Q-1", "--reason", "r"],
    blocked: true,
  },
  "task edit": { argv: ["edit", "T-1", "--summary", "s"] },
  "task edit of a completed task": {
    argv: ["edit", "T-1", "--summary", "s"],
    folder: "completed",
    status: "Done",
  },
  "task demote of a completed task": {
    argv: ["demote", "T-1", "--to", "To Do"],
    folder: "completed",
    status: "Done",
  },
};

test("every command that writes one task refuses a newer one, and writes it when it is known", async () => {
  for (const [name, row] of Object.entries(TASK_WRITES))
    for (const newer of [true, false])
      await withStore(async (store, run) => {
        const folder = row.folder ?? "tasks";
        await put(
          store,
          `${folder}/T-1.json`,
          task("T-1", {
            ...(newer ? NEWER : {}),
            // `demote` needs somewhere to come down from.
            status:
              row.status ?? (name === "task demote" ? "In Progress" : "To Do"),
            ...(row.blocked
              ? {
                  blockers: [
                    {
                      kind: "opened",
                      blockId: "Q-1",
                      actorId: "operator-1",
                      at: "2026-01-01T00:00:00.000Z",
                      reason: "r",
                    },
                  ],
                }
              : {}),
          }),
        );
        await put(store, "questions/Q-1.json", question("Q-1"));
        const argv = ["task", ...row.argv, ...OPERATOR];
        if (newer) await refused(store, run, argv, `${folder}/T-1.json has`);
        else await succeeds(run(...argv));
      });
}, 120_000);

test("test 14: a milestone change with either side newer writes neither", async () => {
  const create = ["task", "create", "New", "--milestone", "M-1", ...OPERATOR];
  const link = ["task", "edit", "T-1", "--milestone", "M-1", ...OPERATOR];
  const unlink = ["task", "edit", "T-1", "--clear-milestone", ...OPERATOR];
  await withStore(async (store, run) => {
    // Healthy task, newer milestone.
    await put(store, "tasks/T-1.json", task("T-1"));
    await planning(store, [milestone("M-1", NEWER)]);
    await refused(store, run, link, "planning.json has schemaVersion 2");
    await refused(store, run, create, "planning.json has schemaVersion 2");
  });
  await withStore(async (store, run) => {
    // Newer task, healthy milestone.
    await put(store, "tasks/T-1.json", task("T-1", NEWER));
    await planning(store, [milestone("M-1")]);
    await refused(store, run, link, "tasks/T-1.json has schemaVersion 2");
  });
  await withStore(async (store, run) => {
    // Both newer: both are named.
    await put(store, "tasks/T-1.json", task("T-1", NEWER));
    await planning(store, [milestone("M-1", NEWER)]);
    await refused(store, run, link, "tasks/T-1.json", "planning.json");
  });
  await withStore(async (store, run) => {
    // Leaving a newer milestone changes it.
    await put(store, "tasks/T-1.json", task("T-1", { milestoneId: "M-1" }));
    await planning(store, [
      milestone("M-1", { ...NEWER, taskIds: ["T-1"] }),
      milestone("M-2"),
    ]);
    await refused(store, run, unlink, "planning.json has schemaVersion 2");
    await refused(
      store,
      run,
      ["task", "edit", "T-1", "--milestone", "M-2", ...OPERATOR],
      "planning.json has schemaVersion 2",
    );
  });
  await withStore(async (store, run) => {
    // A newer mark on the file itself, and neither is newer.
    await put(store, "tasks/T-1.json", task("T-1"));
    await planning(store, [milestone("M-1")], [], NEWER);
    await refused(store, run, link, "planning.json has schemaVersion 2");
    await refused(store, run, create, "planning.json has schemaVersion 2");
    await planning(store, [milestone("M-1"), milestone("M-2", NEWER)]);
    await succeeds(run(...link));
    await succeeds(run(...create));
  });
});

test("test 15: a newer mark that appears after the read is refused under the lock", async () => {
  await withStore(async (store) => {
    await put(store, "tasks/T-1.json", task("T-1"));
    const newer = `${JSON.stringify(task("T-1", NEWER))}\n`;
    let armed = false;
    // The file turns newer right after the locked read of all records.
    class Late extends LocalTaskRepository {
      protected override async readRecordFile(path: string): Promise<string> {
        const content = await super.readRecordFile(path);
        if (armed && path.endsWith("T-1.json")) await writeFile(path, newer);
        return content;
      }
    }
    const repository = new Late(at(store, "tasks"));
    for (const write of [
      (revision: string) =>
        repository.write({
          task: task("T-1", { title: "edited" }),
          expectedRevision: revision,
          operationId: "op",
          ownedPaths: [],
        }),
      (revision: string) =>
        repository.writeLifecycle({
          expectedRevision: revision,
          operationId: "op",
          ownedPaths: [],
          taskChanges: [
            { taskId: "T-1", location: "tasks", remove: true },
            { task: task("T-1"), location: "completed" },
          ],
          draftChanges: [],
        }),
    ]) {
      armed = false;
      await put(store, "tasks/T-1.json", task("T-1"));
      const { revision } = await repository.readAll();
      armed = true;
      await expect(write(revision)).rejects.toBeInstanceOf(RecordNewerError);
      expect(await text(store, "tasks/T-1.json")).toBe(newer);
      expect(await readdir(at(store, "tasks"))).toEqual(["T-1.json"]);
      await expect(readdir(at(store, "completed"))).rejects.toThrow();
    }
  });
});

test("test 15: planning.json turning newer after the early check restores the tasks byte for byte", async () => {
  await withStore(async (store) => {
    const unusual = `  ${JSON.stringify(task("T-1"), null, 4)}\r\n`;
    await put(store, "tasks/T-1.json", task("T-1"));
    await writeFile(at(store, "tasks/T-1.json"), unusual);
    await planning(store, [milestone("M-1")]);
    const real = new LocalPlanningRepository(store, ".opum/tasks");
    const marked = `${JSON.stringify({ ...NEWER, milestones: [milestone("M-1")], decisions: [] })}\n`;
    const late: PlanningRepository = {
      read: () => real.read(),
      write: (request) => real.write(request),
      newerMarks: async (next, fileToo) => {
        const found = await real.newerMarks(next, fileToo);
        await writeFile(at(store, "planning.json"), marked);
        return found;
      },
    };
    const repository = new LocalTaskRepository(at(store, "tasks"), late);
    await expect(
      repository.applyTransaction({
        expectedTaskRevision: (await repository.readAll()).revision,
        expectedPlanningRevision: (await real.read()).revision,
        operationId: "op",
        ownedPaths: [],
        taskChanges: [
          {
            task: task("T-1", { milestoneId: "M-1" }),
            location: "tasks",
          },
        ],
        milestones: [{ ...milestone("M-1"), taskIds: ["T-1"] } as never],
        decisions: [],
      }),
    ).rejects.toBeInstanceOf(RecordNewerError);
    expect(await text(store, "tasks/T-1.json")).toBe(unusual);
    expect(await text(store, "planning.json")).toBe(marked);
  });
});

test("test 16: edit-batch writes around a newer task; edit refuses a completed one", async () => {
  await withStore(async (store, run) => {
    await put(store, "tasks/T-1.json", task("T-1"));
    await put(store, "tasks/T-2.json", task("T-2", NEWER));
    await put(store, "tasks/T-3.json", task("T-3"));
    await put(
      store,
      "completed/T-4.json",
      task("T-4", { ...NEWER, status: "Done" }),
    );
    const second = await text(store, "tasks/T-2.json");
    const fourth = await text(store, "completed/T-4.json");
    const operations = join(store, "operations.jsonl");
    await writeFile(
      operations,
      ["T-1", "T-2", "T-4", "T-3"]
        .map((reference) =>
          JSON.stringify({
            reference,
            operationId: reference,
            patch: { summary: "batch" },
          }),
        )
        .join("\n"),
    );
    const batch = await succeeds(
      run("task", "edit-batch", "--file", operations, ...OPERATOR),
    );
    const items = JSON.parse(batch.stdout).data.items as {
      kind: string;
      message?: string;
    }[];
    expect(items.map((item) => item.kind)).toEqual([
      "updated",
      "error",
      "error",
      "updated",
    ]);
    expect(items[1]?.message).toBe(
      `.opum/tasks/tasks/T-2.json has schemaVersion 2, which Opum Tasks ${QUEST_VERSION} does not know. Nothing was written.`,
    );
    expect(items[2]?.message).toContain(".opum/tasks/completed/T-4.json");
    for (const id of ["T-1", "T-3"])
      expect(JSON.parse(await text(store, `tasks/${id}.json`)).summary).toBe(
        "batch",
      );
    await refused(
      store,
      run,
      ["task", "edit", "T-4", "--summary", "s", ...OPERATOR],
      "completed/T-4.json",
    );
    expect(await text(store, "tasks/T-2.json")).toBe(second);
    expect(await text(store, "completed/T-4.json")).toBe(fourth);
  });
});

test("a newer milestone or decision blocks only its own change; a newer planning.json blocks all", async () => {
  const own: readonly (readonly string[])[] = [
    ["milestone", "edit", "M-1", "--title", "n"],
    ["milestone", "delete", "M-1"],
    ["milestone", "archive", "M-1"],
    ["decision", "edit", "DEC-1", "--title", "n"],
    ["decision", "delete", "DEC-1"],
  ];
  const others: readonly (readonly string[])[] = [
    ["milestone", "create", "New"],
    ["decision", "create", "New"],
    ["milestone", "edit", "M-2", "--title", "n"],
    ["milestone", "archive", "M-2"],
    ["milestone", "delete", "M-2"],
    ["decision", "edit", "DEC-2", "--title", "n"],
    ["decision", "delete", "DEC-2"],
  ];
  await withStore(async (store, run) => {
    await planning(
      store,
      [milestone("M-1", NEWER), milestone("M-2")],
      [decision("DEC-1", NEWER), decision("DEC-2")],
    );
    for (const argv of own)
      await refused(store, run, [...argv, ...OPERATOR], "planning.json");
    for (const argv of others) await succeeds(run(...argv, ...OPERATOR));
    const stored = JSON.parse(await text(store, "planning.json"));
    expect(stored.milestones[0]).toEqual(milestone("M-1", NEWER));
    expect(stored.decisions[0]).toEqual(decision("DEC-1", NEWER));
  });
  await withStore(async (store, run) => {
    await planning(
      store,
      [milestone("M-1"), milestone("M-2")],
      [decision("DEC-1"), decision("DEC-2")],
      NEWER,
    );
    for (const argv of [...own, ...others])
      await refused(store, run, [...argv, ...OPERATOR], "planning.json");
  });
});

test("test 17: cleanup deletes nothing when one entry to delete is newer, and the preview names it", async () => {
  await withStore(async (store, run) => {
    await planning(store, [
      milestone("M-1", { status: "closed" }),
      milestone("M-2", { status: "closed", ...NEWER }),
    ]);
    await refused(
      store,
      run,
      ["cleanup", "--confirm", ...OPERATOR],
      "planning.json has schemaVersion 2",
    );
    const preview = await succeeds(run("cleanup", "--dry-run", ...OPERATOR));
    expect(JSON.parse(preview.stdout).data).toEqual({
      milestoneIds: ["M-1", "M-2"],
      decisionIds: [],
      dryRun: true,
      newer: [
        {
          file: ".opum/tasks/planning.json",
          id: "M-2",
          field: "schemaVersion",
          value: null,
          problem: "newer_version",
        },
      ],
    });
  });
  await withStore(async (store, run) => {
    // A newer entry that stays: cleanup works, and the preview is as before.
    await planning(store, [
      milestone("M-1", { status: "closed" }),
      milestone("M-2", NEWER),
    ]);
    const preview = await succeeds(run("cleanup", "--dry-run", ...OPERATOR));
    expect(JSON.parse(preview.stdout).data).toEqual({
      milestoneIds: ["M-1"],
      decisionIds: [],
      dryRun: true,
    });
    await succeeds(run("cleanup", "--confirm", ...OPERATOR));
    expect(JSON.parse(await text(store, "planning.json")).milestones).toEqual([
      milestone("M-2", NEWER),
    ]);
  });
});

test("draft promote, draft archive, question answer and question withdraw refuse a newer record", async () => {
  await withStore(async (store, run) => {
    await put(store, "drafts/D-1.json", draft("D-1", NEWER));
    await put(store, "questions/Q-1.json", question("Q-1", NEWER));
    for (const argv of [
      ["draft", "promote", "D-1"],
      ["draft", "promote", "D-1", "--task-id", "T-9"],
      ["draft", "archive", "D-1"],
      ["draft", "edit", "D-1", "--title", "x"],
    ])
      await refused(store, run, [...argv, ...OPERATOR], "drafts/D-1.json");
    // Only an archived idea can be restored.
    await put(store, "archive/drafts/D-2.json", draft("D-2", NEWER));
    await refused(
      store,
      run,
      ["draft", "restore", "D-2", ...OPERATOR],
      "archive/drafts/D-2.json",
    );
    for (const argv of [
      ["question", "answer", "Q-1", "--choice", "a"],
      ["question", "withdraw", "Q-1", "--reason", "r"],
    ])
      await refused(store, run, [...argv, ...OPERATOR], "questions/Q-1.json");
  });
  await withStore(async (store, run) => {
    // Newer and already answered: the version is what is said.
    await put(
      store,
      "questions/Q-1.json",
      question("Q-1", {
        ...NEWER,
        status: "answered",
        answer: {
          choice: "a",
          answeredAt: "2026-01-01T00:00:00.000Z",
          actor: "operator-1",
        },
      }),
    );
    await refused(
      store,
      run,
      ["question", "answer", "Q-1", "--choice", "a", ...OPERATOR],
      "questions/Q-1.json",
    );
  });
});

/** Every record-writing command of the manifest, run beside newer records that
 * it does not change. */
const BESIDE: Readonly<Record<string, readonly string[]>> = {
  "task create": ["task", "create", "New"],
  "task edit": ["task", "edit", "T-1", "--add-dependency", "T-2"],
  "task edit-batch": ["task", "edit-batch", "--file", "ops.jsonl"],
  "task start": ["task", "start", "T-1"],
  "task pause": ["task", "pause", "T-1"],
  "task block": ["task", "block", "T-1", "--question", "Q-2", "--reason", "r"],
  "task unblock": [
    ...["task", "unblock", "T-1", "--question", "Q-2", "--reason", "r"],
  ],
  "task complete": ["task", "complete", "T-4"],
  "task demote": ["task", "demote", "T-4", "--to", "To Do"],
  "task close": [
    ...["task", "close", "T-3", "--resolution", "duplicate"],
    ...["--survivor", "T-2"],
  ],
  "task archive": ["task", "archive", "T-1"],
  "draft create": ["draft", "create", "New"],
  "draft edit": ["draft", "edit", "D-2", "--title", "n"],
  "draft promote": ["draft", "promote", "D-2"],
  "draft archive": ["draft", "archive", "D-3"],
  "draft restore": ["draft", "restore", "D-3"],
  "milestone create": ["milestone", "create", "New"],
  "milestone edit": ["milestone", "edit", "M-2", "--title", "n"],
  "milestone archive": ["milestone", "archive", "M-2"],
  "milestone delete": ["milestone", "delete", "M-3"],
  "decision create": ["decision", "create", "New"],
  "decision edit": ["decision", "edit", "DEC-2", "--title", "n"],
  "decision delete": ["decision", "delete", "DEC-3"],
  "question ask": [
    ...["question", "ask", "--title", "New", "--recommend", "a"],
    ...["--option", "a=A:x", "--option", "b=B:y"],
  ],
  "question answer": ["question", "answer", "Q-2", "--choice", "a"],
  "question withdraw": ["question", "withdraw", "Q-3", "--reason", "r"],
  cleanup: ["cleanup", "--confirm"],
};

/** Mutating manifest entries with their own tests here, or no record. */
const ELSEWHERE = new Set([
  "init",
  "init --reconfigure",
  "agents",
  "migrate",
  "migration backlog apply",
  "migration backlog rollback",
]);

test("every record-writing command works beside newer records and leaves them alone", async () => {
  expect(
    commandManifest.commands
      .filter((entry) => entry.mutates && !ELSEWHERE.has(entry.name))
      .map((entry): string => entry.name)
      .sort(),
  ).toEqual(Object.keys(BESIDE).sort());
  await withStore(async (store, run) => {
    await put(store, "tasks/T-1.json", task("T-1"));
    await put(store, "tasks/T-2.json", task("T-2", NEWER));
    await put(store, "tasks/T-3.json", task("T-3"));
    await put(store, "tasks/T-4.json", task("T-4", { status: "Done" }));
    await put(store, "drafts/D-1.json", draft("D-1", NEWER));
    await put(store, "drafts/D-2.json", draft("D-2"));
    await put(store, "drafts/D-3.json", draft("D-3"));
    await put(store, "questions/Q-1.json", question("Q-1", NEWER));
    await put(store, "questions/Q-2.json", question("Q-2"));
    await put(store, "questions/Q-3.json", question("Q-3"));
    await planning(
      store,
      [milestone("M-1", NEWER), milestone("M-2"), milestone("M-3")],
      [decision("DEC-1", NEWER), decision("DEC-2"), decision("DEC-3")],
    );
    const operations = join(store, "ops.jsonl");
    await writeFile(
      operations,
      JSON.stringify({
        reference: "T-1",
        operationId: "op-1",
        patch: { summary: "s" },
      }),
    );
    const newer = async () => ({
      task: await text(store, "tasks/T-2.json"),
      draft: await text(store, "drafts/D-1.json"),
      question: await text(store, "questions/Q-1.json"),
      milestone: JSON.parse(await text(store, "planning.json")).milestones[0],
      decision: JSON.parse(await text(store, "planning.json")).decisions[0],
    });
    const before = await newer();
    for (const [name, argv] of Object.entries(BESIDE)) {
      const result = await run(
        ...argv.map((word) => (word === "ops.jsonl" ? operations : word)),
        ...OPERATOR,
      );
      expect({
        name,
        exit: result.exitCode,
        stderr: result.stderr,
      }).toEqual({ name, exit: 0, stderr: "" });
    }
    expect(await newer()).toEqual(before);
  });
}, 60_000);

test("a refusal reserves no id and writes no file, in a real repository", async () => {
  await withProject(async (root, run) => {
    await put(root, "drafts/D-1.json", draft("D-1", NEWER));
    await planning(root, [milestone("M-1", NEWER)]);
    await refused(
      root,
      run,
      ["task", "create", "New", "--milestone", "M-1", ...OPERATOR, "--json"],
      "planning.json",
    );
    await refused(
      root,
      run,
      ["draft", "promote", "D-1", ...OPERATOR, "--json"],
      "drafts/D-1.json",
    );
    await planning(root, [], [], NEWER);
    for (const family of ["milestone", "decision"])
      await refused(
        root,
        run,
        [family, "create", "New", ...OPERATOR, "--json"],
        "planning.json",
      );
  });
}, 60_000);

/** A project with one Backlog source task that names a milestone. */
async function backlogProject(
  body: (
    root: string,
    run: (...argv: string[]) => Result,
    digest: string,
    apply: string[],
    rollback: string[],
  ) => Promise<void>,
) {
  await withProject(async (root, run) => {
    const source = join(root, "source");
    await mkdir(join(source, "backlog", "tasks"), { recursive: true });
    await writeFile(
      join(source, "backlog", "tasks", "task-1.md"),
      "---\nid: TASK-1\ntitle: imported\nstatus: To Do\nmilestone: Import me\n---\n\nText.\n",
    );
    const preview = await succeeds(
      run("migration", "backlog", "preview", "--source", source, "--json"),
    );
    const digest = JSON.parse(preview.stdout).data.digest as string;
    await body(
      root,
      run,
      digest,
      [
        ...["migration", "backlog", "apply", "--source", source],
        ...["--digest", digest, ...OPERATOR, "--json"],
      ],
      [
        ...["migration", "backlog", "rollback", "--digest", digest],
        ...[...OPERATOR, "--json"],
      ],
    );
  });
}

const linked = (extra: Mark = {}) =>
  milestone("M-1", { title: "Import me", ...extra });

test("test 18: migration backlog apply refuses before the id, the receipt and the first write", async () => {
  await backlogProject(async (root, run, _digest, apply) => {
    await planning(root, [linked(NEWER)]);
    await refused(root, run, apply, "planning.json has schemaVersion 2");
    await planning(root, [linked()], [], NEWER);
    await refused(root, run, apply, "planning.json has schemaVersion 2");
    // A newer entry the import does not change does not stop it.
    await planning(root, [linked(), milestone("M-2", NEWER)]);
    await succeeds(run(...apply));
  });
}, 60_000);

test("test 18: migration backlog rollback refuses before the first removal", async () => {
  await backlogProject(async (root, run, _digest, apply, rollback) => {
    await planning(root, [linked()]);
    await succeeds(run(...apply));
    const done = JSON.parse(await text(root, "planning.json"));
    await planning(root, [{ ...done.milestones[0], ...NEWER }]);
    await refused(root, run, rollback, "planning.json has schemaVersion 2");
    await planning(root, done.milestones, [], NEWER);
    await refused(root, run, rollback, "planning.json has schemaVersion 2");
    // An applied receipt answers as before, newer entry or not.
    await planning(root, [{ ...done.milestones[0], ...NEWER }]);
    const before = await files(root);
    await succeeds(run(...apply));
    expect(await files(root)).toEqual(before);
    await planning(root, done.milestones);
    await succeeds(run(...rollback));
    await planning(root, done.milestones, [], NEWER);
    await succeeds(run(...rollback));
  });
}, 60_000);

test("rollback leaves a task that a newer version edited, as any edited task", async () => {
  await backlogProject(async (root, run, _digest, apply, rollback) => {
    await succeeds(run(...apply));
    const [name = ""] = await readdir(at(root, "tasks"));
    const stored = JSON.parse(await text(root, `tasks/${name}`));
    await put(root, `tasks/${name}`, { ...stored, ...NEWER });
    const before = await text(root, `tasks/${name}`);
    await succeeds(run(...rollback));
    expect(await text(root, `tasks/${name}`)).toBe(before);
  });
}, 60_000);

test("test 19: migrate and its dry run refuse a newer record before anything moves", async () => {
  const migrate = ["migrate", "--json"];
  const dry = ["migrate", "--dry-run", "--json"];
  for (const [path, value] of [
    ["tasks/T-2.json", task("T-2", NEWER)],
    ["completed/T-2.json", task("T-2", NEWER)],
    ["archive/tasks/T-2.json", task("T-2", NEWER)],
    ["drafts/D-1.json", draft("D-1", NEWER)],
    ["archive/drafts/D-1.json", draft("D-1", NEWER)],
    ["questions/Q-1.json", question("Q-1", NEWER)],
    ["planning.json", { ...NEWER, milestones: [], decisions: [] }],
    [
      "planning.json",
      { milestones: [], decisions: [decision("DEC-1", NEWER)] },
    ],
  ] as const)
    await withProject(async (root, run) => {
      const target = join(root, ".quest", path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, JSON.stringify(value));
      for (const argv of [migrate, dry])
        await refused(root, run, argv, `.quest/${path} has schemaVersion 2`);
    }, ".quest");

  await withProject(async (root, run) => {
    // Known marks and a broken file move as before.
    await writeFile(
      join(root, ".quest", "tasks", "T-1.json"),
      JSON.stringify(
        task("T-1", { $schema: "../../.quest/schemas/task.json" }),
      ),
    );
    await writeFile(join(root, ".quest", "tasks", "T-2.json"), "{broken");
    for (const argv of [
      ["add", "-A"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
    ])
      Bun.spawnSync(["git", "-C", root, ...argv]);
    await succeeds(run(...dry));
    await succeeds(run(...migrate));
    expect(JSON.parse(await text(root, "tasks/T-1.json")).$schema).toBe(
      "../schemas/task.json",
    );
    // An already migrated project answers as before.
    await put(root, "tasks/T-3.json", task("T-3", NEWER));
    const again = await succeeds(run(...migrate));
    expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
  }, ".quest");
}, 120_000);

test("init --reconfigure refuses a newer workspace.toml, which blocks nothing else", async () => {
  await withProject(async (root, run) => {
    const file = join(root, ".opum", "tasks", "workspace.toml");
    for (const value of ["2", '"1"', "0"]) {
      await writeFile(file, `schemaVersion = ${value}\n`);
      await refused(
        root,
        run,
        ["init", "--reconfigure", "--name", "x", "--json"],
        `.opum/tasks/workspace.toml has ${value === '"1"' ? "a schemaVersion value" : `schemaVersion ${value}`}`,
      );
    }
    await writeFile(file, "schemaVersion = 2\n");
    await succeeds(run("task", "create", "New", ...OPERATOR, "--json"));
    const report = await succeeds(run("doctor", "--json"));
    expect(JSON.parse(report.stdout).data).toMatchObject({
      healthy: false,
    });
    expect(
      JSON.parse(report.stdout).data.issues.filter(
        (issue: { code: string }) => issue.code === "workspace_newer",
      ),
    ).toEqual([
      {
        code: "workspace_newer",
        file: ".opum/tasks/workspace.toml",
        field: "schemaVersion",
        value: null,
        hint: HINT,
      },
    ]);
    await writeFile(file, "schemaVersion = 1\n");
    await succeeds(run("init", "--reconfigure", "--name", "x", "--json"));
  });
}, 60_000);

test("doctor lists each newer record once, cleaned, and stays at exit 0", async () => {
  await withStore(async (store, run) => {
    await put(store, "tasks/T-1.json", task("T-1"));
    const healthy = await succeeds(run("doctor"));
    expect(JSON.parse(healthy.stdout).data).toMatchObject({
      healthy: true,
      issues: [],
    });
    await put(
      store,
      "completed/T-2.json",
      task("T-2", {
        status: "Done",
        schemaVersion: 2,
        $schema: "https://user:secret@host.example/x",
      }),
    );
    await put(store, "drafts/D-1.json", draft("D-1", NEWER));
    await put(store, "questions/Q-1.json", question("Q-1", NEWER));
    await planning(
      store,
      [milestone("M-1", NEWER)],
      [decision("DEC-1", NEWER)],
      NEWER,
    );
    const report = await succeeds(run("doctor"));
    expect(report.stdout).not.toContain("secret");
    const { healthy: ok, issues } = JSON.parse(report.stdout).data;
    expect(ok).toBe(false);
    expect(
      issues.map((issue: { code: string; file: string; id: string | null }) => [
        issue.code,
        issue.file,
        issue.id,
      ]),
    ).toEqual(
      [
        ["completed/T-2.json", "T-2"],
        ["drafts/D-1.json", "D-1"],
        ["questions/Q-1.json", "Q-1"],
        ["planning.json", null],
        ["planning.json", "M-1"],
        ["planning.json", "DEC-1"],
      ].map(([file, id]) => ["record_newer", `.opum/tasks/${file}`, id]),
    );
  });
});

test("test 20: a journal that touches or holds a newer record is refused and kept", async () => {
  const journal = "tasks/.lifecycle.journal.json";
  for (const [stored, held] of [
    [NEWER, {}],
    [{}, NEWER],
  ] as const)
    await withStore(async (store, run) => {
      await put(store, "tasks/T-1.json", task("T-1", stored));
      await put(store, "tasks/T-2.json", task("T-2", { status: "Done" }));
      await put(store, "drafts/D-1.json", draft("D-1"));
      // No `base`, so a replay would overwrite T-1.
      await put(store, journal, {
        expectedRevision: "r",
        operationId: "op",
        ownedPaths: [],
        taskChanges: [
          {
            task: task("T-1", { ...held, title: "journal" }),
            location: "tasks",
          },
        ],
        draftChanges: [],
      });
      const named = "schemaVersion" in stored ? "tasks/T-1.json" : journal;
      for (const argv of [
        ["task", "edit", "T-2", "--summary", "s"],
        ["task", "create", "New"],
        ["draft", "create", "New"],
        ["draft", "promote", "D-1"],
        ["task", "complete", "T-2"],
      ])
        await refused(store, run, [...argv, ...OPERATOR], named);
      const before = await files(store);
      await expect(
        new LocalTaskRepository(at(store, "tasks")).probeWriteLock(),
      ).rejects.toBeInstanceOf(RecordNewerError);
      expect(await files(store)).toEqual(before);
    });
});

const BOM = "\uFEFF";

async function putMarked(root: string, path: string, value: unknown) {
  await put(root, path, value);
  await writeFile(at(root, path), `${BOM}${JSON.stringify(value)}\n`);
}

test("a byte-order mark does not hide a newer record; a known one works as before", async () => {
  await withStore(async (store, run) => {
    await putMarked(store, "questions/Q-1.json", question("Q-1", NEWER));
    for (const argv of [
      ["question", "answer", "Q-1", "--choice", "a"],
      ["question", "withdraw", "Q-1", "--reason", "r"],
    ])
      await refused(store, run, [...argv, ...OPERATOR], "questions/Q-1.json");
    const report = await succeeds(run("doctor"));
    expect(
      JSON.parse(report.stdout)
        .data.issues.filter(
          (issue: { code: string }) => issue.code === "record_newer",
        )
        .map((issue: { file: string }) => issue.file),
    ).toEqual([".opum/tasks/questions/Q-1.json"]);
  });
  await withStore(async (store, run) => {
    for (const [id, argv] of [
      ["Q-1", ["answer", "Q-1", "--choice", "a"]],
      ["Q-2", ["withdraw", "Q-2", "--reason", "r"]],
    ] as const) {
      await putMarked(store, `questions/${id}.json`, question(id));
      await succeeds(run("question", ...argv, ...OPERATOR));
    }
  });
  for (const [path, value] of [
    ["questions/Q-1.json", question("Q-1", NEWER)],
    ["planning.json", { ...NEWER, milestones: [], decisions: [] }],
  ] as const)
    await withProject(async (root, run) => {
      const target = join(root, ".quest", path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, `${BOM}${JSON.stringify(value)}`);
      await refused(
        root,
        run,
        ["migrate", "--json"],
        `.quest/${path} has schemaVersion 2`,
      );
    }, ".quest");
  await withProject(async (root, run) => {
    const file = join(root, ".opum", "tasks", "workspace.toml");
    await writeFile(file, `${BOM}schemaVersion = 2\n`);
    await refused(
      root,
      run,
      ["init", "--reconfigure", "--name", "x", "--json"],
      "workspace.toml has schemaVersion 2",
    );
  });
}, 60_000);

test("a mark that appears midway through apply or rollback is not reported as nothing written", async () => {
  await withStore(async (store, run) => {
    const source = join(store, "source");
    await mkdir(join(source, "backlog", "tasks"), { recursive: true });
    await writeFile(
      join(source, "backlog", "tasks", "task-1.md"),
      "---\nid: TASK-1\ntitle: imported\nstatus: To Do\nmilestone: Import me\n---\n\nText.\n",
    );
    const preview = await succeeds(
      run("migration", "backlog", "preview", "--source", source),
    );
    const digest = JSON.parse(preview.stdout).data.digest as string;
    const apply = [
      ...["migration", "backlog", "apply", "--source", source],
      ...["--digest", digest, ...OPERATOR],
    ];
    const rollback = [
      ...["migration", "backlog", "rollback", "--digest", digest],
      ...OPERATOR,
    ];
    const real = LocalPlanningRepository.prototype.newerMarks;
    /** Runs `argv` with planning.json turning newer after its early check. */
    const late = async (argv: string[]) => {
      let armed = true;
      const spy = spyOn(
        LocalPlanningRepository.prototype,
        "newerMarks",
      ).mockImplementation(async function (
        this: LocalPlanningRepository,
        next,
        fileToo,
      ) {
        const found = await real.call(this, next, fileToo);
        if (armed) {
          armed = false;
          const stored = JSON.parse(await text(store, "planning.json"));
          await put(store, "planning.json", { ...stored, ...NEWER });
        }
        return found;
      });
      try {
        const result = await run(...argv);
        expect(result.exitCode).toBe(6);
        return JSON.parse(result.stderr).message as string;
      } finally {
        spy.mockRestore();
      }
    };
    const refusal = `.opum/tasks/planning.json has schemaVersion 2, which Opum Tasks ${QUEST_VERSION} does not know.`;

    await planning(store, [linked()]);
    expect(await late(apply)).toBe(
      `${refusal} No task or milestone was changed, only the migration receipt records the attempt, and running the same apply again finishes it.`,
    );
    await planning(store, [linked()]);
    await succeeds(run(...apply));
    const [name = ""] = await readdir(at(store, "tasks"));
    const id = name.replace(/\.json$/u, "");
    expect(await late(rollback)).toBe(
      `${refusal} The rollback stopped partway: it removed ${id}, their milestone links are still there, and running the same rollback again finishes it.`,
    );
    // With the mark gone, the same command does finish it.
    const stored = JSON.parse(await text(store, "planning.json"));
    delete stored.schemaVersion;
    await put(store, "planning.json", stored);
    await succeeds(run(...rollback));
    expect(await text(store, "planning.json")).not.toContain(id);
  });
}, 60_000);

test("apply refuses a newer task that a stopped run's journal still holds", async () => {
  await backlogProject(async (root, run, _digest, apply) => {
    const journal = "tasks/.lifecycle.journal.json";
    await put(root, journal, {
      expectedRevision: "r",
      operationId: "op",
      ownedPaths: [],
      taskChanges: [{ task: task("T-7", NEWER), location: "tasks" }],
      draftChanges: [],
    });
    await refused(root, run, apply, `${journal} has schemaVersion 2`);
  });
}, 60_000);

test("a $schema that could carry a login is not shown", async () => {
  await withStore(async (store, run) => {
    for (const value of [
      "https%3A%2F%2Fuser%3Amade-up-token-740-not-a-real-key%40host",
      "https://user:made-up-token-740-not-a-real-key@host/x",
      "made-up-token-740-not-a-real-key%E0%A4%A",
      { at: "user%40made-up-token-740-not-a-real-key" },
    ]) {
      await put(store, "tasks/T-1.json", task("T-1", { $schema: value }));
      const result = await run(
        ...["task", "edit", "T-1", "--summary", "s", ...OPERATOR],
      );
      expectNewer(result, ".opum/tasks/tasks/T-1.json has a $schema value");
      expect(result.stderr).not.toContain("made-up-token");
      const report = await succeeds(run("doctor"));
      expect(report.stdout).not.toContain("made-up-token");
    }
  });
});

test("a journal that holds null, a number or a list is an invalid journal", async () => {
  for (const held of [null, 5, [], { taskChanges: {}, draftChanges: 5 }])
    await withStore(async (store, run) => {
      await put(store, "tasks/T-1.json", task("T-1"));
      await put(store, "tasks/.lifecycle.journal.json", held);
      const before = await files(store);
      const result = await run(
        ...["task", "edit", "T-1", "--summary", "s", ...OPERATOR],
      );
      expect(await files(store)).toEqual(before);
      expect(result.exitCode).not.toBe(0);
      expect(JSON.parse(result.stderr).message).toBe(
        "invalid_lifecycle_journal: .opum/tasks/tasks/.lifecycle.journal.json isn't a journal this version can finish. Nothing was written.",
      );
      await expect(
        new LocalTaskRepository(at(store, "tasks")).newerRecords([]),
      ).rejects.toThrow("invalid_lifecycle_journal");
    });
});

test("a newer task in a file of another name is refused, and no second file is written", async () => {
  await withStore(async (store, run) => {
    await put(store, "tasks/x.json", task("T-1", { ...NEWER, status: "Done" }));
    for (const argv of [
      ["task", "edit", "T-1", "--summary", "s"],
      ["task", "complete", "T-1"],
    ])
      await refused(store, run, [...argv, ...OPERATOR], "tasks/x.json");
  });
});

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

import { z } from "zod";

import { commandManifest } from "../src/application/command-contract.ts";
import { planningEntries } from "../src/application/record-report.ts";
import { LocalTaskRepository } from "../src/application/tasks/local-task-repository.ts";
import { TaskService } from "../src/application/tasks/tasks.ts";
import { runQuest } from "../src/cli/main.ts";
import { QuestTrackerClient } from "../src/contract/tracker/index.ts";
import { LEGACY_ALIAS_MARKER } from "../src/domain/command-name.ts";
import { readStoredRecord } from "../src/domain/record-problems.ts";
import type { RecordProblem } from "../src/domain/records.ts";
import type { TaskState } from "../src/domain/tasks/tasks.ts";

/** OTSK-742: one broken record does not hide the healthy ones. */

const OPERATOR = ["--actor", "operator-1", "--actor-kind", "human"] as const;
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const ADDRESS = "https://alice:wonderland@example.com/private";
const TOKEN = "made-up-token-993-not-a-real-key";
const MARKER = `${ADDRESS} ${TOKEN}`;

type Mark = Readonly<Record<string, unknown>>;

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

test("edit-batch never says nothing was written after it wrote", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk742-batch-"));
  try {
    await put(root, "tasks/T-1.json", task("T-1"));
    await put(root, "tasks/T-2.json", task("T-2"));
    const repository = new LocalTaskRepository(at(root, "tasks"));
    const read = repository.readAll.bind(repository);
    // T-2 breaks once the run has written T-1.
    spyOn(repository, "readAll").mockImplementation(async () => {
      if ((await text(root, "tasks/T-1.json")).includes("batch"))
        await put(root, "tasks/T-2.json", "{broken");
      return read();
    });
    const service = new TaskService(
      repository,
      undefined,
      undefined,
      undefined,
      repository,
    );
    await expect(
      service.editBatch([
        { reference: "T-1", patch: { addLabels: ["batch"] } },
      ]),
    ).rejects.toMatchObject({ done: "The task files were written" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a planning file in an unknown place counts for both lists", () => {
  const problem = (file: string) => ({
    file,
    id: null,
    field: null,
    value: null,
    problem: "is not JSON",
  });
  for (const list of ["milestones", "decisions"] as const) {
    const reads = planningEntries(list);
    expect(reads(problem(".opum/tasks/x/.quest/planning.json"))).toBe(true);
    expect(reads(problem(".opum/tasks/planning.json"))).toBe(true);
    expect(reads(problem(".opum/tasks/tasks/T-1.json"))).toBe(false);
  }
});

test("a later fault without a field is not called null", () => {
  const schema = z.strictObject({ a: z.string() });
  const broken: RecordProblem[] = [];
  readStoredRecord(
    { raw: { a: 1, b: 2 } },
    "tasks/T-1.json",
    "T-1",
    { schema, check: (raw) => schema.parse(raw) },
    broken,
  );
  expect(broken[0]?.problem).toBe("expected text; is not valid");
});

test("plain output that starts like an envelope is not read as JSON", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk742-plain-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = root;
  try {
    const title = '{"schemaVersion"';
    await put(root, "tasks/T-1.json", task("T-1", { title }));
    await put(root, "tasks/T-2.json", "{broken");
    const listed = await runQuest(
      ["task", "list", "--fields", "title", "--plain"],
      false,
    );
    expect(listed.exitCode).toBe(6);
    expect(listed.stdout).toStartWith(title);
    expect(listed.stdout).toContain("Incomplete: 1 record can't be read.");
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(root, { recursive: true, force: true });
  }
});

/** A string is written as the file's text, anything else as JSON. */
async function put(root: string, path: string, value: unknown): Promise<void> {
  const target = at(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(
    target,
    typeof value === "string" ? value : `${JSON.stringify(value)}\n`,
  );
}

const planning = (
  root: string,
  milestones: readonly unknown[],
  decisions: readonly unknown[] = [],
) => put(root, "planning.json", { milestones, decisions });

const text = (root: string, path: string) => readFile(at(root, path), "utf8");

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
type Run = (...argv: string[]) => Promise<Result>;

async function withStore(body: (store: string, run: Run) => Promise<void>) {
  const store = await mkdtemp(join(tmpdir(), "otsk742-"));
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
  body: (
    root: string,
    run: (...argv: string[]) => Result,
    git: (...argv: string[]) => void,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "otsk742-project-"));
  try {
    const git = (...argv: string[]) => {
      const done = Bun.spawnSync([
        ...["git", "-C", root],
        ...["-c", "user.email=t@t", "-c", "user.name=t"],
        ...argv,
      ]);
      expect(done.exitCode).toBe(0);
    };
    git("init", "-q");
    await mkdir(join(root, ".opum", "tasks", "tasks"), { recursive: true });
    await writeFile(
      join(root, ".opum", "tasks", "workspace.toml"),
      "schemaVersion = 1\n",
    );
    const env = { ...process.env };
    delete env.OPUM_TASKS_TASK_STORE;
    await body(
      root,
      (...argv) => {
        const result = Bun.spawnSync([process.execPath, MAIN, ...argv], {
          cwd: root,
          env,
        });
        return {
          exitCode: result.exitCode,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
        };
      },
      git,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const envelope = (result: Result) => JSON.parse(result.stdout);
type Entry = {
  file: string;
  field: string | null;
  value: unknown;
  problem: string;
};
const named = (entries: readonly Entry[]) =>
  entries.map((entry) => [
    entry.file.replace(".opum/tasks/", ""),
    entry.field,
    entry.value,
  ]);

/** One broken record of every kind, one newer and malformed, and healthy ones
 * that lean on them. */
async function brokenStore(store: string): Promise<void> {
  await put(store, "tasks/T-1.json", task("T-1", { dependencies: ["T-5"] }));
  await put(store, "tasks/T-2.json", task("T-2", { parentId: "T-6" }));
  await put(
    store,
    "tasks/T-3.json",
    task("T-3", {
      blockers: [
        {
          kind: "opened",
          blockId: "Q-2",
          actorId: "a",
          at: "2026-01-01",
          reason: "r",
        },
      ],
    }),
  );
  await put(store, "tasks/T-4.json", task("T-4"));
  await put(store, "tasks/T-5.json", "{broken");
  await put(store, "tasks/T-6.json", task("T-6", { title: 1 }));
  await put(store, "tasks/T-7.json", task("T-7", { labels: undefined }));
  await put(
    store,
    "tasks/T-8.json",
    task("T-8", { schemaVersion: 2, title: 1 }),
  );
  await put(store, "drafts/D-1.json", draft("D-1"));
  await put(store, "drafts/D-2.json", draft("D-2", { title: 1 }));
  await put(store, "questions/Q-1.json", question("Q-1"));
  await put(store, "questions/Q-2.json", question("Q-2", { status: 1 }));
  await planning(
    store,
    [milestone("M-1"), milestone("M-2", { title: 1 })],
    [decision("DEC-1"), decision("DEC-2", { outcome: 1 })],
  );
}

const TASKS = [
  ["tasks/T-5.json", null, null],
  ["tasks/T-6.json", "title", null],
  ["tasks/T-7.json", "labels", null],
];

test("test 23: every read command answers with the healthy records and names the broken ones", async () => {
  await withStore(async (store, run) => {
    await brokenStore(store);
    const listed = async (
      argv: readonly string[],
      healthy: readonly string[],
      broken: unknown[][],
    ) => {
      const result = await run(...argv);
      const command = argv.join(" ");
      expect({ command, exit: result.exitCode }).toEqual({ command, exit: 6 });
      if (!result.stdout) throw new Error(`${command}: ${result.stderr}`);
      const found = envelope(result);
      for (const word of healthy) expect(result.stdout).toContain(word);
      expect(found.recordProblems.incomplete).toBe(true);
      expect(named(found.recordProblems.unreadable)).toEqual(broken);
      expect(Object.keys(found).slice(-2)).toEqual([
        "recordProblems",
        "principal",
      ]);
      expect(Object.keys(JSON.parse(result.stderr))).toContain("error_type");
      return found;
    };
    const newer = [["tasks/T-8.json", "schemaVersion", null]];
    const all = await listed(["task", "list"], ["Task T-1", "Task T-4"], TASKS);
    expect(named(all.recordProblems.newer)).toEqual(newer);
    await listed(["task", "list", "--include-archived"], ["Task T-4"], TASKS);
    const ready = await listed(
      ["task", "list", "--ready"],
      ["Task T-2", "Task T-4"],
      [...TASKS, ["questions/Q-2.json", "status", null]],
    );
    expect(ready.data.map((entry: { id: string }) => entry.id)).toEqual([
      "T-2",
      "T-4",
    ]);
    await listed(["search", "Task"], ["Task T-4"], TASKS);
    await listed(
      ["search", "Milestone", "--all"],
      ["M-1"],
      [
        ...TASKS,
        ["planning.json", "title", null],
        ["planning.json", "outcome", null],
      ],
    );
    const counts = await listed(
      ["overview"],
      ["project.overview"],
      [
        ...TASKS,
        ["planning.json", "title", null],
        ["planning.json", "outcome", null],
      ],
    );
    expect(counts.data.tasks.total).toBe(4);
    // The board reads `planning.json`, its broken decision included.
    await listed(
      ["board"],
      ["T-4"],
      [
        ...TASKS,
        ["planning.json", "title", null],
        ["planning.json", "outcome", null],
      ],
    );
    await listed(
      ["draft", "list"],
      ["Draft D-1"],
      [["drafts/D-2.json", "title", null]],
    );
    await listed(
      ["question", "list"],
      ["Question Q-1"],
      [["questions/Q-2.json", "status", null]],
    );
    await listed(
      ["milestone", "list"],
      ["Milestone M-1"],
      [["planning.json", "title", null]],
    );
    await listed(
      ["decision", "list"],
      ["Decision DEC-1"],
      [["planning.json", "outcome", null]],
    );

    const out = join(store, "board.md");
    const exported = await run("board", "export", out);
    expect(exported.exitCode).toBe(6);
    const board = await readFile(out, "utf8");
    expect(board).toStartWith("> Incomplete: ");
    expect(board).toContain("tasks/T-5.json");
    expect(board).toContain("Task T-4");

    for (const argv of [
      ["task", "view", "T-4"],
      ["draft", "view", "D-1"],
      ["question", "view", "Q-1"],
      ["milestone", "view", "M-1"],
      ["decision", "view", "DEC-1"],
    ]) {
      const result = await run(...argv);
      const command = argv.join(" ");
      expect({ command, exit: result.exitCode }).toEqual({ command, exit: 0 });
      expect(envelope(result).recordProblems.incomplete).toBe(false);
      expect(result.stderr).toStartWith("Warning: ");
      expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
    }
    for (const [argv, file] of [
      [["task", "view", "T-5"], "tasks/T-5.json"],
      [["draft", "view", "D-2"], "drafts/D-2.json"],
      [["question", "view", "Q-2"], "questions/Q-2.json"],
      [["milestone", "view", "M-2"], "planning.json"],
      [["decision", "view", "DEC-2"], "planning.json"],
    ] as const) {
      const result = await run(...argv);
      expect({ file, exit: result.exitCode }).toEqual({ file, exit: 6 });
      const error = JSON.parse(result.stderr);
      expect(error.message).toContain(file);
      expect(error.input.reason).toBe("record_unreadable");
    }
    const missing = await run("task", "view", "T-99");
    expect(missing.exitCode).toBe(3);
    expect(JSON.parse(missing.stderr).hint).toContain("tasks/T-5.json");

    const report = await run("doctor");
    expect(report.exitCode).toBe(0);
    const doctor = envelope(report).data;
    expect(doctor.healthy).toBe(false);
    const unreadable = doctor.issues.filter(
      (issue: { code: string }) => issue.code === "record_unreadable",
    );
    expect(named(unreadable)).toEqual([
      ...TASKS,
      ["drafts/D-2.json", "title", null],
      ["questions/Q-2.json", "status", null],
      ["planning.json", "title", null],
      ["planning.json", "outcome", null],
    ]);
    expect(
      doctor.issues.filter((issue: { code: string }) =>
        issue.code.startsWith("record_newer"),
      ),
    ).toHaveLength(1);
  });
}, 60_000);

test("test 23: a broken file under a healthy record's name is refused, and doctor invents no missing task", async () => {
  await withStore(async (store, run) => {
    await put(store, "completed/T-7.json", task("T-7", { status: "Done" }));
    await put(store, "tasks/T-7.json", "{broken");
    const result = await run("task", "list");
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("duplicate");
  });
  await withStore(async (store, run) => {
    await put(
      store,
      "completed/T-2.json",
      task("T-2", {
        status: "Closed",
        resolution: { outcome: "duplicate", survivorTaskId: "T-1" },
      }),
    );
    await put(store, "tasks/T-1.json", "{broken");
    await planning(store, [milestone("M-1", { taskIds: ["T-1"] })]);
    const report = await run("doctor");
    expect(report.exitCode).toBe(0);
    const codes = envelope(report).data.issues.map(
      (issue: { code: string }) => issue.code,
    );
    expect(codes).toContain("record_unreadable");
    expect(codes).not.toContain("milestone_task_not_found");
    expect(codes).not.toContain("task_resolution_survivor_not_found");
  });
});

/** Every place in a record, with the way to put something else there. */
function places(value: unknown, path: (string | number)[] = []) {
  const found: (string | number)[][] = [];
  if (value !== null && typeof value === "object")
    for (const [key, child] of Object.entries(value)) {
      const here = [...path, Array.isArray(value) ? Number(key) : key];
      found.push(here, ...places(child, here));
    }
  return found;
}

function replaced(
  value: unknown,
  path: readonly (string | number)[],
  next: unknown,
): unknown {
  const copy = structuredClone(value) as Record<string | number, unknown>;
  let holder = copy;
  for (const key of path.slice(0, -1))
    holder = holder[key] as Record<string | number, unknown>;
  holder[path.at(-1) as string] = next;
  return copy;
}

const WRONG: readonly unknown[] = [
  MARKER,
  { [MARKER]: MARKER },
  [MARKER, MARKER],
];

const RICH_TASK = task("T-9", {
  schemaVersion: 1,
  summary: "s",
  priority: "high",
  type: "feature",
  ordinal: 1,
  acceptanceCriteria: [{ index: 0, text: "t", checked: false }],
  definitionOfDone: [{ index: 0, text: "t", checked: false }],
  plan: ["p"],
  implementationNotes: ["n"],
  comments: [{ id: "c1", authorId: "a", body: "b", createdAt: "2026-01-01" }],
  labels: ["l"],
  documentation: ["d"],
  parentId: "T-1",
  dependencies: ["T-1"],
  assignees: ["a"],
  references: ["r"],
  modifiedFiles: ["f"],
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  milestoneId: "M-1",
  blockers: [
    { kind: "opened", blockId: "Q-1", actorId: "a", at: "2026-01-01" },
  ],
  claim: { holderId: "h", leaseGeneration: "1", expiresAt: "2026-01-01" },
  source: { system: "s", reference: "r", importedAt: "2026-01-01" },
});

test("test 23: no content of a broken record reaches any output", async () => {
  const kinds: readonly {
    readonly record: unknown;
    readonly write: (store: string, value: unknown) => Promise<void>;
    readonly commands: readonly (readonly string[])[];
  }[] = [
    {
      record: RICH_TASK,
      write: (store, value) => put(store, "tasks/T-9.json", value),
      commands: [
        ["task", "list"],
        ["task", "view", "T-9"],
        ["task", "view", "T-1"],
        ["doctor"],
      ],
    },
    {
      record: draft("D-9", {
        description: "d",
        labels: ["l"],
        documentation: ["d"],
        createdAt: "2026-01-01",
        source: { system: "s", reference: "r", importedAt: "2026-01-01" },
      }),
      write: (store, value) => put(store, "drafts/D-9.json", value),
      commands: [["draft", "list"], ["draft", "view", "D-9"], ["doctor"]],
    },
    {
      record: question("Q-9", {
        context: "c",
        status: "answered",
        answer: {
          choice: "a",
          answeredAt: "2026-01-01T00:00:00.000Z",
          actor: "operator-1",
        },
        createdAt: "2026-01-01",
      }),
      write: (store, value) => put(store, "questions/Q-9.json", value),
      commands: [["question", "list"], ["question", "view", "Q-9"], ["doctor"]],
    },
    {
      record: milestone("M-9", {
        description: "d",
        taskIds: ["T-1"],
        archived: false,
      }),
      write: (store, value) => planning(store, [value]),
      commands: [
        ["milestone", "list"],
        ["milestone", "view", "M-9"],
        ["doctor"],
      ],
    },
    {
      record: decision("DEC-9", {
        context: "c",
        source: "s",
        decidedBy: "operator",
        scope: "cross-repo",
        adrs: ["a"],
        supersedes: ["DEC-1"],
      }),
      write: (store, value) => planning(store, [], [value]),
      commands: [
        ["decision", "list"],
        ["decision", "view", "DEC-9"],
        ["doctor"],
      ],
    },
  ];
  let broken = 0;
  for (const kind of kinds)
    await withStore(async (store) => {
      await put(store, "tasks/T-1.json", task("T-1"));
      const contents: unknown[] = [
        `{"title": "${MARKER}`,
        `{"title": ${MARKER}}`,
        MARKER,
        MARKER.split(" "),
      ];
      for (const path of places(kind.record))
        for (const wrong of WRONG)
          contents.push(replaced(kind.record, path, wrong));
      // The record each wrong value is put into reads as it stands.
      await kind.write(store, kind.record);
      expect(
        (await runQuest(["doctor", "--json"], false)).stdout,
      ).not.toContain("record_unreadable");
      for (const content of contents) {
        await kind.write(store, content);
        for (const plain of [false, true])
          for (const argv of kind.commands) {
            const result = await runQuest(
              plain ? [...argv] : [...argv, "--json"],
              false,
            );
            const out = `${result.stdout}${result.stderr}`;
            // A record that still reads is shown as ever; a broken one is not.
            if (
              result.exitCode === 0 &&
              !/recordProblems|can't be read/u.test(out)
            )
              continue;
            broken += 1;
            // A newer record that still reads is shown as ever, under `data`;
            // what is said about it is not.
            const readable =
              result.exitCode === 0 && !out.includes("can't be read");
            const said = readable
              ? `${result.stderr}${plain ? "" : JSON.stringify(JSON.parse(result.stdout).recordProblems)}`
              : out;
            const about = argv[1] === "view" && argv[2] === "T-1";
            expect({
              argv,
              content,
              about,
              shown: said.includes("wonderland") || said.includes(TOKEN),
            }).toMatchObject({ shown: false });
          }
      }
    });
  expect(broken).toBeGreaterThan(400);

  // A newer record's id is content too, unless it has the form of an id.
  for (const id of [TOKEN, { at: TOKEN }, 993993]) {
    const record = { id, schemaVersion: 2 };
    const unshown = (result: Result, records: number) => {
      expect({ id, exit: result.exitCode }).toEqual({ id, exit: 6 });
      expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN);
      expect(
        JSON.parse(result.stderr).input.records.map(
          (entry: { id: unknown }) => entry.id,
        ),
      ).toEqual(Array(records).fill(null));
    };
    await withProject(async (root, run) => {
      await mkdir(join(root, ".quest"));
      await writeFile(
        join(root, ".quest", "planning.json"),
        JSON.stringify({ milestones: [record, record], decisions: [] }),
      );
      await rm(join(root, ".opum"), { recursive: true });
      for (const argv of [["migrate"], ["migrate", "--dry-run"]]) {
        const result = run(...argv, "--json");
        unshown(result, 2);
        // Two entries without an id are told apart by their place.
        expect(result.stderr).toContain("planning.json: milestones[0] has ");
        expect(result.stderr).toContain("planning.json: milestones[1] has ");
      }
    });
    await withStore(async (store, run) => {
      await put(store, "tasks/.lifecycle.journal.json", {
        taskChanges: [{ task: record }],
      });
      unshown(await run("task", "create", "New", ...OPERATOR), 1);
    });
  }
}, 240_000);

test("an entry that is not an object is a problem of its place, not of the file", async () => {
  await withStore(async (store, run) => {
    await planning(store, [5]);
    const viewed = await run("milestone", "view", "M-9");
    expect(viewed.exitCode).toBe(3);
    expect(viewed.stderr).toContain("planning.json");
  });
});

test("two newer entries without an id are each named by their place", async () => {
  await withStore(async (store, run) => {
    const newer = { title: 1, schemaVersion: 2 };
    await planning(store, [], [newer, newer]);
    const listed = await run("decision", "list");
    expect(listed.stderr).toContain("decisions[0] has schemaVersion 2");
    expect(listed.stderr).toContain("decisions[1] has schemaVersion 2");
    const issues = envelope(await run("doctor")).data.issues.filter(
      (issue: { code: string }) => issue.code === "record_newer",
    );
    expect(issues.map((issue: { problem: string }) => issue.problem)).toEqual([
      "decisions[0]: newer_version",
      "decisions[1]: newer_version",
    ]);
  });
});

test("a file broken while apply or rollback runs leaves a true account", async () => {
  await withStore(async (store, run) => {
    const source = join(store, "source");
    await mkdir(join(source, "backlog", "tasks"), { recursive: true });
    await writeFile(
      join(source, "backlog", "tasks", "task-1.md"),
      "---\nid: TASK-1\ntitle: imported\nstatus: To Do\n---\n\nText.\n",
    );
    const preview = await run(
      ...["migration", "backlog", "preview", "--source", source],
    );
    const digest = envelope(preview).data.digest as string;
    const apply = [
      ...["migration", "backlog", "apply", "--source", source],
      ...["--digest", digest, ...OPERATOR],
    ];
    const rollback = [
      ...["migration", "backlog", "rollback", "--digest", digest],
      ...OPERATOR,
    ];
    /** Runs `argv` with a task file breaking just before `method` runs. */
    const breaking = async (method: string, argv: string[]) => {
      const prototype = LocalTaskRepository.prototype as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;
      const real = prototype[method] as (typeof prototype)[string];
      const spy = spyOn(prototype, method).mockImplementation(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        await put(store, "tasks/T-50.json", "{broken");
        return real.apply(this, args);
      });
      try {
        const result = await run(...argv);
        expect(result.exitCode).toBe(6);
        return JSON.parse(result.stderr).message as string;
      } finally {
        spy.mockRestore();
        await rm(at(store, "tasks/T-50.json"), { force: true });
      }
    };
    expect(await breaking("applyTransaction", apply)).toEndWith(
      "only the migration receipt records the attempt, and running the same apply again finishes it.",
    );
    expect(await readdir(at(store, "tasks"))).not.toContain("T-1.json");
    expect((await run(...apply)).exitCode).toBe(0);
    const [name = ""] = (await readdir(at(store, "tasks"))).filter((entry) =>
      entry.endsWith(".json"),
    );
    // The file breaks after the removal, before the read that follows it.
    expect(await breaking("readAfterWrite", rollback)).toEndWith(
      `The rollback stopped partway: it removed ${name.replace(/\.json$/u, "")}, their milestone links are still there, and running the same rollback again finishes it.`,
    );
    expect(await readdir(at(store, "tasks"))).not.toContain(name);
    expect((await run(...rollback)).exitCode).toBe(0);
  });
}, 60_000);

test("test 27: a broken record at a ref is named, and the rest is read", async () => {
  await withProject(async (root, run, git) => {
    await put(root, "tasks/T-1.json", task("T-1"));
    await put(root, "tasks/T-2.json", "{broken");
    git("add", "-A");
    git("commit", "-qm", "one");
    // The working tree is healthy again: what is read is the ref.
    await put(root, "tasks/T-2.json", task("T-2"));

    const healthy = run("task", "view", "T-1", "--ref", "HEAD", "--json");
    expect(healthy.exitCode).toBe(0);
    expect(named(envelope(healthy).recordProblems.unreadable)).toEqual([
      ["tasks/T-2.json", null, null],
    ]);
    const broken = run("task", "view", "T-2", "--ref", "HEAD", "--json");
    expect(broken.exitCode).toBe(6);
    expect(broken.stderr).toContain("tasks/T-2.json");
    const across = run(
      ...["task", "list", "--across-refs", "--ref", "HEAD", "--json"],
    );
    expect(across.exitCode).toBe(6);
    expect(across.stderr).toContain("tasks/T-2.json");
  });
}, 60_000);

test("test 28: a tracker client gets an error for the list, never a short list", async () => {
  await withStore(async (store) => {
    await put(store, "tasks/T-1.json", task("T-1"));
    await put(store, "tasks/T-2.json", "{broken");
    const client = new QuestTrackerClient({
      run: async (argv) => {
        const result = await runQuest([...argv], false);
        return { ...result, timedOut: false };
      },
    });
    await client.probe();
    await expect(client.list()).rejects.toThrow();
  });
});

/** Every record-writing command of the manifest. */
const WRITES: Readonly<Record<string, readonly string[]>> = {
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
  "draft promote": ["draft", "promote", "D-2"],
  "draft edit": ["draft", "edit", "D-2", "--title", "n"],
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

/** Mutating manifest entries with their own tests, or no record. */
const ELSEWHERE = new Set([
  "init",
  "init --reconfigure",
  "agents",
  "migrate",
  "migration backlog apply",
  "migration backlog rollback",
]);

/** A healthy store every command of `WRITES` succeeds in. */
async function writable(store: string): Promise<string> {
  for (const id of ["T-1", "T-2", "T-3"])
    await put(store, `tasks/${id}.json`, task(id));
  await put(store, "tasks/T-4.json", task("T-4", { status: "Done" }));
  for (const id of ["D-2", "D-3"])
    await put(store, `drafts/${id}.json`, draft(id));
  for (const id of ["Q-2", "Q-3"])
    await put(store, `questions/${id}.json`, question(id));
  await planning(
    store,
    [milestone("M-2"), milestone("M-3")],
    [decision("DEC-2"), decision("DEC-3")],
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
  return operations;
}

/** What each broken record stops, by the spec's write table. */
const TASK_STOPS = (name: string) =>
  name.startsWith("task ") || name.startsWith("draft ");
const PLANNING_STOPS = (name: string) =>
  name.startsWith("milestone ") ||
  name.startsWith("decision ") ||
  name === "cleanup";
const QUESTION_STOPS = (name: string) =>
  [
    "question ask",
    "question answer",
    "question withdraw",
    "task block",
  ].includes(name);

const BROKEN: readonly {
  readonly path: string;
  readonly content: (store: string) => Promise<void>;
  readonly file: string;
  readonly problem: string;
  readonly stops: (name: string) => boolean;
}[] = [
  ...["tasks", "completed", "archive/tasks"].map((folder) => ({
    path: `${folder}/T-90.json`,
    content: (store: string) =>
      put(store, `${folder}/T-90.json`, task("T-90", { title: 1 })),
    file: `${folder}/T-90.json`,
    problem: 'field "title": expected text',
    stops: TASK_STOPS,
  })),
  ...["drafts", "archive/drafts"].map((folder) => ({
    path: `${folder}/D-90.json`,
    content: (store: string) => put(store, `${folder}/D-90.json`, "{broken"),
    file: `${folder}/D-90.json`,
    problem: "not valid JSON",
    stops: TASK_STOPS,
  })),
  {
    path: "questions/Q-90.json",
    content: (store) => put(store, "questions/Q-90.json", "{broken"),
    file: "questions/Q-90.json",
    problem: "not valid JSON",
    stops: QUESTION_STOPS,
  },
  ...(["milestones", "decisions"] as const).map((list) => ({
    path: "planning.json",
    content: async (store: string) => {
      const stored = JSON.parse(await text(store, "planning.json"));
      stored[list].push(
        list === "milestones"
          ? milestone("M-90", { title: 1 })
          : decision("DEC-90", { title: 1 }),
      );
      await put(store, "planning.json", stored);
    },
    file: "planning.json",
    problem: 'field "title": expected text',
    stops: PLANNING_STOPS,
  })),
];

test("test 29: every write command beside one broken record is refused or done as the table says", async () => {
  expect(
    commandManifest.commands
      .filter((entry) => entry.mutates && !ELSEWHERE.has(entry.name))
      .map((entry): string => entry.name)
      .sort(),
  ).toEqual(Object.keys(WRITES).sort());
  const wrong: string[] = [];
  for (const broken of BROKEN)
    for (const [name, argv] of Object.entries(WRITES))
      await withStore(async (store, run) => {
        const operations = await writable(store);
        // Each command gets what it needs from the commands before it.
        const first = {
          "task unblock": "task block",
          "task pause": "task start",
          "draft restore": "draft archive",
        }[name];
        if (first)
          expect(
            (await run(...(WRITES[first] ?? []), ...OPERATOR)).exitCode,
          ).toBe(0);
        await broken.content(store);
        const before = await files(store);
        const result = await run(
          ...argv.map((word) => (word === "ops.jsonl" ? operations : word)),
          ...OPERATOR,
        );
        const what = `${name} beside ${broken.path}`;
        const stopped = broken.stops(name);
        if (result.exitCode !== (stopped ? 6 : 0))
          wrong.push(`${what}: ${result.exitCode} ${result.stderr}`);
        if (!stopped || result.exitCode !== 6) return;
        const error = JSON.parse(result.stderr);
        expect(error.message).toContain(`.opum/tasks/${broken.file}: `);
        expect(error.message).toContain(broken.problem);
        expect(error.message).toEndWith("Nothing was written.");
        expect({ what, files: await files(store) }).toEqual({
          what,
          files: before,
        });
      });
  expect(wrong).toEqual([]);
  // Planning is also read by a task that names a milestone.
  await withStore(async (store, run) => {
    await writable(store);
    await planning(store, [milestone("M-2"), milestone("M-90", { title: 1 })]);
    const before = await files(store);
    for (const argv of [
      ["task", "create", "New", "--milestone", "M-2"],
      ["task", "edit", "T-1", "--milestone", "M-2"],
    ]) {
      const result = await run(...argv, ...OPERATOR);
      expect({ argv, exit: result.exitCode }).toEqual({ argv, exit: 6 });
    }
    expect(await files(store)).toEqual(before);
  });
}, 240_000);

test("test 29: a refusal reserves no id, in a real repository", async () => {
  await withProject(async (root, run) => {
    await put(root, "tasks/T-90.json", "{broken");
    await planning(root, [milestone("M-90", { title: 1 })]);
    const before = await files(root);
    for (const argv of [
      ["task", "create", "New"],
      ["draft", "create", "New"],
      ["milestone", "create", "New"],
      ["decision", "create", "New"],
    ]) {
      const result = run(...argv, ...OPERATOR, "--json");
      expect({ argv, exit: result.exitCode }).toEqual({ argv, exit: 6 });
    }
    expect(await files(root)).toEqual(before);
  });
}, 60_000);

test("a newer draft or question in a file of another name is refused by its id", async () => {
  await withStore(async (store, run) => {
    await put(store, "drafts/x.json", draft("D-1", { schemaVersion: 2 }));
    await put(
      store,
      "questions/Q-7.json",
      question("Q-1", { schemaVersion: 2 }),
    );
    const before = await files(store);
    for (const [argv, file] of [
      [["draft", "promote", "D-1"], "drafts/x.json"],
      [["draft", "archive", "D-1"], "drafts/x.json"],
      [["question", "answer", "Q-1", "--choice", "a"], "questions/Q-7.json"],
      [["question", "withdraw", "Q-1", "--reason", "r"], "questions/Q-7.json"],
    ] as const) {
      const result = await run(...argv, ...OPERATOR);
      expect({ argv, exit: result.exitCode }).toEqual({ argv, exit: 6 });
      expect(result.stderr).toContain(file);
      expect({ argv, files: await files(store) }).toEqual({
        argv,
        files: before,
      });
    }
  });
});

/** A project with one Backlog source task that names a milestone. */
async function withImport(
  body: (
    root: string,
    run: (...argv: string[]) => Result,
    apply: string[],
    rollback: string[],
    git: (...argv: string[]) => void,
  ) => Promise<void>,
) {
  await withProject(async (root, run, git) => {
    const source = join(root, "source");
    await mkdir(join(source, "backlog", "tasks"), { recursive: true });
    await writeFile(
      join(source, "backlog", "tasks", "task-1.md"),
      "---\nid: TASK-1\ntitle: imported\nstatus: To Do\nmilestone: Import me\n---\n\nText.\n",
    );
    const preview = run(
      ...["migration", "backlog", "preview", "--source", source, "--json"],
    );
    expect(preview.exitCode).toBe(0);
    const digest = envelope(preview).data.digest as string;
    await body(
      root,
      run,
      [
        ...["migration", "backlog", "apply", "--source", source],
        ...["--digest", digest, ...OPERATOR, "--json"],
      ],
      [
        ...["migration", "backlog", "rollback", "--digest", digest],
        ...[...OPERATOR, "--json"],
      ],
      git,
    );
  });
}

test("test 30: a kept journal with a broken target is not replayed over it", async () => {
  await withImport(async (root, run, apply, rollback) => {
    await planning(root, [milestone("M-1", { title: "Import me" })]);
    expect(run(...apply).exitCode).toBe(0);
    await put(root, "tasks/T-50.json", "{broken");
    // As 0.15.1 left it: no `base` to compare with.
    await put(root, "tasks/.lifecycle.journal.json", {
      expectedRevision: "r",
      operationId: "op-1",
      ownedPaths: [],
      draftChanges: [],
      taskChanges: [
        {
          location: "tasks",
          task: task("T-50", { title: "From the journal" }),
        },
      ],
    });
    const before = await files(root);
    const back = run(...rollback);
    expect(back.exitCode).toBe(6);
    expect(JSON.parse(back.stderr).hint).toContain("interrupted command");
    expect(await files(root)).toEqual(before);
    await expect(
      new LocalTaskRepository(at(root, "tasks")).probeWriteLock(),
    ).rejects.toThrow("record_unreadable");
    expect(await files(root)).toEqual(before);
    const write = run("task", "create", "New", ...OPERATOR, "--json");
    // A task write reads strictly before it takes the lock, and stops there.
    expect(write.exitCode).toBe(6);
    expect(await files(root)).toEqual(before);
  });
}, 60_000);

test("test 18, broken half: an import is neither rolled back nor applied beside a broken linked milestone", async () => {
  await withImport(async (root, run, apply, rollback) => {
    const linked = (extra: Mark = {}) =>
      milestone("M-1", { title: "Import me", ...extra });
    const stops = async (argv: readonly string[]) => {
      const before = await files(root);
      const result = run(...argv);
      expect({ argv, exit: result.exitCode }).toEqual({ argv, exit: 6 });
      expect(result.stderr).toContain("planning.json");
      expect(await files(root)).toEqual(before);
    };
    await planning(root, [linked({ status: 1 })]);
    await stops(apply);
    await planning(root, [linked()]);
    expect(run(...apply).exitCode).toBe(0);
    const done = JSON.parse(await text(root, "planning.json"));
    await planning(root, [{ ...done.milestones[0], status: 1 }]);
    await stops(rollback);
  });
}, 60_000);

test("an entry belongs to the list that holds it, not to the list its id names", async () => {
  for (const [list, other, wrongId] of [
    ["decision", "milestone", "M-5"],
    ["milestone", "decision", "DEC-2"],
  ] as const)
    await withStore(async (store, run) => {
      // An entry of the other list's id form, and one without an id.
      const bad = [{ ...decision("DEC-1"), id: wrongId }, { title: 1 }];
      await planning(
        store,
        list === "milestone" ? bad : [milestone("M-1")],
        list === "decision" ? bad : [decision("DEC-1")],
      );
      const holds = await run(list, "list");
      expect({ list, exit: holds.exitCode }).toEqual({ list, exit: 6 });
      expect(envelope(holds).recordProblems.incomplete).toBe(true);
      expect(envelope(holds).recordProblems.unreadable).toHaveLength(2);
      expect(holds.stderr).toContain(`planning.json: ${wrongId}: `);
      expect(holds.stderr).toContain(`planning.json: ${list}s[1]: `);
      const free = await run(other, "list");
      expect({ other, exit: free.exitCode }).toEqual({ other, exit: 0 });
      expect(free.stdout).not.toContain("recordProblems");
      expect(free.stderr).toBe("");
    });
});

test("a healthy record never stands in silently for a broken one of its id", async () => {
  await withStore(async (store, run) => {
    await planning(
      store,
      [milestone("M-1"), milestone("M-1", { title: 1 }), milestone("M-2"), 5],
      [decision("DEC-1"), decision("DEC-1", { outcome: 1 })],
    );
    await put(store, "questions/Q-1.json", "{broken");
    await put(store, "questions/Q-7.json", question("Q-1"));
    for (const argv of [
      ["milestone", "view", "M-1"],
      ["decision", "view", "DEC-1"],
      ["question", "view", "Q-1"],
    ]) {
      const result = await run(...argv);
      const command = argv.join(" ");
      expect({ command, exit: result.exitCode }).toEqual({ command, exit: 6 });
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr).input.reason).toBe("record_unreadable");
    }
    // An entry that names no id stands for none.
    expect((await run("milestone", "view", "M-2")).exitCode).toBe(0);
  });
});

test("two entries without an id are two records, each by its place", async () => {
  await withStore(async (store, run) => {
    await planning(store, [], [decision("DEC-1"), { title: 1 }, { title: 1 }]);
    const listed = await run("decision", "list");
    expect(envelope(listed).recordProblems.unreadable).toHaveLength(2);
    const message = JSON.parse(listed.stderr).message;
    expect(message).toContain("decisions[1]: ");
    expect(message).toContain("decisions[2]: ");
    const plain = await runQuest(["decision", "list", "--plain"], false);
    expect(plain.stdout).toEndWith("Incomplete: 2 records can't be read.\n");
    const viewed = await run("decision", "view", "DEC-1");
    expect(viewed.stderr).toStartWith("Warning: 2 records can't be read: ");
    const issues = envelope(await run("doctor")).data.issues.filter(
      (issue: { code: string }) => issue.code === "record_unreadable",
    );
    expect(
      issues.map((issue: { problem: string }) => issue.problem.split(":")[0]),
    ).toEqual(["decisions[1]", "decisions[2]"]);
  });
});

test("a refusal after a settled journal does not say that nothing was written", async () => {
  const settled =
    "Apart from settling an interrupted command, nothing was written.";
  // A broken entry, and a newer one that the rollback would change.
  for (const mark of [{ title: 1 }, { schemaVersion: 2 }])
    await withImport(async (root, run, apply, rollback) => {
      await planning(root, [milestone("M-1", { title: "Import me" })]);
      expect(run(...apply).exitCode).toBe(0);
      const done = JSON.parse(await text(root, "planning.json"));
      await planning(root, [{ ...done.milestones[0], ...mark }]);
      await put(root, "tasks/T-50.json", task("T-50"));
      await put(root, "tasks/.lifecycle.journal.json", {
        expectedRevision: "r",
        operationId: "op-1",
        ownedPaths: [],
        draftChanges: [],
        taskChanges: [{ location: "tasks", task: task("T-50") }],
      });
      const first = run(...rollback);
      expect(first.exitCode).toBe(6);
      expect(JSON.parse(first.stderr).message).toEndWith(settled);
      // The journal is gone, so the same command now writes nothing.
      const again = run(...rollback);
      expect(JSON.parse(again.stderr).message).toEndWith(
        "Nothing was written.",
      );
      expect(JSON.parse(again.stderr).message).not.toContain("Apart from");
    });
}, 120_000);

test("a task write that settles a journal and then refuses says so", async () => {
  await withStore(async (store) => {
    await put(store, "tasks/T-1.json", task("T-1"));
    await put(store, "tasks/T-2.json", task("T-2", { schemaVersion: 2 }));
    const repository = new LocalTaskRepository(at(store, "tasks"));
    const { revision } = await repository.readAll();
    await put(store, "tasks/.lifecycle.journal.json", {
      expectedRevision: "r",
      operationId: "op-1",
      ownedPaths: [],
      draftChanges: [],
      taskChanges: [{ location: "tasks", task: task("T-1") }],
    });
    await expect(
      repository.writeLifecycle({
        expectedRevision: revision,
        operationId: "op-2",
        ownedPaths: [],
        draftChanges: [],
        taskChanges: [{ taskId: "T-2", location: "tasks", remove: true }],
      } as Parameters<LocalTaskRepository["writeLifecycle"]>[0]),
    ).rejects.toMatchObject({
      done: "Apart from settling an interrupted command, nothing was written",
    });
  });
});

test("a damaged journal is named by line and column, never by its text", async () => {
  for (const journal of [
    `{"taskChanges": "${TOKEN}`,
    {
      expectedRevision: "r",
      operationId: "op-1",
      ownedPaths: [],
      draftChanges: [],
      taskChanges: [{ location: "tasks", remove: true, taskId: TOKEN }],
    },
  ])
    await withStore(async (store, run) => {
      await put(store, "tasks/.lifecycle.journal.json", journal);
      const result = await run("task", "create", "New", ...OPERATOR);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).not.toContain(TOKEN);
      if (typeof journal === "string")
        expect(result.stderr).toMatch(
          /lifecycle\.journal\.json: not valid JSON \(line 1, column \d+\)/u,
        );
    });
});

test("a broken record in an unknown place at a ref is warned about", async () => {
  await withProject(async (root, run, git) => {
    await put(root, "tasks/T-1.json", task("T-1"));
    await put(root, "tasks/sub/T-9.json", "{broken");
    git("add", "-A");
    git("commit", "-qm", "one");
    const viewed = run("task", "view", "T-1", "--ref", "HEAD", "--json");
    expect(viewed.exitCode).toBe(0);
    expect(viewed.stderr).toStartWith("Warning: ");
    expect(viewed.stderr).toContain("tasks/sub/T-9.json");
  });
}, 60_000);

test("what checks or changes the whole store stays strict", async () => {
  await withImport(async (root, run, _apply, _rollback, git) => {
    await put(root, "tasks/T-1.json", task("T-1"));
    await planning(root, [milestone("M-1")]);
    git("add", "-A");
    git("commit", "-qm", "one");
    const source = join(root, "source");
    await put(root, "tasks/T-2.json", "{broken");
    await planning(root, [milestone("M-1"), milestone("M-2", { title: 1 })]);
    for (const argv of [
      ["migration", "backlog", "preview", "--source", source],
      ["cleanup", "--dry-run", ...OPERATOR],
      ["check", "--continuity", "--base", "HEAD"],
    ]) {
      const result = run(...argv, "--json");
      expect({ argv, exit: result.exitCode }).toEqual({ argv, exit: 6 });
      expect(result.stdout).not.toContain("recordProblems");
    }
    const server = Bun.spawn(
      [process.execPath, MAIN, LEGACY_ALIAS_MARKER, "browser", "--json"],
      { cwd: root, stdout: "pipe", stderr: "ignore" },
    );
    try {
      const { value } = await server.stdout.getReader().read();
      const { port } = JSON.parse(new TextDecoder().decode(value)).data;
      const board = await fetch(`http://127.0.0.1:${port}/board`);
      expect(board.status).toBe(500);
    } finally {
      server.kill();
    }
  });
}, 60_000);

/** How many `git` processes one command starts in a healthy project: three, to
 * resolve the root. 1.0.1 loaded no settings for the planning and question
 * reads, which would start three more. */
test("a healthy read starts no more git processes than before", async () => {
  const log = join(await mkdtemp(join(tmpdir(), "otsk742-git-")), "trace");
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = log;
  try {
    await withProject(async (root, run, git) => {
      await put(root, "tasks/T-1.json", task("T-1"));
      await planning(root, [milestone("M-1")], [decision("DEC-1")]);
      await put(root, "questions/Q-1.json", question("Q-1"));
      git("add", "-A");
      git("commit", "-qm", "one");
      const started = async (argv: readonly string[]) => {
        await writeFile(log, "");
        expect({ argv, exit: run(...argv).exitCode }).toEqual({
          argv,
          exit: 0,
        });
        return (
          (await readFile(log, "utf8")).split('"event":"version"').length - 1
        );
      };
      const counts: Record<string, number> = {};
      for (const argv of [
        ["milestone", "list"],
        ["milestone", "view", "M-1"],
        ["decision", "list"],
        ["decision", "view", "DEC-1"],
        ["question", "list"],
        ["question", "view", "Q-1"],
        ["board"],
        ["overview"],
      ])
        counts[argv.join(" ")] = await started(argv);
      expect(counts).toEqual(
        Object.fromEntries(Object.keys(counts).map((command) => [command, 3])),
      );
      expect(Object.keys(counts)).toHaveLength(8);
    });
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
    await rm(dirname(log), { recursive: true, force: true });
  }
}, 60_000);

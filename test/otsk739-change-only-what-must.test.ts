import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalPlanningRepository } from "../src/adapters/planning/local-planning-repository.ts";
import { LocalWorkspacePort } from "../src/adapters/workspaces/local-workspaces.ts";
import {
  LocalTaskRepository,
  RestoreFailedError,
} from "../src/application/tasks/local-task-repository.ts";
import { reconfigureWorkspace } from "../src/application/workspaces/workspaces.ts";
import { runQuest } from "../src/cli/main.ts";
import type { TaskState } from "../src/domain/tasks/tasks.ts";
import type { PlanningRepository } from "../src/ports/planning.ts";
import { WriteLockHeldError } from "../src/ports/write-lock.ts";

/** OTSK-739: a write changes only what it must. */

const OPERATOR = ["--actor", "operator-1", "--actor-kind", "human"] as const;
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");

async function withStore(body: (store: string) => Promise<void>) {
  const store = await mkdtemp(join(tmpdir(), "otsk739-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = store;
  try {
    await body(store);
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(store, { recursive: true, force: true });
  }
}

const data = (store: string, ...parts: string[]) =>
  join(store, ".opum", "tasks", ...parts);

function task(id: string): TaskState {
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
  } as unknown as TaskState;
}

/** Five tasks, each laid out in a way no writer of this tool produces. */
const UNUSUAL: Readonly<Record<string, string>> = {
  "T-1": `${JSON.stringify(task("T-1"), null, 4)}\r\n`,
  "T-2": JSON.stringify(task("T-2"), null, "\t"),
  "T-3": `  ${JSON.stringify(task("T-3"))}\n\n`,
  "T-4": `${JSON.stringify(task("T-4"), null, 1).replaceAll("\n", "\r\n")}`,
  "T-5": `${JSON.stringify(task("T-5"), null, 8)}\n`,
};

const MILESTONE = {
  id: "M-1",
  title: "First",
  status: "open",
  taskIds: [] as string[],
};

async function seedTasks(store: string): Promise<void> {
  await mkdir(data(store, "tasks"), { recursive: true });
  for (const [id, text] of Object.entries(UNUSUAL))
    await writeFile(data(store, "tasks", `${id}.json`), text);
  await writeFile(
    data(store, "planning.json"),
    `${JSON.stringify({ milestones: [MILESTONE], decisions: [] })}\n`,
  );
}

const taskText = (store: string, id: string) =>
  readFile(data(store, "tasks", `${id}.json`), "utf8");

async function expectTasksUntouched(store: string, ids: readonly string[]) {
  for (const id of ids)
    expect({ id, text: await taskText(store, id) }).toEqual({
      id,
      text: UNUSUAL[id] as string,
    });
}

test("test 7: linking and unlinking a milestone leaves the other tasks alone", async () => {
  await withStore(async (store) => {
    await seedTasks(store);
    if (process.platform !== "win32")
      await chmod(data(store, "tasks", "T-1.json"), 0o600);
    for (const change of [["--milestone", "M-1"], ["--clear-milestone"]]) {
      const result = await runQuest(
        ["task", "edit", "T-1", ...change, ...OPERATOR, "--json"],
        false,
      );
      expect({ stderr: result.stderr, exitCode: result.exitCode }).toEqual({
        stderr: "",
        exitCode: 0,
      });
      await expectTasksUntouched(store, ["T-2", "T-3", "T-4", "T-5"]);
      // The written task keeps its line end and its mode.
      expect((await taskText(store, "T-1")).endsWith("}\r\n")).toBe(true);
      if (process.platform !== "win32")
        expect(
          (await stat(data(store, "tasks", "T-1.json"))).mode & 0o777,
        ).toBe(0o600);
    }
  });
});

test("test 8: with the planning lock held all five tasks keep their bytes", async () => {
  await withStore(async (store) => {
    await seedTasks(store);
    await mkdir(data(store, "planning.json.lock"));
    const result = await runQuest(
      ["task", "edit", "T-1", "--milestone", "M-1", ...OPERATOR, "--json"],
      false,
    );
    expect(result.exitCode).toBe(5);
    await expectTasksUntouched(store, Object.keys(UNUSUAL));
  });
});

/** A planning store that does `during` while it is being written, then fails. */
function failingPlanning(
  store: string,
  during: () => Promise<void>,
): { repository: LocalTaskRepository; planning: LocalPlanningRepository } {
  const planning = new LocalPlanningRepository(store, ".opum/tasks");
  const failing: PlanningRepository = {
    read: () => planning.read(),
    write: async () => {
      await during();
      throw new Error("planning write failed");
    },
  };
  return {
    repository: new LocalTaskRepository(data(store, "tasks"), failing),
    planning,
  };
}

async function transaction(
  repository: LocalTaskRepository,
  planning: LocalPlanningRepository,
  changed: readonly TaskState[],
) {
  const snapshot = await planning.read();
  return repository.applyTransaction({
    expectedTaskRevision: (await repository.readAll()).revision,
    expectedPlanningRevision: snapshot.revision,
    operationId: "otsk739",
    ownedPaths: [],
    taskChanges: changed.map((entry) => ({ task: entry, location: "tasks" })),
    milestones: snapshot.milestones,
    decisions: snapshot.decisions,
  });
}

test("a failed transaction removes a task file that was not there before", async () => {
  await withStore(async (store) => {
    await seedTasks(store);
    const { repository, planning } = failingPlanning(store, async () => {});
    await expect(
      transaction(repository, planning, [task("T-1"), task("T-6")]),
    ).rejects.toThrow("planning write failed");
    await expectTasksUntouched(store, Object.keys(UNUSUAL));
    await expect(taskText(store, "T-6")).rejects.toThrow("ENOENT");
  });
});

test("an undo that fails names the file and still restores the others", async () => {
  await withStore(async (store) => {
    await seedTasks(store);
    const blocked = data(store, "tasks", "T-1.json");
    // A directory where the file was cannot be written over.
    const { repository, planning } = failingPlanning(store, async () => {
      await rm(blocked);
      await mkdir(blocked);
    });
    const failure = await transaction(repository, planning, [
      { ...task("T-1"), title: "changed" },
      { ...task("T-2"), title: "changed" },
    ]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RestoreFailedError);
    expect((failure as RestoreFailedError).files).toEqual([blocked]);
    expect((failure as Error).message).toContain(blocked);
    expect((failure as Error).message).toContain("planning write failed");
    await expectTasksUntouched(store, ["T-2", "T-3", "T-4", "T-5"]);
  });
});

test("a failed undo after a held lock does not say that nothing changed", async () => {
  await withStore(async (store) => {
    await seedTasks(store);
    const blocked = data(store, "tasks", "T-1.json");
    const { repository, planning } = failingPlanning(store, async () => {
      await rm(blocked);
      await mkdir(blocked);
      throw new WriteLockHeldError("planning.json.lock", null, null);
    });
    const failure = await transaction(repository, planning, [
      { ...task("T-1"), title: "changed" },
    ]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RestoreFailedError);
    expect((failure as Error).message).toContain("write_lock_held");
    expect((failure as Error).message).toContain("All other task files");
    expect((failure as Error).message).not.toContain("Nothing was changed");
  });
});

const ENTRIES = {
  milestones: [
    {
      extraFirst: "kept",
      id: "M-1",
      title: "First",
      status: "open",
      taskIds: [],
    },
    { id: "M-2", title: "Second", status: "open", taskIds: [] },
  ],
  planningTop: { nested: ["top"] },
  decisions: [
    { id: "DEC-1", title: "One", outcome: "x", status: "proposed", extra: 1 },
    { id: "DEC-2", title: "Two", outcome: "y", status: "proposed", extra: 2 },
  ],
};

test("test 9: decision edit keeps the other top keys, entries and layout", async () => {
  await withStore(async (store) => {
    await mkdir(data(store), { recursive: true });
    const path = data(store, "planning.json");
    const before = JSON.stringify(ENTRIES, null, 4).replaceAll("\n", "\r\n");
    await writeFile(path, before);
    if (process.platform !== "win32") await chmod(path, 0o600);
    const result = await runQuest(
      ["decision", "edit", "DEC-1", "--title", "Edited", ...OPERATOR, "--json"],
      false,
    );
    expect(result.exitCode).toBe(0);
    const after = await readFile(path, "utf8");
    const document = JSON.parse(after) as typeof ENTRIES;
    expect(Object.keys(document)).toEqual(Object.keys(ENTRIES));
    expect(document.planningTop).toEqual(ENTRIES.planningTop);
    expect(JSON.stringify(document.milestones)).toBe(
      JSON.stringify(ENTRIES.milestones),
    );
    expect(document.decisions).toEqual([
      { ...ENTRIES.decisions[0], title: "Edited" },
      ENTRIES.decisions[1],
    ] as typeof ENTRIES.decisions);
    // Indentation, CRLF, the missing last line end and the mode stay.
    expect(after).toBe(before.replace('"title": "One"', '"title": "Edited"'));
    if (process.platform !== "win32")
      expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

test("a planning write that changes no entry leaves the file's bytes", async () => {
  await withStore(async (store) => {
    await mkdir(data(store), { recursive: true });
    const path = data(store, "planning.json");
    const before = `  ${JSON.stringify(ENTRIES)}\n\n`;
    await writeFile(path, before);
    const planning = new LocalPlanningRepository(store, ".opum/tasks");
    const snapshot = await planning.read();
    const result = await planning.write({
      expectedRevision: snapshot.revision,
      milestones: [...snapshot.milestones].reverse(),
      decisions: snapshot.decisions,
      operationId: "otsk739",
    });
    expect(result).toEqual({ kind: "success", revision: snapshot.revision });
    expect(await readFile(path, "utf8")).toBe(before);
  });
});

async function withWorkspace(
  configuration: string | undefined,
  body: (root: string, path: string) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "otsk739-ws-"));
  try {
    Bun.spawnSync(["git", "init", "-q", root]);
    await mkdir(data(root, "tasks"), { recursive: true });
    await writeFile(
      data(root, "tasks", "T-1.json"),
      `${JSON.stringify(task("T-1"))}\n`,
    );
    const path = data(root, "workspace.toml");
    if (configuration !== undefined) await writeFile(path, configuration);
    await body(root, path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const port = new LocalWorkspacePort();

const AUTHORED = [
  "# the workspace",
  "schemaVersion = 1",
  "",
  '"name"   =   "old"   # shown on the board',
  "taskIdPrefix = 'T' # literal",
  'owner = "someone"',
  "",
  "[work] # not ours",
  'name = "inner"',
  'note = """',
  "[agents]",
  'name = "in a string"',
  '"""',
  "list = [",
  '  "]", # a bracket',
  "]",
  "",
  "[format]",
  'minimum = "1.0.0"',
  "",
  "[tasks]",
  'types = ["bug"]',
].join("\r\n");

test("test 12: init --reconfigure --name changes only the name line", async () => {
  await withWorkspace(AUTHORED, async (root, path) => {
    if (process.platform !== "win32") await chmod(path, 0o600);
    await reconfigureWorkspace(port, root, { name: 'new "x"' });
    expect(await readFile(path, "utf8")).toBe(
      AUTHORED.replace('=   "old"', '=   "new \\"x\\""'),
    );
    const read = await port.readConfiguration(root);
    expect({ name: read.name, prefix: read.taskIdPrefix }).toEqual({
      name: 'new "x"',
      prefix: "T",
    });
    if (process.platform !== "win32")
      expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

test("test 12: without a file the whole configuration is written", async () => {
  await withWorkspace(undefined, async (root, path) => {
    await reconfigureWorkspace(port, root, { name: "x" });
    expect(await readFile(path, "utf8")).toStartWith(
      'schemaVersion = 1\nname = "x"\n\n[tasks]\n',
    );
  });
});

const CASES: readonly {
  readonly name: string;
  readonly before: string;
  readonly input: Parameters<typeof reconfigureWorkspace>[2];
  readonly after: string;
}[] = [
  {
    name: "a missing top key goes above the first table and its comment",
    before:
      '# file\n\n# about work\n[work]\nname = "w"\n\n[tasks]\ntypes = ["a"]\n',
    input: { taskIdPrefix: "AB" },
    after:
      '# file\n\ntaskIdPrefix = "AB"\n# about work\n[work]\nname = "w"\n\n[tasks]\ntypes = ["a"]\n',
  },
  {
    name: "a missing top key goes behind a byte-order mark",
    before: '\uFEFF[work]\nname = "w"\n\n[tasks]\ntypes = ["a"]\n',
    input: { name: "n" },
    after: '\uFEFFname = "n"\n[work]\nname = "w"\n\n[tasks]\ntypes = ["a"]\n',
  },
  {
    name: "a missing top key follows the last one",
    before: 'schemaVersion = 1 # v\n[tasks]\ntypes = ["a"]',
    input: { name: "n" },
    after: 'schemaVersion = 1 # v\nname = "n"\n[tasks]\ntypes = ["a"]',
  },
  {
    name: "a missing key joins its table",
    before: '[agents] # a\nother = 1\n\n[tasks]\ntypes = ["a"]\n',
    input: { agentSkillSource: "plugin" },
    after:
      '[agents] # a\nother = 1\nskill_source = "plugin"\n\n[tasks]\ntypes = ["a"]\n',
  },
  {
    name: "dotted keys are changed or extended in place",
    before: 'agents.other = 1\ntasks.types = ["a"]\n',
    input: { agentSkillSource: "none" },
    after:
      'agents.other = 1\nagents.skill_source = "none"\ntasks.types = ["a"]\n',
  },
  {
    name: "a dotted setting keeps its comment",
    before: 'agents . "skill_source" = "repo" # s\ntasks.types = ["a"]\n',
    input: { agentSkillSource: "none" },
    after: 'agents . "skill_source" = "none" # s\ntasks.types = ["a"]\n',
  },
];

for (const entry of CASES)
  test(`reconfigure: ${entry.name}`, async () => {
    await withWorkspace(entry.before, async (root, path) => {
      await reconfigureWorkspace(port, root, entry.input);
      expect(await readFile(path, "utf8")).toBe(entry.after);
    });
  });

test("reconfigure: a missing table goes at the end and keeps the last line end as it was", async () => {
  await withWorkspace('name = "n"\r\n# end', async (root, path) => {
    await reconfigureWorkspace(port, root, {});
    const after = await readFile(path, "utf8");
    expect(after).toStartWith(
      'name = "n"\r\n# end\r\n\r\n[tasks]\r\ntypes = [',
    );
    expect(after).toContain("\r\npriorities = [");
    expect(after).toEndWith("]");
    expect(after.replaceAll("\r\n", "")).not.toContain("\n");
  });
});

test("a file with a byte-order mark still takes tasks after reconfigure", async () => {
  await withWorkspace(
    '\uFEFFschemaVersion = 1\ntaskIdPrefix = "ABC"\n',
    async (root) => {
      const env = { ...process.env };
      delete env.OPUM_TASKS_TASK_STORE;
      const run = (...argv: string[]) => {
        const result = Bun.spawnSync([process.execPath, MAIN, ...argv], {
          cwd: root,
          env,
        });
        expect({
          stderr: result.stderr.toString(),
          exitCode: result.exitCode,
        }).toEqual({ stderr: "", exitCode: 0 });
      };
      run("init", "--reconfigure", "--name", "x", "--json");
      const read = await port.readConfiguration(root);
      expect({ name: read.name, prefix: read.taskIdPrefix }).toEqual({
        name: "x",
        prefix: "ABC",
      });
      run("task", "create", "After", ...OPERATOR, "--json");
    },
  );
});

test("reconfigure refuses with exit 6 and writes nothing", async () => {
  for (const before of [
    // Not TOML.
    'name = "n"\nbroken = \n',
    // A line editor cannot add to an inline table.
    'agents = { other = 1 }\n[tasks]\ntypes = ["a"]\n',
    // `agents` is not a table.
    'agents = 3\n[tasks]\ntypes = ["a"]\n',
  ])
    await withWorkspace(before, async (root, path) => {
      const env = { ...process.env };
      delete env.OPUM_TASKS_TASK_STORE;
      const result = Bun.spawnSync(
        [
          process.execPath,
          MAIN,
          "init",
          "--reconfigure",
          "--skill-source",
          "none",
          "--json",
        ],
        { cwd: root, env },
      );
      expect({ before, exitCode: result.exitCode }).toEqual({
        before,
        exitCode: 6,
      });
      expect(result.stderr.toString()).toContain("Nothing was written");
      expect(await readFile(path, "utf8")).toBe(before);
    });
});

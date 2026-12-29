import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runQuest } from "../src/cli/main.ts";

/** OTSK-745: `doctor` names what makes `task list --ready` fail. */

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

const SECRET = "made-up-token-745-not-a-real-key";

const blocker = (kind: string, extra: Mark = {}) => ({
  kind,
  blockId: SECRET,
  actorId: "operator-1",
  at: "2026-01-01T00:00:00.000Z",
  ...extra,
});

/** A string is written as the file's text, `null` makes a folder. */
type Files = Readonly<Record<string, unknown>>;

const tasks = (...records: ReturnType<typeof task>[]): Files =>
  Object.fromEntries(
    records.map((record) => [`tasks/${record.id}.json`, record]),
  );

async function put(store: string, files: Files) {
  for (const [path, value] of Object.entries(files)) {
    const target = join(store, ".opum", "tasks", path);
    await mkdir(value === null ? target : dirname(target), { recursive: true });
    if (value !== null)
      await writeFile(
        target,
        typeof value === "string" ? value : `${JSON.stringify(value)}\n`,
      );
  }
}

async function withStore(
  files: Files,
  body: (run: (...argv: string[]) => ReturnType<typeof runQuest>) => unknown,
) {
  const root = await mkdtemp(join(tmpdir(), "otsk745-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = root;
  try {
    await put(root, files);
    await body((...argv) => runQuest([...argv, "--json"], false));
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Every place in the code of the ready list that stops it, as
 * `function: reason`, read from the source. A check of one record at load is
 * not followed (`taskState`, `readStoredRecord`): all of those reach the ready
 * list as `reportBroken`. `lifecyclePolicy` checks a built-in, not data.
 */
function refusalsInTheCode(): string[] {
  const roots = {
    "src/domain/tasks/tasks.ts": ["evaluateReadySet"],
    "src/application/tasks/local-task-repository.ts": ["readAll"],
    "src/adapters/questions/local-question-repository.ts": ["readAll"],
    "src/domain/records.ts": [],
  };
  const skip = new Set(["taskState", "readStoredRecord", "lifecyclePolicy"]);
  // These build or throw an error for their caller, so the call is the place.
  const throwing = /Error$|^duplicated$|^reportBroken$/u;
  // The layout is the formatter's: a function or method ends at the first `}`
  // of its own indentation, so a class block itself is never matched.
  const declared =
    /^( {0,2})(?:export )?(?:(?:private|protected|public) )?(?:async )?(?:function )?(\w+)(?:<[^\n]*>)?\([^;]*?\{\n.*?^\1\}$/gmsu;
  type Body = { readonly file: string; readonly text: string };
  const bodies = new Map<string, Body[]>();
  const queue: (Body & { name: string })[] = [];
  for (const [file, names] of Object.entries(roots)) {
    const source = readFileSync(join(import.meta.dir, "..", file), "utf8")
      .replace(/\/\*.*?\*\//gsu, "")
      .replace(/^\s*\/\/.*$/gmu, "");
    for (const match of source.matchAll(declared)) {
      const name = match[2] as string;
      const text = match[0].slice(match[0].indexOf("(") + 1);
      bodies.set(name, [...(bodies.get(name) ?? []), { file, text }]);
      if ((names as string[]).includes(name)) queue.push({ name, file, text });
    }
  }
  const found: string[] = [];
  const done = new Set<string>();
  for (const { name, file, text } of queue) {
    if (done.has(text)) continue;
    done.add(text);
    // A call on anything but `this` is another object's method.
    for (const call of text.matchAll(
      /(new )?(?:\bthis\.|(?<![\w.])(?=\w)|(?<=\.\.\.))(\w+)(?:<\w+>)?\(/gu,
    )) {
      const called = call[2] as string;
      const start = (call.index as number) + call[0].length;
      let end = start;
      for (let depth = 1; depth > 0 && end < text.length; end += 1)
        depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
      const literal = /"([^"\n]*)"/u.exec(text.slice(start, end))?.[1];
      const place = `${name}: ${literal ?? called}`;
      if (call[1]) {
        // Inside a helper, the caller has been counted already.
        if (called.endsWith("Error") && !throwing.test(name)) found.push(place);
      } else if (called.endsWith("Error")) found.push(`${name}: ${called}`);
      else if (throwing.test(called)) found.push(place);
      else if (!skip.has(called)) {
        const all = bodies.get(called) ?? [];
        const here = all.filter((body) => body.file === file);
        for (const body of here.length ? here : all)
          queue.push({ name: called, ...body });
      }
    }
  }
  return found.sort();
}

interface Row {
  /** The places in the code this row covers, one entry per place. */
  readonly covers: readonly string[];
  readonly files: Files;
  /** What `doctor` must name: a task id, or a path where there is no task. */
  readonly names: string;
  /** The ready list's own reason: its message, whole or in part. */
  readonly says: string | RegExp;
}

/** The part of a hint that claims the ready and answered lists are stopped. */
const REFUSED = "refused until";

/** A second place for a reason that no stored file reaches: the repository
 * refuses two files of one id before the graph is checked. */
const UNREACHED = ["validateTaskGraph: dependencyTargetAmbiguousError"];

const DUPLICATE = "snapshot: task_lifecycle_duplicate_identity";
const two = (a: Mark, b: Mark = {}) => tasks(task("T-1", a), task("T-2", b));
const blocked = (...events: unknown[]) =>
  tasks(task("T-1", { blockers: events }));
const badClaim = {
  claim: { holderId: "h", leaseGeneration: "1", expiresAt: SECRET },
};

const ROWS: Record<string, Row> = {
  "a broken file": {
    covers: ["snapshot: reportBroken"],
    files: { "tasks/T-1.json": "{" },
    names: "T-1",
    says: /T-1\.json: not valid JSON/u,
  },
  "a file that can't be opened": {
    covers: [],
    files: { "tasks/T-1.json": null },
    names: "T-1",
    says: /^EISDIR/u,
  },
  "a folder that isn't one": {
    covers: [],
    files: { completed: "" },
    names: "completed",
    says: /^ENOTDIR/u,
  },
  "one id twice": {
    covers: [DUPLICATE],
    files: {
      "tasks/T-1.json": task("T-1"),
      "completed/T-1.json": task("T-1"),
    },
    names: "T-1",
    says: "task_lifecycle_duplicate_identity",
  },
  "one draft id twice": {
    covers: ["snapshot: draft_lifecycle_duplicate_identity"],
    files: Object.fromEntries(
      ["drafts/D-1.json", "archive/drafts/D-1.json"].map((path) => [
        path,
        { id: "D-1", title: "Draft", labels: [], documentation: [] },
      ]),
    ),
    names: "D-1",
    says: "draft_lifecycle_duplicate_identity",
  },
  "a broken file whose name a healthy task holds": {
    covers: ["assertBrokenNamesFree: duplicated"],
    files: {
      "tasks/T-1.json": task("T-1", { aliases: ["T-9"] }),
      "tasks/T-9.json": "{",
    },
    names: "T-9",
    says: "task_lifecycle_duplicate_identity",
  },
  "a question store that isn't a folder": {
    covers: ["readAll: Invalid question storage."],
    files: { questions: "" },
    names: "questions",
    says: "Invalid question storage.",
  },
  "a question file that can't be opened": {
    covers: ["readAll: Invalid question storage."],
    files: { "questions/Q-1.json": null },
    names: "Q-1",
    says: "Invalid question storage.",
  },
  "a broken question": {
    covers: ["readAll: reportBroken"],
    files: { "questions/Q-1.json": "{" },
    names: "Q-1",
    says: /Q-1\.json: not valid JSON/u,
  },
  "one name for two tasks": {
    covers: ["resolver: dependency_target_ambiguous"],
    files: two({ aliases: ["x"] }, { aliases: ["X"] }),
    names: "T-2",
    says: "dependency_target_ambiguous",
  },
  "a missing dependency": {
    covers: ["validateTaskGraph: dependencyTargetNotFoundError"],
    files: two({ dependencies: ["T-99"] }),
    names: "T-1",
    says: "dependency_target_not_found",
  },
  "a blank dependency": {
    covers: ["aliasKey: Alias cannot be empty."],
    files: two({ dependencies: [""] }),
    names: "T-1",
    says: "Alias cannot be empty.",
  },
  "a dependency of one space": {
    covers: ["validateTaskGraph: dependencyTargetNotFoundError"],
    files: two({ dependencies: [" "] }),
    names: "T-1",
    says: "dependency_target_not_found",
  },
  "a missing parent": {
    covers: [],
    files: two({}, { parentId: "T-99" }),
    names: "T-2",
    says: "dependency_target_not_found",
  },
  "a task that depends on itself": {
    covers: ["validateTaskGraph: dependency_self_edge"],
    files: two({ dependencies: ["T-1"] }),
    names: "T-1",
    says: "dependency_self_edge",
  },
  "a dependency listed twice": {
    covers: ["validateTaskGraph: dependency_duplicate_edge"],
    files: two({ dependencies: ["T-2", "t-2"] }),
    names: "T-1",
    says: "dependency_duplicate_edge",
  },
  "a task that is its own parent": {
    covers: ["validateTaskGraph: parent_self_edge"],
    files: two({ parentId: "T-1" }),
    names: "T-1",
    says: "parent_self_edge",
  },
  "a loop of parents": {
    covers: ["validateTaskGraph: parent_cycle"],
    files: two({ parentId: "T-2" }, { parentId: "T-1" }),
    names: "T-1",
    says: "parent_cycle",
  },
  "a loop of dependencies": {
    covers: ["validateTaskGraph: dependencyCycleError"],
    files: two({ dependencies: ["T-2"] }, { dependencies: ["T-1"] }),
    names: "T-1",
    says: "dependency_cycle",
  },
  "a blocker opened without a reason": {
    covers: ["activeBlockers: blocker_duplicate_open"],
    files: blocked(blocker("opened")),
    names: "T-1",
    says: "blocker_duplicate_open",
  },
  "a blocker opened twice": {
    covers: ["activeBlockers: blocker_duplicate_open"],
    files: blocked(
      blocker("opened", { reason: "r" }),
      blocker("opened", { reason: "r" }),
    ),
    names: "T-1",
    says: "blocker_duplicate_open",
  },
  "a blocker cleared that isn't open": {
    covers: ["activeBlockers: blocker_unknown_or_repeat_clear"],
    files: blocked(blocker("cleared", { reason: "r" })),
    names: "T-1",
    says: "blocker_unknown_or_repeat_clear",
  },
  "a blocker cleared without a reason": {
    covers: ["activeBlockers: blocker_clear_requires_evidence"],
    files: blocked(blocker("opened", { reason: "r" }), blocker("cleared")),
    names: "T-1",
    says: "blocker_clear_requires_evidence",
  },
  "a claim whose expiry isn't a date": {
    covers: ["claimState: lease_invalid"],
    files: tasks(task("T-1", badClaim)),
    names: "T-1",
    says: "lease_invalid",
  },
  "a bad claim behind an answered question": {
    covers: ["claimState: lease_invalid"],
    files: {
      ...tasks(
        task("T-1", {
          ...badClaim,
          blockers: [blocker("opened", { blockId: "Q-1", reason: "r" })],
        }),
      ),
      "questions/Q-1.json": {
        id: "Q-1",
        title: "q",
        options: [],
        status: "answered",
        answer: {
          text: "y",
          actor: "operator-1",
          answeredAt: "2026-01-01T00:00:00.000Z",
        },
      },
    },
    names: "T-1",
    says: "lease_invalid",
  },
};

test("every place the ready list can refuse has a row", () => {
  // Two rows of one place (two files, one throw) count once.
  const covered = [
    ...Object.values(ROWS).flatMap((row) => row.covers),
    ...UNREACHED,
  ];
  const inCode = refusalsInTheCode();
  expect([...new Set(covered)].sort()).toEqual([...new Set(inCode)]);
  // A second throw of a known reason needs its own row too.
  for (const reason of new Set(inCode))
    expect(covered.filter((entry) => entry === reason).length).toBeGreaterThan(
      inCode.filter((entry) => entry === reason).length - 1,
    );
});

const GRAPH_FIELDS = [
  "aliases",
  "dependencies",
  "parentId",
  "blockers",
  "claim",
];

for (const [name, row] of Object.entries(ROWS))
  test(`ready refuses and doctor names it: ${name}`, async () => {
    await withStore(row.files, async (run) => {
      const ready = await run("task", "list", "--ready");
      expect(ready.exitCode).not.toBe(0);
      // The reason the row is about, not just any refusal.
      expect(JSON.parse(ready.stderr).message).toEqual(
        typeof row.says === "string"
          ? row.says
          : expect.stringMatching(row.says),
      );
      const doctor = await run("doctor");
      expect(doctor.exitCode).toBe(0);
      const { data } = JSON.parse(doctor.stdout);
      expect(data.healthy).toBe(false);
      const named = data.issues.filter(
        (issue: { id?: string; ids?: string[]; file?: string }) =>
          issue.id === row.names ||
          issue.ids?.includes(row.names) ||
          issue.file?.endsWith(row.names),
      );
      expect(named.length).toBeGreaterThan(0);
      for (const issue of named) expect(typeof issue.file).toBe("string");
      for (const issue of data.issues)
        if (
          GRAPH_FIELDS.includes(issue.field) &&
          issue.code !== "record_unreadable"
        )
          expect(issue.hint ?? "no hint").toContain(REFUSED);
      expect(doctor.stdout).not.toContain(SECRET);
    });
  });

const held = (extra: Mark, other: Mark = {}) =>
  two({ ...badClaim, ...extra }, other);
const beside = (files: Files): Files => ({ ...files, "tasks/T-9.json": "{" });
const opened = [blocker("opened", { reason: "r" })];

/** Something is wrong, and the ready list works all the same. */
const PASSES: Record<string, Files> = {
  "a bad claim on a blocked task": held({ blockers: opened }),
  "a bad claim on a task with a pending gate": held({
    gates: [
      { id: "g", title: "g", blocking: true, state: "pending", evidence: [] },
    ],
    gateEvents: [
      {
        kind: "gate-defined",
        taskId: "T-1",
        eventId: "e1",
        operationId: "o1",
        definition: { id: "g", title: "g", blocking: true },
      },
    ],
  }),
  "a bad claim on a task waiting for another": held({
    dependencies: ["T-2"],
  }),
  "a missing dependency beside a broken file": beside(
    two({ dependencies: ["T-99"] }),
  ),
  "a missing parent beside a broken file": beside(two({ parentId: "T-99" })),
  "a bad claim waiting for a missing task, beside a broken file": beside(
    held({ dependencies: ["T-99"] }),
  ),
};

for (const [name, files] of Object.entries(PASSES))
  test(`no hint says refused where ready works: ${name}`, async () => {
    await withStore(files, async (run) => {
      // Beside a broken file the list is still given, with exit 6.
      const ready = await run("task", "list", "--ready");
      expect(JSON.parse(ready.stdout).kind).toBe("task.list");
      const doctor = await run("doctor");
      const { issues } = JSON.parse(doctor.stdout).data;
      const graph = issues.filter((issue: { field?: string }) =>
        GRAPH_FIELDS.includes(issue.field ?? ""),
      );
      expect(graph.length).toBeGreaterThan(0);
      expect(doctor.stdout).not.toContain(REFUSED);
    });
  });

for (const [name, files] of Object.entries({
  "two different tasks with one id": {
    "tasks/T-1.json": task("T-1", { title: "one" }),
    "completed/T-1.json": task("T-1", { title: "another" }),
  },
  "a broken file whose name a healthy task holds": ROWS[
    "a broken file whose name a healthy task holds"
  ]?.files as Files,
}))
  test(`the hint never advises deleting a task: ${name}`, async () => {
    await withStore(files, async (run) => {
      const { issues } = JSON.parse((await run("doctor")).stdout).data;
      const found = issues.find((issue: { files?: string[] }) => issue.files);
      expect(found.hint).toContain("first run `opum-tasks doctor` again");
      expect(found.hint).toContain("Compare the listed paths yourself");
      expect(found.hint).toContain("do not delete either");
      expect(found.hint).not.toContain("Keep one of these files");
    });
  });

for (const folder of ["completed", "archive/tasks"])
  test(`nothing is called missing when ${folder} can't be opened`, async () => {
    const files = {
      ...two({ dependencies: ["T-99"] }, { parentId: "T-98" }),
      [folder]: "",
    };
    await withStore(files, async (run) => {
      const { issues } = JSON.parse((await run("doctor")).stdout).data;
      expect(issues).toHaveLength(1);
      expect(issues[0].file).toEndWith(folder);
    });
  });

test("a healthy store has no issue", async () => {
  await withStore(two({ dependencies: ["T-2"] }), async (run) => {
    const { data } = JSON.parse((await run("doctor")).stdout);
    expect(data).toMatchObject({ healthy: true, issues: [] });
  });
});

test("each loop once, its ids in order", async () => {
  const files = tasks(
    task("T-1", { dependencies: ["T-3"] }),
    task("T-2", { dependencies: ["T-1"] }),
    task("T-3", { dependencies: ["T-2"] }),
    task("T-4", { dependencies: ["T-5", "T-1"] }),
    task("T-5", { dependencies: ["T-4"] }),
  );
  await withStore(files, async (run) => {
    const { data } = JSON.parse((await run("doctor")).stdout);
    expect(data.issues.map((issue: { ids: string[] }) => issue.ids)).toEqual([
      ["T-1", "T-3", "T-2"],
      ["T-4", "T-5"],
    ]);
  });
});

test("two loops that share a task: every task of the group is named", async () => {
  const files = tasks(
    task("T-1", { dependencies: ["T-2"] }),
    task("T-2", { dependencies: ["T-1", "T-3"] }),
    task("T-3", { dependencies: ["T-2"] }),
  );
  await withStore(files, async (run) => {
    const { data } = JSON.parse((await run("doctor")).stdout);
    expect(data.issues).toMatchObject([
      { code: "dependency_cycle", ids: ["T-1", "T-2"], others: ["T-3"] },
    ]);
    expect(data.issues[0].problem).toEndWith(
      "; 1 more in this group, not in the loop shown: T-3",
    );
  });
});

test("what is not a fault is not reported", async () => {
  const done = { status: "Done" };
  const files: Files = {
    ...tasks(
      task("T-1", { dependencies: ["T-2", "t-3", "old-name"] }),
      task("T-4", { aliases: ["old-name"] }),
      task("T-5", {
        status: "Paused",
        blockers: [blocker("opened", { reason: "r" })],
      }),
      task("T-6", {
        blockers: [
          blocker("opened", { reason: "r" }),
          blocker("cleared", { reason: "r" }),
        ],
      }),
    ),
    "completed/T-2.json": task("T-2", done),
    "archive/tasks/T-3.json": task("T-3", done),
    "drafts/D-1.json": {
      id: "D-1",
      title: "Draft",
      labels: [],
      documentation: [],
    },
  };
  await withStore(files, async (run) => {
    expect((await run("task", "list", "--ready")).exitCode).toBe(0);
    const { data } = JSON.parse((await run("doctor")).stdout);
    expect(data).toMatchObject({ healthy: true, issues: [] });
  });
});

for (const [shape, last] of [
  ["chain", []],
  ["loop", ["T-1"]],
] as const)
  test(`5,000 tasks in a ${shape}`, async () => {
    const files = tasks(
      ...Array.from({ length: 5000 }, (_, at) =>
        task(`T-${at + 1}`, {
          dependencies: at === 4999 ? last : [`T-${at + 2}`],
        }),
      ),
    );
    await withStore(files, async (run) => {
      const started = performance.now();
      const doctor = await run("doctor");
      console.log(
        `doctor, 5,000 in a ${shape}: ${Math.round(performance.now() - started)} ms`,
      );
      expect(doctor.exitCode).toBe(0);
      const { issues } = JSON.parse(doctor.stdout).data;
      expect(issues.map((issue: { code: string }) => issue.code)).toEqual(
        shape === "loop" ? ["dependency_cycle"] : [],
      );
      if (shape === "loop") expect(issues[0].ids).toHaveLength(5000);
      // The ready list must not stop where doctor sees nothing.
      const ready = await run("task", "list", "--ready");
      expect(ready.exitCode === 0).toBe(shape === "chain");
    });
  }, 60_000);

test("settings that are wrong are named, with their value", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk745-project-"));
  const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
  const run = (...argv: string[]) => {
    const done = Bun.spawnSync([process.execPath, main, ...argv], {
      cwd: root,
    });
    return { exitCode: done.exitCode, stdout: done.stdout.toString() };
  };
  const issues = async (settings: string) => {
    await writeFile(
      join(root, ".opum", "tasks", "workspace.toml"),
      `schemaVersion = 1\n${settings}\n`,
    );
    const doctor = run("doctor", "--json");
    expect(doctor.exitCode).toBe(0);
    return JSON.parse(doctor.stdout).data.issues;
  };
  try {
    Bun.spawnSync(["git", "init", "-q", root]);
    expect(run("init", "--name", "p").exitCode).toBe(0);
    const prefix = { code: "task_id_prefix_invalid", id: null };
    const file = ".opum/tasks/workspace.toml";
    expect(await issues('taskIdPrefix = "A-B"')).toMatchObject([
      { ...prefix, file, value: "A-B" },
    ]);
    expect(await issues("taskIdPrefix = 7")).toMatchObject([
      { ...prefix, file, value: "7" },
    ]);
    expect(
      await issues('taskIdPrefix = "https://a:b@example.com"'),
    ).toMatchObject([{ ...prefix, value: null }]);
    expect(await issues('[agents]\nskill_source = "npm"')).toMatchObject([
      { code: "skill_source_invalid", file, value: "npm" },
    ]);
    expect(
      await issues('taskIdPrefix = "AB"\n[agents]\nskill_source = "none"'),
    ).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

import { expect, spyOn, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { commandManifest } from "../src/application/command-contract.ts";
import { GateService } from "../src/application/gates/gates.ts";
import { PlanningService } from "../src/application/planning/planning.ts";
import { QuestionService } from "../src/application/questions/questions.ts";
import { TaskService } from "../src/application/tasks/tasks.ts";
import { runQuest } from "../src/cli/main.ts";
import { QuestTrackerClient } from "../src/contract/tracker/index.ts";
import { taskState } from "../src/domain/tasks/tasks.ts";

/**
 * OTSK-738: the tracker keeps fields it does not know. Loose schemas on every
 * level, gates, criteria and comments, user input, showing, and `draft
 * promote`, and (OTSK-739) the commands that link a milestone or write
 * planning.json.
 *
 * "Extra" is an unknown field holding a value this version has no name for.
 * Test 1 asserts the extra survives every write command and that untouched
 * files are byte-identical; test 2 asserts a secret in an extra never reaches
 * stdout or stderr; tests 3 to 6 and 11 pin the per-place behaviour.
 */

const OPERATOR = ["--actor", "operator-1", "--actor-kind", "human"] as const;

type Run = (argv: readonly string[]) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}>;

async function withStore(
  body: (store: string, run: Run) => Promise<void>,
): Promise<void> {
  const store = await mkdtemp(join(tmpdir(), "otsk738-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = store;
  try {
    await body(store, (argv) => runQuest(argv, false));
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(store, { recursive: true, force: true });
  }
}

function dataDirectory(store: string): string {
  return join(store, ".opum", "tasks");
}

async function writeRecord(
  store: string,
  relativePath: string,
  value: unknown,
): Promise<void> {
  const path = join(dataDirectory(store), relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value)}\n`);
}

/** Every .json file under the store's data directory: relative path -> bytes. */
async function storeFiles(store: string): Promise<Map<string, string>> {
  const root = dataDirectory(store);
  const files = new Map<string, string>();
  const walk = async (directory: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue; // locks and journals
      const path = join(directory, name);
      if ((await lstat(path)).isDirectory()) await walk(path);
      else if (name.endsWith(".json"))
        files.set(path.slice(root.length + 1), await readFile(path, "utf8"));
    }
  };
  await walk(root);
  return files;
}

async function readRecord(
  store: string,
  relativePath: string,
): Promise<unknown> {
  return JSON.parse(
    await readFile(join(dataDirectory(store), relativePath), "utf8"),
  );
}

async function findRecord(
  store: string,
  id: string,
  locations: readonly string[],
): Promise<{ readonly relativePath: string; readonly value: unknown }> {
  const files = await storeFiles(store);
  for (const [relativePath, bytes] of files) {
    if (!locations.some((location) => relativePath.startsWith(`${location}/`)))
      continue;
    const value: unknown = JSON.parse(bytes);
    if (
      value !== null &&
      typeof value === "object" &&
      (value as { id?: unknown }).id === id
    )
      return { relativePath, value };
  }
  throw new Error(`record ${id} not found under ${locations.join(", ")}`);
}

function pathValue(
  value: unknown,
  path: readonly (string | number)[],
): unknown {
  let current = value;
  for (const segment of path)
    current = (current as Record<string | number, unknown>)[segment];
  return current;
}

/**
 * A gate definition event that replays to the seeded gate projection. The
 * blocking flag is per-record: a task that is about to reach a terminal
 * status refuses while a BLOCKING gate is pending, so the completion cases
 * seed a non-blocking gate and keep the gate extra at the same time.
 */
function gateEvent(blocking: boolean, extra?: string) {
  return {
    eventId: "e1",
    operationId: "op-1",
    taskId: "T-1",
    kind: "gate-defined",
    ...(extra === undefined ? {} : { extraEvent: extra }),
    definition: {
      ...(extra === undefined ? {} : { extraDefinition: extra }),
      id: "g1",
      title: "Review",
      blocking,
      separatedFromActorId: "someone-else",
      requiresHumanJudgement: true,
      requiredRole: "reviewer",
    },
  };
}

interface TaskExtras {
  readonly top?: string;
  readonly criteria?: string;
  readonly comment?: string;
  readonly blocker?: string;
  readonly source?: string;
  readonly gate?: string;
  readonly claim?: string;
  readonly resolution?: string;
  readonly uac?: string;
  readonly uacTop?: string;
  readonly uacDod?: string;
  readonly event?: string;
}

/** Names that exist on every plain object, so `in` mistakes them. */
const ODD_NAMES = [
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
] as const;

function own(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Adds every odd name to every object, on every level. */
function withOddNames(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withOddNames);
  if (value === null || typeof value !== "object") return value;
  const result = {};
  for (const [key, entry] of Object.entries(value))
    own(result, key, withOddNames(entry));
  for (const name of ODD_NAMES) own(result, name, `odd-${name}`);
  return result;
}

function expectOddNames(value: unknown, where: string): void {
  expect({
    where,
    values: ODD_NAMES.map(
      (name) =>
        Object.getOwnPropertyDescriptor(value as object, name)
          ?.value as unknown,
    ),
  }).toEqual({ where, values: ODD_NAMES.map((name) => `odd-${name}`) });
}

function extraTask(
  status: string,
  extras: TaskExtras,
  withBlocker: boolean,
  gateBlocking = true,
) {
  const blockers = withBlocker
    ? [
        {
          kind: "opened",
          blockId: "Q-1",
          actorId: "a1",
          at: "2026-01-01T00:00:00.000Z",
          reason: "waiting",
          ...(extras.blocker === undefined
            ? {}
            : { extraBlocker: extras.blocker }),
        },
      ]
    : [];
  return {
    id: "T-1",
    aliases: [],
    title: "Extra subject",
    status,
    acceptanceCriteria: [
      {
        index: 0,
        text: "a",
        checked: false,
        ...(extras.criteria === undefined
          ? {}
          : { extraCriteria: extras.criteria }),
      },
    ],
    definitionOfDone: [],
    plan: [],
    implementationNotes: [],
    comments: [
      {
        id: "c1",
        authorId: "a1",
        body: "body",
        createdAt: "2026-01-01T00:00:00.000Z",
        ...(extras.comment === undefined
          ? {}
          : { extraComment: extras.comment }),
      },
    ],
    labels: [],
    documentation: [],
    dependencies: [],
    blockers,
    gates: [
      {
        id: "g1",
        title: "Review",
        blocking: gateBlocking,
        state: "pending",
        evidence: [],
        ...(extras.gate === undefined ? {} : { extraGate: extras.gate }),
      },
    ],
    gateEvents: [gateEvent(gateBlocking, extras.event)],
    ...(extras.source === undefined
      ? {}
      : {
          source: {
            system: "backlog",
            reference: "src-1",
            extraSource: extras.source,
          },
        }),
    ...(extras.claim === undefined
      ? {}
      : {
          claim: {
            holderId: "h1",
            leaseGeneration: "g1",
            expiresAt: "2026-01-02T00:00:00.000Z",
            extraClaim: extras.claim,
          },
        }),
    ...(extras.resolution === undefined
      ? {}
      : {
          resolution: {
            kind: "duplicate",
            survivor: "T-2",
            extraResolution: extras.resolution,
          },
        }),
    ...(extras.uac === undefined
      ? {}
      : {
          unresolvedAtCompletion: {
            acceptanceCriteria: [{ index: 0, text: "a", extraUac: extras.uac }],
            definitionOfDone: [
              { index: 0, text: "d", extraUacDod: extras.uacDod },
            ],
            extraUacTop: extras.uacTop,
          },
        }),
    ...(extras.top === undefined ? {} : { extraTop: extras.top }),
  };
}

const NEIGHBOUR_TASK = {
  id: "T-2",
  aliases: [],
  title: "Neighbour",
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
};

const EXTRA_DRAFT = {
  id: "D-1",
  title: "Extra draft",
  labels: [],
  documentation: [],
  source: {
    system: "backlog",
    reference: "d1",
    extraDraftSource: "draft-source-extra-1",
  },
  extraTop: "draft-top-extra-1",
};

const OPEN_QUESTION = {
  id: "Q-1",
  title: "Open question",
  options: [
    {
      key: "A",
      label: "Yes",
      description: "ship",
      extraOption: "option-extra-1",
    },
    { key: "B", label: "No", description: "wait" },
  ],
  recommended: "A",
  status: "open",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  extraTop: "question-top-extra-1",
};

const ANSWERED_QUESTION = {
  id: "Q-2",
  title: "Answered question",
  options: [
    { key: "A", label: "Yes", description: "ship" },
    { key: "B", label: "No", description: "wait" },
  ],
  recommended: "A",
  status: "answered",
  answer: {
    choice: "A",
    answeredAt: "2026-01-01T00:00:00.000Z",
    actor: "operator-1",
    extraAnswer: "answer-extra-1",
  },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const WITHDRAWN_QUESTION = {
  id: "Q-3",
  title: "Withdrawn question",
  options: [
    { key: "A", label: "Yes", description: "ship" },
    { key: "B", label: "No", description: "wait" },
  ],
  recommended: "A",
  status: "withdrawn",
  withdrawal: {
    reason: "no longer needed",
    by: "operator-1",
    at: "2026-01-01T00:00:00.000Z",
    extraWithdrawal: "withdrawal-extra-1",
  },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function planningDocument() {
  return {
    planningTop: "planning-top-extra-1",
    milestones: [
      {
        id: "M-1",
        title: "Extra milestone",
        status: "open",
        taskIds: [],
        extraMilestone: "milestone-extra-1",
      },
    ],
    decisions: [
      {
        id: "DEC-1",
        title: "Extra decision",
        outcome: "Undecided",
        status: "proposed",
        extraDecision: "decision-extra-1",
      },
    ],
  };
}

async function seedRecordStore(
  store: string,
  taskStatus: string,
): Promise<void> {
  await writeRecord(store, "tasks/T-1.json", extraTask(taskStatus, {}, false));
  await writeRecord(store, "tasks/T-2.json", NEIGHBOUR_TASK);
  await writeRecord(store, "drafts/D-1.json", withOddNames(EXTRA_DRAFT));
  await writeRecord(store, "questions/Q-1.json", withOddNames(OPEN_QUESTION));
  await writeRecord(store, "questions/Q-2.json", ANSWERED_QUESTION);
  await writeRecord(store, "questions/Q-3.json", WITHDRAWN_QUESTION);
  await writeRecord(store, "planning.json", planningDocument());
}

/** Where each seeded extra lives on the written T-1 record. */
const EXTRA_PATHS: Readonly<
  Record<keyof TaskExtras, readonly (string | number)[]>
> = {
  top: ["extraTop"],
  criteria: ["acceptanceCriteria", 0, "extraCriteria"],
  comment: ["comments", 0, "extraComment"],
  blocker: ["blockers", 0, "extraBlocker"],
  source: ["source", "extraSource"],
  gate: ["gates", 0, "extraGate"],
  claim: ["claim", "extraClaim"],
  resolution: ["resolution", "extraResolution"],
  uac: ["unresolvedAtCompletion", "acceptanceCriteria", 0, "extraUac"],
  uacTop: ["unresolvedAtCompletion", "extraUacTop"],
  uacDod: ["unresolvedAtCompletion", "definitionOfDone", 0, "extraUacDod"],
  event: ["gateEvents", 0, "extraEvent"],
};

const EXTRA_VALUES: Record<keyof TaskExtras, string> = {
  top: "top-extra-1",
  criteria: "criteria-extra-1",
  comment: "comment-extra-1",
  blocker: "blocker-extra-1",
  source: "source-extra-1",
  gate: "gate-extra-1",
  claim: "claim-extra-1",
  resolution: "resolution-extra-1",
  uac: "uac-extra-1",
  uacTop: "uac-top-extra-1",
  uacDod: "uac-dod-extra-1",
  event: "event-extra-1",
};

const TASK_LOCATION_DIRS = ["tasks", "completed", "archive/tasks"];

async function assertFileIdentity(
  before: Map<string, string>,
  after: Map<string, string>,
  except: readonly string[],
): Promise<void> {
  for (const [relativePath, bytes] of before) {
    if (except.includes(relativePath)) continue;
    expect({
      relativePath,
      bytes: after.get(relativePath),
    }).toEqual({ relativePath, bytes });
  }
}

/**
 * OTSK-738 test 1: every manifest write command keeps the seeded extras on
 * the record it writes and leaves every untouched file byte-identical.
 */
test("test 1: every manifest write command keeps unknown fields on disk", async () => {
  // The write guard's own exemptions: these mutate nothing in the tracker
  // store (its doc comment states why for each).
  const NON_RECORD_WRITERS = new Set([
    "init",
    "init --reconfigure",
    "agents",
    "migrate",
  ]);

  interface TaskWriteCase {
    readonly name: string;
    readonly status: string;
    readonly withBlocker: boolean;
    /** Seeded with a non-blocking gate, so a terminal transition is allowed. */
    readonly gateBlocking?: boolean;
    readonly argv: (
      store: string,
    ) => readonly string[] | Promise<readonly string[]>;
    /** Seeded extras that must survive on T-1 after the command. */
    readonly surviving: readonly (keyof TaskExtras)[];
    /** Paths the command may change; everything else must be byte-identical. */
    readonly touched: readonly string[];
  }

  const standardExtras = [
    "top",
    "criteria",
    "comment",
    "source",
    "gate",
    "claim",
    "resolution",
    "uac",
    "uacTop",
    "uacDod",
    "event",
  ] as const;

  const taskCases: readonly TaskWriteCase[] = [
    {
      name: "task edit",
      status: "In Progress",
      withBlocker: false,
      argv: () => ["task", "edit", "T-1", "--summary", "edited", ...OPERATOR],
      surviving: standardExtras,
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
    {
      name: "task edit-batch",
      status: "In Progress",
      withBlocker: false,
      argv: async (store) => {
        await writeFile(
          join(store, "ops.jsonl"),
          `${JSON.stringify({
            reference: "T-1",
            operationId: "op-1",
            patch: { summary: "batch edited" },
          })}\n`,
        );
        return [
          "task",
          "edit-batch",
          "--file",
          join(store, "ops.jsonl"),
          ...OPERATOR,
        ];
      },
      surviving: standardExtras,
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
    {
      name: "task pause",
      status: "In Progress",
      withBlocker: false,
      argv: () => ["task", "pause", "T-1", ...OPERATOR],
      surviving: standardExtras,
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
    {
      name: "task start",
      status: "Paused",
      withBlocker: false,
      argv: () => ["task", "start", "T-1", ...OPERATOR],
      surviving: standardExtras,
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
    {
      name: "task complete",
      status: "In Progress",
      withBlocker: false,
      gateBlocking: false,
      argv: () => ["task", "complete", "T-1", ...OPERATOR],
      // The completion replaces unresolvedAtCompletion (section 1 says so).
      surviving: standardExtras.filter((key) => !key.startsWith("uac")),
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
    {
      name: "task archive",
      status: "In Progress",
      withBlocker: false,
      argv: () => ["task", "archive", "T-1", ...OPERATOR],
      surviving: standardExtras,
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
    {
      name: "task demote",
      status: "In Progress",
      withBlocker: false,
      argv: () => ["task", "demote", "T-1", "--to", "To Do", ...OPERATOR],
      // Demote clears the claim (section 1 says so).
      surviving: standardExtras.filter((key) => key !== "claim"),
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
    {
      name: "task close",
      status: "In Progress",
      withBlocker: false,
      argv: () => [
        "task",
        "close",
        "T-1",
        "--resolution",
        "duplicate",
        "--survivor",
        "T-2",
        ...OPERATOR,
      ],
      // Closing replaces the resolution (section 1 says so).
      surviving: standardExtras.filter((key) => key !== "resolution"),
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
    {
      name: "task block",
      status: "In Progress",
      withBlocker: false,
      argv: () => [
        "task",
        "block",
        "T-1",
        "--question",
        "Q-1",
        "--reason",
        "waiting",
        ...OPERATOR,
      ],
      surviving: standardExtras,
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
    {
      name: "task unblock",
      status: "In Progress",
      withBlocker: true,
      argv: () => [
        "task",
        "unblock",
        "T-1",
        "--question",
        "Q-1",
        "--reason",
        "clear",
        ...OPERATOR,
      ],
      surviving: [...standardExtras, "blocker"],
      touched: [
        "tasks/T-1.json",
        "completed/T-1.json",
        "archive/tasks/T-1.json",
      ],
    },
  ];

  const testedNames = new Set<string>();
  for (const taskCase of taskCases) {
    testedNames.add(taskCase.name);
    await withStore(async (store, run) => {
      const seededTask = withOddNames(
        extraTask(
          taskCase.status,
          EXTRA_VALUES,
          taskCase.withBlocker,
          taskCase.gateBlocking,
        ),
      );
      await writeRecord(store, "tasks/T-1.json", seededTask);
      await writeRecord(store, "tasks/T-2.json", NEIGHBOUR_TASK);
      await writeRecord(store, "drafts/D-1.json", EXTRA_DRAFT);
      await writeRecord(store, "questions/Q-1.json", OPEN_QUESTION);
      await writeRecord(store, "questions/Q-2.json", ANSWERED_QUESTION);
      await writeRecord(store, "questions/Q-3.json", WITHDRAWN_QUESTION);
      await writeRecord(store, "planning.json", planningDocument());
      const before = await storeFiles(store);
      const result = await run([...(await taskCase.argv(store)), "--json"]);
      expect({ command: taskCase.name, exitCode: result.exitCode }).toEqual({
        command: taskCase.name,
        exitCode: 0,
      });
      const after = await storeFiles(store);
      await assertFileIdentity(before, after, taskCase.touched);
      const record = await findRecord(store, "T-1", TASK_LOCATION_DIRS);
      for (const key of taskCase.surviving) {
        expect({
          command: taskCase.name,
          extra: key,
          value: pathValue(record.value, EXTRA_PATHS[key]),
        }).toEqual({
          command: taskCase.name,
          extra: key,
          value: EXTRA_VALUES[key],
        });
        expectOddNames(
          pathValue(record.value, EXTRA_PATHS[key].slice(0, -1)),
          `${taskCase.name} ${key}`,
        );
      }
    });
  }

  // Create-shaped commands: the new record exists, every existing file
  // byte-identical, and the created record carries what the command wrote.
  await withStore(async (store, run) => {
    await seedRecordStore(store, "In Progress");
    const before = await storeFiles(store);
    const created = await run([
      "task",
      "create",
      "Created subject",
      "--id",
      "T-3",
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: created.exitCode }).toEqual({ exitCode: 0 });
    testedNames.add("task create");
    await assertFileIdentity(before, await storeFiles(store), [
      "tasks/T-3.json",
    ]);
  });

  await withStore(async (store, run) => {
    await seedRecordStore(store, "In Progress");
    const before = await storeFiles(store);
    const created = await run([
      "draft",
      "create",
      "New draft",
      "--id",
      "D-2",
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: created.exitCode }).toEqual({ exitCode: 0 });
    testedNames.add("draft create");
    await assertFileIdentity(before, await storeFiles(store), [
      "drafts/D-2.json",
    ]);
  });

  await withStore(async (store, run) => {
    await seedRecordStore(store, "In Progress");
    const before = await storeFiles(store);
    const asked = await run([
      "question",
      "ask",
      "--id",
      "Q-4",
      "--title",
      "New question",
      "--option",
      "A=Yes:x",
      "--option",
      "B=No:y",
      "--recommend",
      "A",
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: asked.exitCode }).toEqual({ exitCode: 0 });
    testedNames.add("question ask");
    await assertFileIdentity(before, await storeFiles(store), [
      "questions/Q-4.json",
    ]);
  });

  // draft archive: the draft moves and keeps its extras; nothing else moves.
  await withStore(async (store, run) => {
    await seedRecordStore(store, "In Progress");
    const before = await storeFiles(store);
    const archived = await run([
      "draft",
      "archive",
      "D-1",
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: archived.exitCode }).toEqual({ exitCode: 0 });
    testedNames.add("draft archive");
    await assertFileIdentity(before, await storeFiles(store), [
      "drafts/D-1.json",
      "archive/drafts/D-1.json",
    ]);
    const moved = await readRecord(store, "archive/drafts/D-1.json");
    expectOddNames(moved, "draft archive");
    expectOddNames(pathValue(moved, ["source"]), "draft archive source");
    expect(pathValue(moved, ["extraTop"])).toBe("draft-top-extra-1");
    expect(pathValue(moved, ["source", "extraDraftSource"])).toBe(
      "draft-source-extra-1",
    );
  });

  // draft edit, then archive and restore: the extras stay through all three.
  await withStore(async (store, run) => {
    await seedRecordStore(store, "In Progress");
    const before = await storeFiles(store);
    for (const argv of [
      ["draft", "edit", "D-1", "--title", "Edited"],
      ["draft", "archive", "D-1"],
      ["draft", "restore", "D-1"],
    ])
      expect((await run([...argv, ...OPERATOR])).exitCode).toBe(0);
    testedNames.add("draft edit");
    testedNames.add("draft restore");
    await assertFileIdentity(before, await storeFiles(store), [
      "drafts/D-1.json",
    ]);
    const kept = await readRecord(store, "drafts/D-1.json");
    expectOddNames(kept, "draft restore");
    expectOddNames(pathValue(kept, ["source"]), "draft restore source");
    expect(pathValue(kept, ["extraTop"])).toBe("draft-top-extra-1");
    expect(pathValue(kept, ["source", "extraDraftSource"])).toBe(
      "draft-source-extra-1",
    );
  });

  // draft promote: fields neither schema knows land on the new task.
  await withStore(async (store, run) => {
    await seedRecordStore(store, "In Progress");
    const before = await storeFiles(store);
    const promoted = await run([
      "draft",
      "promote",
      "D-1",
      "--task-id",
      "T-3",
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: promoted.exitCode }).toEqual({ exitCode: 0 });
    testedNames.add("draft promote");
    await assertFileIdentity(before, await storeFiles(store), [
      "drafts/D-1.json",
      "tasks/T-3.json",
    ]);
    const task = await readRecord(store, "tasks/T-3.json");
    expectOddNames(task, "draft promote");
    expectOddNames(pathValue(task, ["source"]), "draft promote source");
    expect(pathValue(task, ["extraTop"])).toBe("draft-top-extra-1");
    expect(pathValue(task, ["source", "extraDraftSource"])).toBe(
      "draft-source-extra-1",
    );
  });

  // question answer / withdraw: the record keeps its other extras.
  for (const action of ["answer", "withdraw"] as const) {
    await withStore(async (store, run) => {
      await seedRecordStore(store, "In Progress");
      const before = await storeFiles(store);
      const extra =
        action === "answer"
          ? ["--choice", "A"]
          : ["--reason", "no longer needed"];
      const result = await run([
        "question",
        action,
        "Q-1",
        ...extra,
        ...OPERATOR,
        "--json",
      ]);
      const check = {
        command: `question ${action}`,
        exitCode: result.exitCode,
      };
      expect(check).toEqual({
        command: `question ${action}`,
        exitCode: 0,
      });
      testedNames.add(`question ${action}`);
      await assertFileIdentity(before, await storeFiles(store), [
        "questions/Q-1.json",
      ]);
      const question = await readRecord(store, "questions/Q-1.json");
      expectOddNames(question, `question ${action}`);
      expectOddNames(
        pathValue(question, ["options", 0]),
        `question ${action} option`,
      );
      expect(pathValue(question, ["extraTop"])).toBe("question-top-extra-1");
      expect(pathValue(question, ["options", 0, "extraOption"])).toBe(
        "option-extra-1",
      );
    });
  }

  // `question view` is the read for a seeded answer and withdrawal.
  await withStore(async (store, run) => {
    await seedRecordStore(store, "In Progress");
    const answered = await run(["question", "view", "Q-2", "--json"]);
    expect({ exitCode: answered.exitCode }).toEqual({ exitCode: 0 });
    expect(
      pathValue(JSON.parse(answered.stdout).data, ["answer", "extraAnswer"]),
    ).toBe("answer-extra-1");
    const withdrawn = await run(["question", "view", "Q-3", "--json"]);
    expect({ exitCode: withdrawn.exitCode }).toEqual({ exitCode: 0 });
    expect(
      pathValue(JSON.parse(withdrawn.stdout).data, [
        "withdrawal",
        "extraWithdrawal",
      ]),
    ).toBe("withdrawal-extra-1");
  });

  // Commands that write planning.json, and the task commands that link a
  // milestone (OTSK-739).
  const closedMilestone = {
    id: "M-9",
    title: "Closed milestone",
    status: "closed",
    taskIds: [],
    extraClosed: "closed-extra-1",
  };
  const planningCases: readonly {
    readonly name: string;
    readonly argv: readonly string[];
    /** Entry ids the command changes, adds or removes. */
    readonly changes: readonly string[];
    /** Files besides planning.json the command may change. */
    readonly touched?: readonly string[];
  }[] = [
    {
      name: "milestone create",
      argv: ["milestone", "create", "New", "--id", "M-2"],
      changes: ["M-2"],
    },
    {
      name: "milestone edit",
      argv: ["milestone", "edit", "M-1", "--title", "Edited"],
      changes: ["M-1"],
    },
    {
      name: "milestone archive",
      argv: ["milestone", "archive", "M-1"],
      changes: ["M-1"],
    },
    {
      name: "milestone delete",
      argv: ["milestone", "delete", "M-1"],
      changes: ["M-1"],
    },
    {
      name: "decision create",
      argv: [
        "decision",
        "create",
        "New",
        "--id",
        "DEC-2",
        "--outcome",
        "Undecided",
      ],
      changes: ["DEC-2"],
    },
    {
      name: "decision edit",
      argv: ["decision", "edit", "DEC-1", "--title", "Edited"],
      changes: ["DEC-1"],
    },
    {
      name: "decision delete",
      argv: ["decision", "delete", "DEC-1"],
      changes: ["DEC-1"],
    },
    { name: "cleanup", argv: ["cleanup", "--confirm"], changes: ["M-9"] },
    {
      name: "task create",
      argv: ["task", "create", "Linked", "--id", "T-3", "--milestone", "M-1"],
      changes: ["M-1"],
      touched: ["tasks/T-3.json"],
    },
    {
      name: "task edit",
      argv: ["task", "edit", "T-1", "--milestone", "M-1"],
      changes: ["M-1"],
      touched: ["tasks/T-1.json"],
    },
  ];
  const entriesOf = (document: unknown) =>
    ["milestones", "decisions"].flatMap(
      (key) => pathValue(document, [key]) as { readonly id: string }[],
    );
  /** Unchanged entries and top keys are equal; changed ones keep extras. */
  const expectPlanningKept = (
    command: string,
    before: unknown,
    after: unknown,
    changes: readonly string[],
  ) => {
    expect(pathValue(after, ["planningTop"])).toBe("planning-top-extra-1");
    for (const entry of entriesOf(before)) {
      const kept = entriesOf(after).find((other) => other.id === entry.id);
      if (!changes.includes(entry.id)) {
        expect({ command, entry: kept }).toEqual({ command, entry });
        continue;
      }
      // Only a delete or a cleanup may take a changed entry away.
      if (!/ delete$|^cleanup$/u.test(command))
        expect({ command, id: entry.id, there: kept !== undefined }).toEqual({
          command,
          id: entry.id,
          there: true,
        });
      if (!kept) continue;
      const extras = Object.entries(entry).filter(([name]) =>
        name.startsWith("extra"),
      );
      expect({ command, kept }).toEqual({
        command,
        kept: expect.objectContaining(Object.fromEntries(extras)),
      });
    }
  };
  for (const planningCase of planningCases) {
    testedNames.add(planningCase.name);
    await withStore(async (store, run) => {
      await seedRecordStore(store, "In Progress");
      await writeRecord(
        store,
        "tasks/T-1.json",
        extraTask("In Progress", EXTRA_VALUES, false),
      );
      const seeded = planningDocument();
      seeded.milestones.push(closedMilestone as never);
      await writeRecord(store, "planning.json", seeded);
      const before = await storeFiles(store);
      const result = await run([...planningCase.argv, ...OPERATOR, "--json"]);
      expect({
        command: planningCase.name,
        stderr: result.stderr,
        exitCode: result.exitCode,
      }).toEqual({ command: planningCase.name, stderr: "", exitCode: 0 });
      await assertFileIdentity(before, await storeFiles(store), [
        "planning.json",
        ...(planningCase.touched ?? []),
      ]);
      const after = await readRecord(store, "planning.json");
      expectPlanningKept(
        planningCase.name,
        seeded,
        after,
        planningCase.changes,
      );
      if (planningCase.name === "task edit") {
        const written = await readRecord(store, "tasks/T-1.json");
        expect(pathValue(written, ["extraTop"])).toBe(EXTRA_VALUES.top);
      }
    });
  }

  // migration backlog apply and rollback, reusing the milestone with extras.
  await withStore(async (store, run) => {
    Bun.spawnSync(["git", "init", "-q", store]);
    await seedRecordStore(store, "In Progress");
    const source = join(store, "source");
    await mkdir(join(source, "backlog", "tasks"), { recursive: true });
    await writeFile(
      join(source, "backlog", "tasks", "OLD-1.md"),
      "---\nid: OLD-1\ntitle: imported\nstatus: To Do\nmilestone: Extra milestone\n---\n\nText.\n",
    );
    const argv = ["migration", "backlog"];
    const preview = await run([
      ...argv,
      "preview",
      "--source",
      source,
      "--json",
    ]);
    expect(preview.stderr).toBe("");
    const digest = (JSON.parse(preview.stdout).data as { digest: string })
      .digest;
    for (const step of ["apply", "rollback"] as const) {
      const seeded = await readRecord(store, "planning.json");
      const before = await storeFiles(store);
      const result = await run([
        ...argv,
        step,
        ...(step === "apply" ? ["--source", source] : []),
        "--digest",
        digest,
        ...OPERATOR,
        "--json",
      ]);
      expect({
        step,
        stderr: result.stderr,
        exitCode: result.exitCode,
      }).toEqual({ step, stderr: "", exitCode: 0 });
      testedNames.add(`migration backlog ${step}`);
      const after = await storeFiles(store);
      // The records that existed before the import keep their bytes.
      await assertFileIdentity(
        new Map(
          [...before].filter(([path]) =>
            /^(tasks\/T-[12]|drafts\/|questions\/)/u.test(path),
          ),
        ),
        after,
        [],
      );
      expectPlanningKept(
        step,
        seeded,
        await readRecord(store, "planning.json"),
        ["M-1"],
      );
    }
  });

  // The red turn: a mutating manifest command that is not tested here fails.
  for (const entry of commandManifest.commands) {
    if (!entry.mutates || NON_RECORD_WRITERS.has(entry.name)) continue;
    expect({
      command: entry.name,
      covered: testedNames.has(entry.name),
    }).toEqual({ command: entry.name, covered: true });
  }
}, 60_000);

/** The one name that is not kept: it goes without changing any prototype. */
test("a record with a __proto__ key is read and written without it", async () => {
  await withStore(async (store, run) => {
    const path = join(dataDirectory(store), "tasks", "T-1.json");
    await mkdir(dirname(path), { recursive: true });
    // JSON text, so that the name is an own key of every object in the record.
    const text = JSON.stringify(
      extraTask("In Progress", { source: "kept" }, true),
    ).replaceAll("{", '{"__proto__":{"polluted":"yes"},');
    await writeFile(path, `${text}\n`);

    for (const argv of [
      ["task", "view", "T-1", "--json"],
      ["task", "edit", "T-1", "--summary", "edited", ...OPERATOR, "--json"],
    ]) {
      const result = await run(argv);
      expect({ exitCode: result.exitCode }).toEqual({ exitCode: 0 });
      const { gateEvents: events, ...shown } = JSON.parse(result.stdout)
        .data as Record<string, unknown>;
      expect(JSON.stringify(shown)).not.toContain("__proto__");
      // The shown copy is rebuilt name by name, and must not set a prototype.
      expect(Object.hasOwn(pathValue(events, [0]) as object, "__proto__")).toBe(
        true,
      );
    }
    const record = JSON.parse(await readFile(path, "utf8")) as Record<
      string,
      unknown
    >;
    // Gate events are not checked inside, so theirs stays, as an own key.
    const { gateEvents, ...checked } = record;
    expect(JSON.stringify(checked)).not.toContain("__proto__");
    const event = pathValue(gateEvents, [0]) as object;
    expect(Object.hasOwn(event, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(event)).toBe(Object.prototype);
    expect(pathValue(record, ["title"])).toBe("Extra subject");
    expect(pathValue(record, ["summary"])).toBe("edited");
    expect(pathValue(record, ["acceptanceCriteria", 0, "text"])).toBe("a");
    expect(pathValue(record, ["comments", 0, "body"])).toBe("body");
    expect(pathValue(record, ["source", "extraSource"])).toBe("kept");
    expect("polluted" in {}).toBe(false);
  });
});

const SECRET = "https://user:secret@host.example/x";
const secretExtras: TaskExtras = {
  top: SECRET,
  criteria: SECRET,
  comment: SECRET,
  blocker: SECRET,
  source: SECRET,
  gate: SECRET,
  claim: SECRET,
  resolution: SECRET,
  uac: SECRET,
  uacTop: SECRET,
  uacDod: SECRET,
  event: SECRET,
};

/** Every record kind, with a secret in an unknown field of each. */
async function seedSecretStore(
  store: string,
  taskStatus = "In Progress",
  withBlocker = true,
): Promise<void> {
  await writeRecord(
    store,
    "tasks/T-1.json",
    // Non-blocking gate: `task complete` must be allowed to run.
    extraTask(taskStatus, secretExtras, withBlocker, false),
  );
  await writeRecord(store, "tasks/T-2.json", NEIGHBOUR_TASK);
  await writeRecord(store, "drafts/D-1.json", {
    id: "D-1",
    title: "Extra draft",
    labels: [],
    documentation: [],
    source: { system: "backlog", reference: "d1", extraDraftSource: SECRET },
    extraTop: SECRET,
  });
  await writeRecord(store, "questions/Q-1.json", {
    ...OPEN_QUESTION,
    extraTop: SECRET,
    options: [
      { key: "A", label: "Yes", description: "ship", extraOption: SECRET },
      { key: "B", label: "No", description: "wait" },
    ],
  });
  await writeRecord(store, "questions/Q-2.json", {
    ...ANSWERED_QUESTION,
    answer: { ...ANSWERED_QUESTION.answer, extraAnswer: SECRET },
  });
  await writeRecord(store, "questions/Q-3.json", {
    ...WITHDRAWN_QUESTION,
    withdrawal: { ...WITHDRAWN_QUESTION.withdrawal, extraWithdrawal: SECRET },
  });
  await writeRecord(store, "planning.json", {
    milestones: [
      {
        id: "M-1",
        title: "Extra milestone",
        status: "open",
        taskIds: [],
        extraMilestone: SECRET,
      },
    ],
    decisions: [
      {
        id: "DEC-1",
        title: "Extra decision",
        outcome: "Undecided",
        status: "proposed",
        extraDecision: SECRET,
      },
    ],
  });
}

/**
 * A new record holds typed values only, so these stand in for a service that
 * hands the CLI a record with an unknown field: what a create command prints
 * must be cleaned like any other record.
 */
function stubCreates(): () => void {
  const extra = { extraTop: SECRET };
  const { create, createDraft } = TaskService.prototype;
  const { createMilestone, createDecision } = PlanningService.prototype;
  const { ask } = QuestionService.prototype;
  const spies = [
    spyOn(TaskService.prototype, "create").mockImplementation(async function (
      this: TaskService,
      ...args
    ) {
      const result = await create.apply(this, args);
      return result.kind === "success"
        ? { ...result, task: { ...result.task, ...extra } }
        : result;
    }),
    spyOn(TaskService.prototype, "createDraft").mockImplementation(
      async function (this: TaskService, ...args) {
        const result = await createDraft.apply(this, args);
        return result.kind === "success"
          ? { ...result, draft: { ...result.draft, ...extra } }
          : result;
      },
    ),
    spyOn(PlanningService.prototype, "createMilestone").mockImplementation(
      async function (this: PlanningService, ...args) {
        const result = await createMilestone.apply(this, args);
        return { ...result, record: { ...result.record, ...extra } };
      },
    ),
    spyOn(PlanningService.prototype, "createDecision").mockImplementation(
      async function (this: PlanningService, ...args) {
        const result = await createDecision.apply(this, args);
        return { ...result, record: { ...result.record, ...extra } };
      },
    ),
    spyOn(QuestionService.prototype, "ask").mockImplementation(async function (
      this: QuestionService,
      ...args
    ) {
      return { ...(await ask.apply(this, args)), ...extra };
    }),
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

/** OTSK-738 test 2: every writing command that prints a record cleans it. */
test("test 2: every writing command cleans the record it prints", async () => {
  // Every command that writes is either run below or excused here, with why.
  const PRINTS_NO_RECORD: Readonly<Record<string, string>> = {
    init: "sets up a workspace and prints what it set up",
    "init --reconfigure": "prints the workspace configuration",
    agents: "writes instruction files",
    migrate: "moves the data directory and prints paths",
    cleanup: "prints record ids or a store revision",
    "migration backlog apply": "prints an import receipt: ids and digests",
    "migration backlog rollback": "prints an import receipt: ids and digests",
  };
  interface Write {
    readonly argv: readonly string[];
    readonly status?: string;
    readonly withBlocker?: boolean;
  }
  const WRITES: Readonly<Record<string, Write>> = {
    "task create": { argv: ["task", "create", "New", "--id", "T-3"] },
    "task edit": { argv: ["task", "edit", "T-1", "--summary", "edited"] },
    "task edit-batch": { argv: ["task", "edit-batch", "--file", "ops.jsonl"] },
    "task pause": { argv: ["task", "pause", "T-1"] },
    "task start": { argv: ["task", "start", "T-1"], status: "Paused" },
    "task complete": { argv: ["task", "complete", "T-1"] },
    "task archive": { argv: ["task", "archive", "T-1"] },
    "task demote": { argv: ["task", "demote", "T-1", "--to", "To Do"] },
    "task close": {
      argv: [
        ...["task", "close", "T-1", "--resolution", "duplicate"],
        ...["--survivor", "T-2"],
      ],
    },
    "task block": {
      argv: ["task", "block", "T-1", "--question", "Q-1", "--reason", "w"],
      withBlocker: false,
    },
    "task unblock": {
      argv: ["task", "unblock", "T-1", "--question", "Q-1", "--reason", "c"],
    },
    "draft create": { argv: ["draft", "create", "New", "--id", "D-2"] },
    "draft promote": {
      argv: ["draft", "promote", "D-1", "--task-id", "T-3"],
    },
    "draft edit": { argv: ["draft", "edit", "D-1", "--title", "Edited"] },
    "draft archive": { argv: ["draft", "archive", "D-1"] },
    "draft restore": { argv: ["draft", "restore", "D-1"] },
    "milestone create": {
      argv: ["milestone", "create", "New", "--id", "M-2"],
    },
    "milestone edit": {
      argv: ["milestone", "edit", "M-1", "--title", "Edited"],
    },
    "milestone delete": { argv: ["milestone", "delete", "M-1"] },
    "milestone archive": { argv: ["milestone", "archive", "M-1"] },
    "decision create": {
      argv: ["decision", "create", "New", "--id", "DEC-2"],
    },
    "decision edit": {
      argv: ["decision", "edit", "DEC-1", "--title", "Edited"],
    },
    "decision delete": { argv: ["decision", "delete", "DEC-1"] },
    "question ask": {
      argv: [
        ...["question", "ask", "--id", "Q-4", "--title", "New"],
        ...["--option", "A=Yes:x", "--option", "B=No:y", "--recommend", "A"],
      ],
    },
    "question answer": { argv: ["question", "answer", "Q-1", "--choice", "A"] },
    "question withdraw": {
      argv: ["question", "withdraw", "Q-1", "--reason", "moot"],
    },
  };
  expect(
    commandManifest.commands
      .filter((entry) => entry.mutates)
      .map((entry) => entry.name as string)
      .sort(),
  ).toEqual([...Object.keys(WRITES), ...Object.keys(PRINTS_NO_RECORD)].sort());

  const restore = stubCreates();
  try {
    for (const [command, write] of Object.entries(WRITES)) {
      await withStore(async (store, run) => {
        await seedSecretStore(store, write.status, write.withBlocker);
        // Only an archived idea can be restored.
        if (command === "draft restore")
          expect(
            (await run(["draft", "archive", "D-1", ...OPERATOR])).exitCode,
          ).toBe(0);
        const operations = join(store, "ops.jsonl");
        await writeFile(
          operations,
          `${JSON.stringify({
            reference: "T-1",
            operationId: "op-1",
            patch: { summary: "batch" },
          })}\n`,
        );
        const argv = write.argv.map((word) =>
          word === "ops.jsonl" ? operations : word,
        );
        const result = await run([...argv, ...OPERATOR, "--json"]);
        // `shown` is the positive control: the cleaned value was printed.
        expect({
          command,
          exitCode: result.exitCode,
          shown: result.stdout.includes("https://host.example/x"),
          leaked: `${result.stdout}${result.stderr}`.includes("secret"),
        }).toEqual({ command, exitCode: 0, shown: true, leaked: false });
      });
    }
  } finally {
    restore();
  }
}, 60_000);

/** OTSK-738 test 2: a secret in an unknown field never reaches a show. */
test("test 2: every command that shows a record cleans unknown fields", async () => {
  // Every command that reads is either run below or excused here, with why.
  const NO_RECORD_FIELDS: Readonly<Record<string, string>> = {
    manifest: "prints the command registry",
    version: "prints the version",
    help: "prints help text",
    instructions: "prints a guide",
    "instructions --list": "prints the guide index",
    "instructions <guide>": "prints a guide",
    completion: "prints a shell script",
    "migration backlog preview": "reads Backlog.md files; names ids only",
    "migration backlog status": "prints an import receipt",
    "task status-flow": "prints the configured statuses",
    "task binding": "answers another program with ids and claim facts",
    "task list --across-refs":
      "needs a remote; builds entries from known fields",
    browser: "starts a server that serves overview and board only",
  };
  const SHOWS: Readonly<Record<string, readonly (readonly string[])[]>> = {
    "task list": [
      ["task", "list"],
      ["task", "list", "--json"],
      ["task", "list", "--fields", "id,title"],
    ],
    "task view": [
      ["task", "view", "T-1"],
      ["task", "view", "T-1", "--json"],
      ["task", "view", "T-1", "--fields", "id,title,summary"],
      ["task", "view", "T-1", "--ref", "HEAD", "--json"],
    ],
    search: [["search", "Extra"]],
    "search --all": [
      ["search", "Extra", "--all"],
      ["search", "Extra", "--all", "--json"],
    ],
    "draft list": [
      ["draft", "list"],
      ["draft", "list", "--json"],
    ],
    "draft view": [
      ["draft", "view", "D-1"],
      ["draft", "view", "D-1", "--json"],
    ],
    "milestone list": [["milestone", "list", "--json"]],
    "milestone view": [["milestone", "view", "M-1", "--json"]],
    "decision list": [["decision", "list", "--json"]],
    "decision view": [["decision", "view", "DEC-1", "--json"]],
    "question list": [["question", "list", "--json"]],
    "question view": [
      ["question", "view", "Q-1", "--json"],
      ["question", "view", "Q-2", "--json"],
      ["question", "view", "Q-3", "--json"],
    ],
    overview: [["overview"], ["overview", "--json"]],
    "overview --worktrees": [
      ["overview", "--worktrees"],
      ["overview", "--worktrees", "--json"],
    ],
    board: [["board"], ["board", "--json"]],
    "board export": [["board", "export", "board.md", "--force"]],
    doctor: [["doctor"], ["doctor", "--json"]],
    check: [["check", "--continuity", "--base", "HEAD", "--json"]],
  };
  expect(
    commandManifest.commands
      .filter((entry) => !entry.mutates)
      .map((entry) => entry.name as string)
      .sort(),
  ).toEqual([...Object.keys(SHOWS), ...Object.keys(NO_RECORD_FIELDS)].sort());

  await withStore(async (store, run) => {
    await seedSecretStore(store);

    // `task view --ref` and `check` read the records from Git.
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "records",
      ],
    ])
      expect(Bun.spawnSync(["git", "-C", store, ...args]).exitCode).toBe(0);
    // A relative export target is resolved against the current directory.
    const exported = join(store, "board.md");

    for (const listed of Object.values(SHOWS).flat()) {
      const argv = listed.map((word) =>
        word === "board.md" ? exported : word,
      );
      const result = await run(argv);
      expect({ command: argv.join(" "), exitCode: result.exitCode }).toEqual({
        command: argv.join(" "),
        exitCode: 0,
      });
      expect({
        command: argv.join(" "),
        stdout: result.stdout.includes("secret"),
        stderr: result.stderr.includes("secret"),
      }).toEqual({ command: argv.join(" "), stdout: false, stderr: false });
    }
    expect((await readFile(exported, "utf8")).includes("secret")).toBe(false);

    // doctor names the invalid resolution, and shows it cleaned.
    const report = JSON.parse((await run(["doctor", "--json"])).stdout)
      .data as {
      issues: { code: string; resolution?: Record<string, unknown> }[];
    };
    const invalid = report.issues.find(
      (issue) => issue.code === "task_resolution_invalid",
    );
    expect(invalid?.resolution).toEqual({
      kind: "duplicate",
      survivor: "T-2",
      extraResolution: "https://host.example/x",
    });

    // An unknown KEY shaped like an address is cleaned by name too.
    const keyedTask = extraTask("In Progress", secretExtras, true) as Record<
      string,
      unknown
    >;
    keyedTask[SECRET] = "keyed-value";
    keyedTask["https://other:secret@host.example/x"] = "second-value";
    await writeRecord(store, "tasks/T-9.json", {
      ...keyedTask,
      id: "T-9",
      gateEvents: [{ ...gateEvent(true), taskId: "T-9" }],
    });
    const keyed = await run(["task", "view", "T-9", "--json"]);
    expect({ exitCode: keyed.exitCode }).toEqual({ exitCode: 0 });
    expect(keyed.stdout.includes("secret")).toBe(false);
    // Both names are the same once cleaned; neither value is lost.
    const shown = JSON.parse(keyed.stdout).data as Record<string, unknown>;
    expect([
      shown["https://host.example/x"],
      shown["https://host.example/x (2)"],
    ]).toEqual(["keyed-value", "second-value"]);
  });
}, 60_000);

/** OTSK-738 test 3: a gate extra survives a task edit (no false drift). */
test("test 3: task edit keeps unknown fields on gates", async () => {
  await withStore(async (store, run) => {
    await writeRecord(
      store,
      "tasks/T-1.json",
      extraTask("In Progress", EXTRA_VALUES, false),
    );
    await writeRecord(store, "tasks/T-2.json", NEIGHBOUR_TASK);
    const edited = await run([
      "task",
      "edit",
      "T-1",
      "--title",
      "Retitled",
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: edited.exitCode }).toEqual({ exitCode: 0 });
    const record = await readRecord(store, "tasks/T-1.json");
    expect(pathValue(record, ["gates", 0, "extraGate"])).toBe("gate-extra-1");
    expect(pathValue(record, ["gates", 0, "title"])).toBe("Review");

    // What is kept is also shown, odd names included.
    await writeRecord(
      store,
      "tasks/T-1.json",
      withOddNames(extraTask("In Progress", EXTRA_VALUES, false)),
    );
    const viewed = await run(["task", "view", "T-1", "--json"]);
    expect({ exitCode: viewed.exitCode }).toEqual({ exitCode: 0 });
    const shown = JSON.parse(viewed.stdout).data as Record<string, unknown>;
    expectOddNames(shown, "view");
    expectOddNames(pathValue(shown, ["source"]), "view source");
    expectOddNames(pathValue(shown, ["gates", 0]), "view gate");
  });
});

/** OTSK-738 test 4: tick and removal of another element keep each entry's own extras. */
test("test 4: criteria keep their own extras on tick and removal", async () => {
  await withStore(async (store, run) => {
    await writeRecord(store, "tasks/T-1.json", {
      ...NEIGHBOUR_TASK,
      id: "T-1",
      acceptanceCriteria: [
        { index: 0, text: "first", checked: false, extra: "crit-1" },
        { index: 1, text: "second", checked: false, extra: "crit-2" },
        { index: 2, text: "third", checked: false, extra: "crit-3" },
      ],
    });
    const edited = await run([
      "task",
      "edit",
      "T-1",
      "--check-ac",
      "1",
      "--remove-ac",
      "2",
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: edited.exitCode }).toEqual({ exitCode: 0 });
    const record = await readRecord(store, "tasks/T-1.json");
    const criteria = (record as { acceptanceCriteria: unknown[] })
      .acceptanceCriteria;
    expect(criteria).toEqual([
      { index: 0, text: "first", checked: true, extra: "crit-1" },
      { index: 1, text: "third", checked: false, extra: "crit-3" },
    ]);
  });
});

/** OTSK-738 test 5: a wholesale replacement keeps stored extras, drops typed keys. */
test("test 5: replacing the whole list keeps stored extras, not typed keys", async () => {
  await withStore(async (store, run) => {
    await writeRecord(store, "tasks/T-1.json", {
      ...NEIGHBOUR_TASK,
      id: "T-1",
      acceptanceCriteria: [
        { index: 0, text: "same", checked: false, extra: "stored-criteria" },
      ],
      comments: [
        {
          id: "c1",
          authorId: "a1",
          body: "old body",
          createdAt: "2026-01-01T00:00:00.000Z",
          extra: "stored-comment",
        },
      ],
    });
    const criteriaEdit = await run([
      "task",
      "edit",
      "T-1",
      "--acceptance-criteria",
      '[{"index":0,"text":"same","checked":false,"position":1,"typedKey":"typed-criteria"}]',
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: criteriaEdit.exitCode }).toEqual({ exitCode: 0 });
    const commentEdit = await run([
      "task",
      "edit",
      "T-1",
      "--comments",
      '[{"id":"c1","authorId":"a1","body":"new body","createdAt":"2026-01-02T00:00:00.000Z","typedKey":"typed-comment"}]',
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: commentEdit.exitCode }).toEqual({ exitCode: 0 });
    const record = await readRecord(store, "tasks/T-1.json");
    expect(
      (record as { acceptanceCriteria: unknown[] }).acceptanceCriteria,
    ).toEqual([
      { index: 0, text: "same", checked: false, extra: "stored-criteria" },
    ]);
    expect((record as { comments: unknown[] }).comments).toEqual([
      {
        id: "c1",
        authorId: "a1",
        body: "new body",
        createdAt: "2026-01-02T00:00:00.000Z",
        extra: "stored-comment",
      },
    ]);
  });
});

/** OTSK-738 test 6: a healthy 1.0.1 record keeps its printed revision. */
test("test 6: a record without unknown fields keeps its revision", async () => {
  await withStore(async (store, run) => {
    // 1.0.1 writes createdAt and updatedAt before blockers; here they are
    // last, so the file's key order differs from the checked copy's. The
    // revision hashes the checked copy and must not notice.
    await writeRecord(store, "tasks/T-1.json", {
      id: "T-1",
      aliases: [],
      title: "Revision subject",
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
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const viewed = await run(["task", "view", "T-1", "--json"]);
    expect({ exitCode: viewed.exitCode }).toEqual({ exitCode: 0 });
    // The revision 1.0.1 printed for this byte-exact record. It hashes the
    // CHECKED copy ({task, location}, task in the schema's shape order), not
    // the raw bytes, and this PR must leave it unchanged: the loose schemas
    // only append fields a record does not have. Pinned as a literal so any
    // change to the revision algorithm (say, always hashing a problem list)
    // turns this test red.
    const revision = (JSON.parse(viewed.stdout).data as { revision: unknown })
      .revision;
    expect(revision).toBe(
      "f7420d298233b084a95037bb53cd677b89df9d520aa905957638f92e5cd94e50",
    );
  });
});

/** OTSK-738 test 11: draft promote copies unknown fields; a task-only field refuses. */
test("test 11: draft promote copies unknown fields and refuses task-only ones", async () => {
  await withStore(async (store, run) => {
    // First draft: a field neither schema knows lands on the task.
    await writeRecord(store, "drafts/D-1.json", EXTRA_DRAFT);
    const before = await storeFiles(store);
    const promoted = await run([
      "draft",
      "promote",
      "D-1",
      "--task-id",
      "T-3",
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: promoted.exitCode }).toEqual({ exitCode: 0 });
    await assertFileIdentity(before, await storeFiles(store), [
      "drafts/D-1.json",
      "tasks/T-3.json",
    ]);
    const task = await readRecord(store, "tasks/T-3.json");
    expect(pathValue(task, ["extraTop"])).toBe("draft-top-extra-1");
    expect(pathValue(task, ["source", "extraDraftSource"])).toBe(
      "draft-source-extra-1",
    );
  });

  await withStore(async (store, run) => {
    // Second draft: a field only tasks know refuses, names it, writes nothing.
    await writeRecord(store, "drafts/D-2.json", {
      id: "D-2",
      title: "Has a status",
      labels: [],
      documentation: [],
      status: "To Do",
    });
    const before = await storeFiles(store);
    const refused = await run([
      "draft",
      "promote",
      "D-2",
      "--task-id",
      "T-4",
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: refused.exitCode }).toEqual({ exitCode: 6 });
    expect(refused.stdout).toBe("");
    expect(refused.stderr.includes("status")).toBe(true);
    const hint = "Remove the field from the draft file";
    expect(refused.stderr.includes(hint)).toBe(true);
    const after = await storeFiles(store);
    await assertFileIdentity(before, after, []);
    expect(after.has("tasks/T-4.json")).toBe(false);
  });
});

/** A list replaced by plain texts keeps what is stored under the same texts. */
test("plain-text replacement keeps the stored items' unknown fields", async () => {
  const stored = [
    { index: 0, text: "a", checked: false, extra: "a-1" },
    { index: 1, text: "a", checked: false, extra: "a-2" },
    { index: 2, text: "plain", checked: false },
    { index: 3, text: "ticked", checked: true, extra: "t-1" },
  ];
  // "ticked" moves to the front, over an unticked position.
  const texts = ["ticked", "a", "a", "new"];
  const expected = [
    { index: 0, text: "ticked", checked: false, extra: "t-1" },
    { index: 1, text: "a", checked: false, extra: "a-1" },
    { index: 2, text: "a", checked: false, extra: "a-2" },
    { index: 3, text: "new", checked: false },
  ];
  const seeded = {
    ...NEIGHBOUR_TASK,
    id: "T-1",
    // The last position is unticked, so the replacement is not refused.
    acceptanceCriteria: [stored[0], stored[1], stored[2], stored[3]],
    definitionOfDone: [stored[0], stored[1], stored[2], stored[3]],
  };

  await withStore(async (store, run) => {
    await writeRecord(store, "tasks/T-1.json", seeded);
    // Position 3 is ticked and gets a plain text, so clear its box first.
    const cleared = await run([
      "task",
      "edit",
      "T-1",
      "--uncheck-ac",
      "4",
      "--uncheck-dod",
      "4",
      ...OPERATOR,
    ]);
    expect(cleared.exitCode).toBe(0);
    const edited = await run([
      "task",
      "edit",
      "T-1",
      "--acceptance-criteria",
      JSON.stringify(texts),
      "--definition-of-done",
      JSON.stringify(texts),
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: edited.exitCode }).toEqual({ exitCode: 0 });
    const record = await readRecord(store, "tasks/T-1.json");
    expect(pathValue(record, ["acceptanceCriteria"])).toEqual(expected);
    expect(pathValue(record, ["definitionOfDone"])).toEqual(expected);
  });

  await withStore(async (store, run) => {
    await writeRecord(store, "tasks/T-1.json", {
      ...seeded,
      acceptanceCriteria: stored.map((item) => ({ ...item, checked: false })),
      definitionOfDone: stored.map((item) => ({ ...item, checked: false })),
    });
    const operations = join(store, "ops.jsonl");
    await writeFile(
      operations,
      `${JSON.stringify({
        reference: "T-1",
        operationId: "op-1",
        patch: { acceptanceCriteria: texts, definitionOfDone: texts },
      })}\n`,
    );
    const edited = await run([
      "task",
      "edit-batch",
      "--file",
      operations,
      ...OPERATOR,
      "--json",
    ]);
    expect({ exitCode: edited.exitCode }).toEqual({ exitCode: 0 });
    const record = await readRecord(store, "tasks/T-1.json");
    expect(pathValue(record, ["acceptanceCriteria"])).toEqual(expected);
    expect(pathValue(record, ["definitionOfDone"])).toEqual(expected);
  });
});

test("a null comment in a batch fails its own item only", async () => {
  await withStore(async (store, run) => {
    await writeRecord(store, "tasks/T-1.json", {
      ...NEIGHBOUR_TASK,
      id: "T-1",
    });
    await writeRecord(store, "tasks/T-2.json", NEIGHBOUR_TASK);
    const operations = join(store, "ops.jsonl");
    await writeFile(
      operations,
      [
        { reference: "T-1", operationId: "a", patch: { comments: [null] } },
        { reference: "T-2", operationId: "b", patch: { summary: "written" } },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(""),
    );
    const edited = await run([
      "task",
      "edit-batch",
      "--file",
      operations,
      ...OPERATOR,
      "--json",
    ]);
    expect(edited.stderr).toBe("");
    expect(edited.stdout).toMatch(/"kind":"error","reference":"T-1"/);
    expect(edited.stdout).toMatch(/"kind":"updated","reference":"T-2"/);
  });
});

test("an unknown field nested 5,000 levels deep stays", async () => {
  const depth = 5000;
  const deep = `${'{"a":'.repeat(depth)}"leaf"${"}".repeat(depth)}`;
  await withStore(async (store, run) => {
    const path = join(dataDirectory(store), "tasks", "T-1.json");
    await mkdir(dirname(path), { recursive: true });
    const record = JSON.stringify({ ...NEIGHBOUR_TASK, id: "T-1" });
    await writeFile(path, `${record.slice(0, -1)},"deep":${deep}}\n`);
    for (const argv of [
      ["task", "view", "T-1"],
      ["task", "view", "T-1", "--json"],
      ["task", "list", "--json"],
      ["doctor", "--json"],
      ["task", "edit", "T-1", "--summary", "edited", ...OPERATOR],
    ]) {
      const result = await run(argv);
      expect({
        command: argv.join(" "),
        exitCode: result.exitCode,
      }).toEqual({ command: argv.join(" "), exitCode: 0 });
    }
    expect((await readFile(path, "utf8")).includes(deep)).toBe(true);
  });
}, 60_000);

/** A stored field named like a computed one stays in the file, unshown. */
test("a stored revision, path, notesOmitted or location never passes for the computed one", async () => {
  const STORED = { revision: 3, path: "x", notesOmitted: 9 };
  await withStore(async (store, run) => {
    await writeRecord(store, "tasks/T-1.json", {
      ...NEIGHBOUR_TASK,
      id: "T-1",
      title: "Computed subject",
      status: "In Progress",
      ...STORED,
    });
    await writeRecord(store, "drafts/D-1.json", {
      ...EXTRA_DRAFT,
      location: "elsewhere",
    });
    await writeRecord(store, "drafts/D-2.json", {
      ...EXTRA_DRAFT,
      id: "D-2",
      ...STORED,
    });
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "records",
      ],
    ])
      expect(Bun.spawnSync(["git", "-C", store, ...args]).exitCode).toBe(0);

    const data = async (argv: readonly string[]): Promise<unknown> => {
      const result = await run([...argv, "--json"]);
      expect({ argv, exitCode: result.exitCode }).toEqual({
        argv,
        exitCode: 0,
      });
      return JSON.parse(result.stdout).data;
    };
    /** What a task output says under the three names. */
    const named = (value: unknown) => {
      const task = value as Record<string, unknown>;
      return {
        path: task.path,
        revision: task.revision,
        notesOmitted: task.notesOmitted,
      };
    };
    const NONE = {
      path: undefined,
      revision: undefined,
      notesOmitted: undefined,
    };
    const path = ".opum/tasks/tasks/T-1.json";

    // The reader that other programs use accepts every answer.
    const client = new QuestTrackerClient({
      run: async (argv) => ({ ...(await run(argv)), timedOut: false }),
    });
    const actor = { id: "operator-1", kind: "human" } as const;

    const listed = (await client.list()).find((task) => task.id === "T-1");
    expect(named(listed)).toEqual({ ...NONE, path });
    const viewed = await client.view("T-1");
    const { revision } = viewed as { revision?: string };
    expect(revision).toMatch(/^[0-9a-f]{64}$/);
    expect(named(viewed)).toEqual({ ...NONE, path, revision });
    const atRef = await data(["task", "view", "T-1", "--ref", "HEAD"]);
    expect(named(atRef)).toEqual({ ...NONE, path, revision });
    const capped = await data(["task", "view", "T-1", "--max-notes", "1"]);
    expect(named(capped)).toEqual({ path, revision, notesOmitted: 0 });
    for (const found of await client.search("Computed"))
      expect(named(found)).toEqual(NONE);

    expect(
      named(await client.edit("T-1", { summary: "first" }, actor)),
    ).toEqual(NONE);
    const current = (await client.view("T-1")) as { revision?: string };
    const guarded = await data([
      ...["task", "edit", "T-1", "--summary", "second"],
      ...["--if-revision", String(current.revision), ...OPERATOR],
    ]);
    expect(named(guarded)).toEqual(NONE);
    expect(named(await data(["task", "pause", "T-1", ...OPERATOR]))).toEqual(
      NONE,
    );
    const record = await readRecord(store, "tasks/T-1.json");
    expect(named(record)).toEqual(STORED);

    // Drafts: `location` is computed, and promotion makes a task.
    const location = async (argv: readonly string[]) =>
      ((await data(argv)) as { location?: unknown }).location;
    expect(await location(["draft", "view", "D-1"])).toBe("drafts");
    expect(await location(["draft", "archive", "D-1", ...OPERATOR])).toBe(
      undefined,
    );
    expect(
      pathValue(await readRecord(store, "archive/drafts/D-1.json"), [
        "location",
      ]),
    ).toBe("elsewhere");
    const promoted = await data([
      ...["draft", "promote", "D-2", "--task-id", "T-3"],
      ...OPERATOR,
    ]);
    expect(named(promoted)).toEqual(NONE);
    expect(named(await readRecord(store, "tasks/T-3.json"))).toEqual(STORED);
  });
});

/** The service's own write keeps the unknown fields of a stored gate. */
test("GateService keeps unknown gate fields when it projects the gates", async () => {
  let written = taskState(
    extraTask(
      "In Progress",
      { gate: "gate-extra-1" },
      false,
    ) as unknown as Parameters<typeof taskState>[0],
  );
  const gates = new GateService(
    {
      readAll: async () => ({ revision: "r-1", tasks: [written] }),
      write: async (request) => {
        written = request.task;
        return { kind: "success", revision: "r-2" };
      },
    },
    [{ id: "reviewer", kind: "human", roles: ["reviewer"] }],
  );
  await gates.submitEvidence({
    reference: "T-1",
    gateId: "g1",
    evidenceId: "ev-1",
    evidenceReference: "proof",
    actorId: "reviewer",
    submittedAt: new Date("2026-01-01T00:00:00.000Z"),
    eventId: "e2",
    operationId: "op-2",
  });
  expect(pathValue(written.gates, [0, "extraGate"])).toBe("gate-extra-1");
  expect(pathValue(written.gates, [0, "evidence"])).toEqual(["proof"]);
});

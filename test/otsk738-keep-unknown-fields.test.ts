import { expect, test } from "bun:test";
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
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-738 (spec 102, pull request 1): the tracker keeps fields it does not
 * know. Loose schemas on every level, gates, criteria and comments, user
 * input, showing, and `draft promote`. Tests 1 to 6 and 11 of the spec's
 * table; the commands that link a milestone or write planning.json join
 * test 1 in pull request 2.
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
function gateEvent(blocking: boolean) {
  return {
    eventId: "e1",
    operationId: "op-1",
    taskId: "T-1",
    kind: "gate-defined",
    definition: {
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
    gateEvents: [gateEvent(gateBlocking)],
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
            definitionOfDone: [],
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
  await writeRecord(store, "drafts/D-1.json", EXTRA_DRAFT);
  await writeRecord(store, "questions/Q-1.json", OPEN_QUESTION);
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
  // Commands that link a milestone or write planning.json join test 1 in
  // pull request 2; the next writer only has to empty this list.
  const PLANNING_WRITERS = [
    "milestone create",
    "milestone edit",
    "milestone delete",
    "milestone archive",
    "decision create",
    "decision edit",
    "decision delete",
    "migration backlog apply",
    "migration backlog rollback",
    "cleanup",
  ] as const;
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
      surviving: standardExtras.filter((key) => key !== "uac"),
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
      const seededTask = extraTask(
        taskCase.status,
        EXTRA_VALUES,
        taskCase.withBlocker,
        taskCase.gateBlocking,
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
    expect(pathValue(moved, ["extraTop"])).toBe("draft-top-extra-1");
    expect(pathValue(moved, ["source", "extraDraftSource"])).toBe(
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

  // The red turn: a mutating manifest command that is neither tested here nor
  // in the pull-request-2 list fails this test.
  for (const entry of commandManifest.commands) {
    if (!entry.mutates || NON_RECORD_WRITERS.has(entry.name)) continue;
    expect({
      command: entry.name,
      covered:
        testedNames.has(entry.name) ||
        (PLANNING_WRITERS as readonly string[]).includes(entry.name),
    }).toEqual({ command: entry.name, covered: true });
  }
}, 60_000);

/** OTSK-738 test 2: a secret in an unknown field never reaches a show. */
test("test 2: every command that shows a record cleans unknown fields", async () => {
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
  };

  await withStore(async (store, run) => {
    await writeRecord(
      store,
      "tasks/T-1.json",
      // Non-blocking gate: the `task complete` below must be allowed to run.
      extraTask("In Progress", secretExtras, true, false),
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

    const shows: readonly (readonly string[])[] = [
      ["task", "list"],
      ["task", "list", "--json"],
      ["task", "list", "--fields", "id,title"],
      ["task", "view", "T-1"],
      ["task", "view", "T-1", "--json"],
      ["task", "view", "T-1", "--fields", "id,title,summary"],
      ["search", "Extra"],
      ["search", "Extra", "--all"],
      ["draft", "list"],
      ["draft", "list", "--json"],
      ["draft", "view", "D-1"],
      ["draft", "view", "D-1", "--json"],
      ["milestone", "list", "--json"],
      ["milestone", "view", "M-1", "--json"],
      ["decision", "list", "--json"],
      ["decision", "view", "DEC-1", "--json"],
      ["question", "list", "--json"],
      ["question", "view", "Q-1", "--json"],
      ["question", "view", "Q-2", "--json"],
      ["question", "view", "Q-3", "--json"],
    ];
    for (const argv of shows) {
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

    // Mutating commands also show the record they wrote.
    const mutations: readonly (readonly string[])[] = [
      ["task", "edit", "T-1", "--summary", "edited"],
      ["task", "complete", "T-1"],
      ["question", "answer", "Q-1", "--choice", "A"],
      ["draft", "promote", "D-1", "--task-id", "T-3"],
    ];
    for (const argv of mutations) {
      const result = await run([...argv, ...OPERATOR, "--json"]);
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

    // An unknown KEY shaped like an address is cleaned by name too.
    const keyedTask = extraTask("In Progress", secretExtras, true) as Record<
      string,
      unknown
    >;
    keyedTask[SECRET] = "keyed-value";
    await writeRecord(store, "tasks/T-9.json", {
      ...keyedTask,
      id: "T-9",
      gateEvents: [{ ...gateEvent(true), taskId: "T-9" }],
    });
    const keyed = await run(["task", "view", "T-9", "--json"]);
    expect({ exitCode: keyed.exitCode }).toEqual({ exitCode: 0 });
    expect(keyed.stdout.includes("secret")).toBe(false);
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
    // The exact bytes 1.0.1 wrote for a created task: the schema's shape order
    // (the check reorders keys, and `stamped` appends the two stamps last),
    // newline-terminated. The revision hashes the checked copy, so a record
    // whose on-disk order is the shape order hashes as its own bytes.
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

import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalPlanningRepository } from "../src/adapters/planning/local-planning-repository.ts";
import { runQuest } from "../src/cli/main.ts";

/** OTSK-781: an edit of a decision or milestone refuses when the record changed since it was read. */

const OPERATOR = ["--actor", "operator-1", "--actor-kind", "human"] as const;

type Mark = Readonly<Record<string, unknown>>;

const decision = (id: string, extra: Mark = {}) => ({
  id,
  title: `Decision ${id}`,
  outcome: "Undecided",
  status: "proposed",
  ...extra,
});

const milestone = (id: string, extra: Mark = {}) => ({
  id,
  title: `Milestone ${id}`,
  status: "open",
  taskIds: [] as string[],
  ...extra,
});

const planningFile = (root: string) =>
  join(root, ".opum", "tasks", "planning.json");

const readPlanning = async (root: string) =>
  JSON.parse(await readFile(planningFile(root), "utf8")) as {
    milestones: Mark[];
    decisions: Mark[];
  };

async function writePlanning(
  root: string,
  milestones: readonly Mark[],
  decisions: readonly Mark[],
) {
  await mkdir(join(root, ".opum", "tasks"), { recursive: true });
  await writeFile(
    planningFile(root),
    `${JSON.stringify({ milestones, decisions })}\n`,
  );
}

type Result = Awaited<ReturnType<typeof runQuest>>;

async function withStore(
  body: (
    store: string,
    run: (...argv: string[]) => Promise<Result>,
  ) => Promise<void>,
) {
  const store = await mkdtemp(join(tmpdir(), "otsk781-"));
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

/** Rewrites planning.json once, right after a read returns its snapshot. */
function changeAfterRead(root: string, write: () => Promise<void>) {
  const read = LocalPlanningRepository.prototype.read;
  let changed = false;
  const spy = spyOn(
    LocalPlanningRepository.prototype,
    "read",
  ).mockImplementation(async function (this: LocalPlanningRepository) {
    const snapshot = await read.call(this);
    if (!changed) {
      changed = true;
      await write();
    }
    return snapshot;
  });
  return spy;
}

test("decision edit: a concurrent accept is a conflict, nothing is written, and running again keeps both edits with the date", async () => {
  await withStore(async (store, run) => {
    const decidedAt = "2026-12-01T09:30:00.000Z";
    await writePlanning(store, [], [decision("DEC-1")]);
    const spy = changeAfterRead(store, () =>
      writePlanning(
        store,
        [],
        [decision("DEC-1", { status: "accepted", decidedAt })],
      ),
    );
    let refused: Result;
    try {
      refused = await run(
        "decision",
        "edit",
        "DEC-1",
        "--title",
        "A's title",
        ...OPERATOR,
      );
    } finally {
      spy.mockRestore();
    }
    expect(refused.exitCode).toBe(5);
    expect(refused.stdout).toBe("");
    const error = JSON.parse(refused.stderr) as {
      error_type: string;
      message: string;
    };
    expect(error.error_type).toBe("conflict");
    expect(error.message).toContain("planning_snapshot_conflict");
    expect(error.message).toContain("DEC-1");
    expect(error.message).toContain("planning.json");
    expect(error.message).toContain("Run the command again");
    const afterRefusal = await readPlanning(store);
    expect(afterRefusal.decisions).toEqual([
      decision("DEC-1", { status: "accepted", decidedAt }),
    ]);

    const again = await run(
      "decision",
      "edit",
      "DEC-1",
      "--title",
      "A's title",
      ...OPERATOR,
    );
    expect({ exit: again.exitCode, stderr: again.stderr }).toEqual({
      exit: 0,
      stderr: "",
    });
    const data = JSON.parse(again.stdout).data as Mark;
    expect(data.title).toBe("A's title");
    expect(data.status).toBe("accepted");
    expect(data.decidedAt).toBe(decidedAt);
    expect((await readPlanning(store)).decisions).toEqual([
      decision("DEC-1", {
        title: "A's title",
        status: "accepted",
        decidedAt,
      }),
    ]);
  });
});

test("milestone edit: a concurrent task added to the milestone is a conflict, and running again keeps both edits", async () => {
  await withStore(async (store, run) => {
    await writePlanning(store, [milestone("M-1")], []);
    const spy = changeAfterRead(store, () =>
      writePlanning(store, [milestone("M-1", { taskIds: ["T-1"] })], []),
    );
    let refused: Result;
    try {
      refused = await run(
        "milestone",
        "edit",
        "M-1",
        "--title",
        "A's title",
        ...OPERATOR,
      );
    } finally {
      spy.mockRestore();
    }
    expect(refused.exitCode).toBe(5);
    expect(refused.stdout).toBe("");
    const error = JSON.parse(refused.stderr) as {
      error_type: string;
      message: string;
    };
    expect(error.error_type).toBe("conflict");
    expect(error.message).toContain("M-1");
    expect(error.message).toContain("planning.json");
    expect(error.message).toContain("Run the command again");
    expect((await readPlanning(store)).milestones).toEqual([
      milestone("M-1", { taskIds: ["T-1"] }),
    ]);

    const again = await run(
      "milestone",
      "edit",
      "M-1",
      "--title",
      "A's title",
      ...OPERATOR,
    );
    expect({ exit: again.exitCode, stderr: again.stderr }).toEqual({
      exit: 0,
      stderr: "",
    });
    expect((await readPlanning(store)).milestones).toEqual([
      milestone("M-1", { title: "A's title", taskIds: ["T-1"] }),
    ]);
  });
});

test("a change of another decision in planning.json is no conflict and both are kept", async () => {
  await withStore(async (store, run) => {
    await writePlanning(store, [], [decision("DEC-1"), decision("DEC-2")]);
    const spy = changeAfterRead(store, () =>
      writePlanning(
        store,
        [],
        [
          decision("DEC-1"),
          decision("DEC-2", { title: "B's title", status: "accepted" }),
        ],
      ),
    );
    let result: Result;
    try {
      result = await run(
        "decision",
        "edit",
        "DEC-1",
        "--title",
        "A's title",
        ...OPERATOR,
      );
    } finally {
      spy.mockRestore();
    }
    expect({ exit: result.exitCode, stderr: result.stderr }).toEqual({
      exit: 0,
      stderr: "",
    });
    const stored = await readPlanning(store);
    expect(stored.decisions[0]).toMatchObject({
      id: "DEC-1",
      title: "A's title",
    });
    expect(stored.decisions[1]).toMatchObject({
      id: "DEC-2",
      title: "B's title",
      status: "accepted",
    });
  });
});

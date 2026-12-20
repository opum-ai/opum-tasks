import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  duplicateIdentityClaim,
  findCommittedDuplicateClaim,
} from "../src/application/tasks/tasks.ts";
import { runQuest } from "../src/cli/main.ts";
import { createTask } from "../src/domain/tasks/tasks.ts";

/**
 * OTSK-691 (DEC-317 (a54)): on dependency_target_ambiguous ONLY, the CLI
 * re-reads the committed store. A duplicate alias the store itself holds is
 * settled corruption -> exit 6 validation naming the alias and the
 * --remove-alias repair; anything else keeps exit 5 conflict byte-for-byte as
 * before (tracker_write_conflict and task_already_exists are unchanged).
 */

const ACTOR = ["--actor", "person-1", "--actor-kind", "human"] as const;

type Run = (argv: readonly string[]) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}>;

async function withStore(
  body: (run: Run, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "otsk691-exit-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = root;
  try {
    await body((argv) => runQuest(argv, false), root);
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(root, { recursive: true, force: true });
  }
}

async function createTaskAt(
  run: Run,
  id: string,
  ...extra: readonly string[]
): Promise<void> {
  const result = await run([
    "task",
    "create",
    `Task ${id}`,
    "--id",
    id,
    ...extra,
    ...ACTOR,
    "--json",
  ]);
  expect(result.exitCode).toBe(0);
}

async function mutateAliases(
  root: string,
  id: string,
  aliases: readonly string[],
): Promise<void> {
  const path = join(root, ".opum", "tasks", "tasks", `${id}.json`);
  const record = JSON.parse(await readFile(path, "utf8")) as Record<
    string,
    unknown
  >;
  record.aliases = aliases;
  await writeFile(path, `${JSON.stringify(record)}\n`);
}

/** The `quest ...` repair command the hint prints, as argv. */
function repairArgv(hint: string | undefined): readonly string[] {
  const match = (hint ?? "").match(/`quest (task edit [^`]+)`/);
  if (!match) throw new Error(`hint names no repair command: ${hint}`);
  return (match[1] ?? "")
    .match(/(?:[^\s'"]|"[^"]*")+/g)!
    .map((token) => token.replace(/^"|"$/g, ""));
}

test("OTSK-691: a persistent duplicate alias maps to exit-6 validation naming both stored spellings and the repair", async () => {
  await withStore(async (run, root) => {
    await createTaskAt(run, "T-2");
    await createTaskAt(run, "T-3");
    await mutateAliases(root, "T-2", ["Dup"]);
    await mutateAliases(root, "T-3", ["dup"]);

    const refused = await run(["task", "list", "--ready", "--json"]);
    expect(refused.exitCode).toBe(6);
    expect(refused.stdout).toBe("");
    const error = JSON.parse(refused.stderr) as {
      error_type: string;
      message: string;
      hint?: string;
      input?: Record<string, unknown>;
    };
    expect(error).toMatchObject({
      error_type: "validation",
      message: "dependency_target_ambiguous",
      input: {
        key: "dup",
        alias: "dup",
        taskIds: ["T-2", "T-3"],
        kind: "alias",
        aliasOwnerId: "T-3",
        claims: [
          { taskId: "T-2", value: "Dup", source: "alias" },
          { taskId: "T-3", value: "dup", source: "alias" },
        ],
      },
    });
    expect(error.hint).toContain('T-2 (alias "Dup")');
    expect(error.hint).toContain('T-3 (alias "dup")');

    // The command copied straight from the hint repairs the store.
    const repaired = await run([...repairArgv(error.hint), ...ACTOR, "--json"]);
    expect(repaired.exitCode).toBe(0);
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: a clash the committed store does not hold twice stays exit-5 conflict byte-for-byte", async () => {
  await withStore(async (run) => {
    await createTaskAt(run, "T-2", "--alias", "dup");

    // The candidate create's alias collides with T-2's live alias, but the
    // COMMITTED store holds no duplicate (the candidate is not persisted), so
    // the fresh read is clean and today's conflict shape is returned verbatim.
    const refused = await run([
      "task",
      "create",
      "Candidate collides",
      "--alias",
      "dup",
      ...ACTOR,
      "--json",
    ]);
    expect(refused).toEqual({
      exitCode: 5,
      stdout: "",
      stderr: refused.stderr,
    });
    expect(JSON.parse(refused.stderr)).toEqual({
      error_type: "conflict",
      message:
        "Task state changed concurrently; the operation was not applied.",
      hint: "Read the latest task state and retry the operation.",
      principal: null,
    });
    expect("input" in (JSON.parse(refused.stderr) as object)).toBe(false);

    // Nothing was written and the committed store stays clean and unlocked.
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
    const listed = JSON.parse((await run(["task", "list", "--json"])).stdout)
      .data as readonly { id: string }[];
    expect(listed.map((task) => task.id)).toEqual(["T-2"]);
  });
});

test("OTSK-691: an explicit --id already in use keeps its QCLI-346 validation mapping", async () => {
  await withStore(async (run) => {
    await createTaskAt(run, "T-1");
    const refused = await run([
      "task",
      "create",
      "Reuse id",
      "--id",
      "T-1",
      ...ACTOR,
      "--json",
    ]);
    // Explicit --id is refused as validation (the retry hint would loop
    // forever); only the auto-id race reaches the task_already_exists
    // conflict branch, which is unchanged.
    expect(refused.exitCode).toBe(6);
    const error = JSON.parse(refused.stderr) as {
      error_type: string;
      message: string;
      hint?: string;
      input?: Record<string, unknown>;
    };
    expect(error).toMatchObject({
      error_type: "validation",
      message: "Task id T-1 is already in use.",
      input: { id: "T-1" },
    });
    expect(error.hint).toContain("held by the record at");
  });
});

test("OTSK-691: the committed-store duplicate probe covers alias collisions and duplicate ids", () => {
  // Aliases differing only in case collide on the folded key while each stored
  // spelling is reported; the later task's alias is the removable one.
  expect(
    findCommittedDuplicateClaim([
      createTask("T-2", { title: "A", aliases: ["Dup"] }),
      createTask("T-3", { title: "B", aliases: ["dup"] }),
    ]),
  ).toEqual({
    code: "dependency_target_ambiguous",
    key: "dup",
    alias: "dup",
    taskIds: ["T-2", "T-3"],
    kind: "alias",
    aliasOwnerId: "T-3",
    claims: [
      { taskId: "T-2", value: "Dup", source: "alias" },
      { taskId: "T-3", value: "dup", source: "alias" },
    ],
  });
  // Alias-vs-canonical-id: the owner is the task holding the alias.
  expect(
    findCommittedDuplicateClaim([
      createTask("T-4", { title: "A", aliases: ["T-5"] }),
      createTask("T-5", { title: "B" }),
    ]),
  ).toEqual({
    code: "dependency_target_ambiguous",
    key: "t-5",
    alias: "T-5",
    taskIds: ["T-4", "T-5"],
    kind: "alias",
    aliasOwnerId: "T-4",
    claims: [
      { taskId: "T-4", value: "T-5", source: "alias" },
      { taskId: "T-5", value: "T-5", source: "id" },
    ],
  });
  // A clean store holds no duplicate.
  expect(
    findCommittedDuplicateClaim([
      createTask("T-1", { title: "A", aliases: ["one"] }),
      createTask("T-2", { title: "B", aliases: ["two"] }),
    ]),
  ).toBeUndefined();
  // Duplicate canonical ids are reported as kind "duplicate-id".
  expect(
    findCommittedDuplicateClaim([
      createTask("T-7", { title: "A" }),
      createTask("T-7", { title: "B" }),
    ]),
  ).toEqual({
    code: "dependency_target_ambiguous",
    key: "t-7",
    alias: "T-7",
    taskIds: ["T-7"],
    kind: "duplicate-id",
  });
  // The cross-location duplicate-id error from a fresh read uses the same shape.
  expect(duplicateIdentityClaim([{ id: "T-9" }])).toEqual({
    code: "dependency_target_ambiguous",
    key: "t-9",
    alias: "T-9",
    taskIds: ["T-9"],
    kind: "duplicate-id",
  });
  expect(duplicateIdentityClaim([])).toBeUndefined();
});

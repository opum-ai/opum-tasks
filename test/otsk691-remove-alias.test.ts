import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runQuest } from "../src/cli/main.ts";
import {
  createTask,
  createTaskLinkSession,
} from "../src/domain/tasks/tasks.ts";

/**
 * OTSK-691 (DEC-317 (a53)(ii)): `task edit <id> --remove-alias <alias>` is the
 * minimal alias repair. A merge that left two tasks claiming one alias locks
 * every graph operation; removing the duplicate alias from the task the
 * refusal names repairs the store with this one command, leaving the canonical
 * id and the other task's alias untouched.
 */

const ACTOR = ["--actor", "person-1", "--actor-kind", "human"] as const;

type Run = (argv: readonly string[]) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}>;

interface Refusal {
  error_type: string;
  message: string;
  hint?: string;
  input?: Record<string, unknown>;
  principal: unknown;
}

async function withStore(
  body: (run: Run, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "otsk691-alias-"));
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

function diagnostic(result: { stderr: string }): Refusal {
  return JSON.parse(result.stderr) as Refusal;
}

/** The `quest ...` repair command the hint prints, as argv -- run verbatim so
 * a hint that cannot be copied and executed fails the test. */
function repairArgv(hint: string | undefined): readonly string[] {
  const match = (hint ?? "").match(/`(?:opum-tasks|quest) (task edit [^`]+)`/);
  if (!match) throw new Error(`hint names no repair command: ${hint}`);
  return (match[1] ?? "")
    .match(/(?:[^\s'"]|"[^"]*")+/g)!
    .map((token) => token.replace(/^"|"$/g, ""));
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

async function mutateTask(
  root: string,
  id: string,
  patch: (record: Record<string, unknown>) => void,
  location = "tasks",
): Promise<void> {
  const path = join(root, ".opum", "tasks", location, `${id}.json`);
  const record = JSON.parse(await readFile(path, "utf8")) as Record<
    string,
    unknown
  >;
  patch(record);
  await writeFile(path, `${JSON.stringify(record)}\n`);
}

test("OTSK-691: --remove-alias removes one stored alias by exact text and leaves the canonical id resolvable", async () => {
  await withStore(async (run) => {
    await createTaskAt(run, "T-1", "--alias", "OLD-1", "--alias", "OLD-2");
    expect((await run(["task", "view", "OLD-1", "--json"])).exitCode).toBe(0);

    const removed = await run([
      "task",
      "edit",
      "T-1",
      "--remove-alias",
      "OLD-1",
      ...ACTOR,
      "--json",
    ]);
    expect(removed.exitCode).toBe(0);
    expect(JSON.parse(removed.stdout).data.aliases).toEqual(["OLD-2"]);
    // The canonical id and the surviving alias still resolve; the removed
    // alias no longer names any task.
    expect((await run(["task", "view", "T-1", "--json"])).exitCode).toBe(0);
    expect((await run(["task", "view", "OLD-2", "--json"])).exitCode).toBe(0);
    expect((await run(["task", "view", "OLD-1", "--json"])).exitCode).toBe(3);

    // Zero aliases is legal: the canonical id is not an alias and stays
    // resolvable when the last alias is gone.
    const last = await run([
      "task",
      "edit",
      "T-1",
      "--remove-alias",
      "OLD-2",
      ...ACTOR,
      "--json",
    ]);
    expect(last.exitCode).toBe(0);
    expect(JSON.parse(last.stdout).data.aliases).toEqual([]);
    expect((await run(["task", "view", "T-1", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: --remove-alias matches the stored text exactly and fails loud on a miss, removing nothing", async () => {
  await withStore(async (run) => {
    await createTaskAt(run, "T-1", "--alias", "MixedCase", "--alias", "keep");

    // Case folding is how aliases are COMPARED, not how removal matches: the
    // by-value removal rule is exact text (QCLI-297).
    const wrongCase = await run([
      "task",
      "edit",
      "T-1",
      "--remove-alias",
      "mixedcase",
      ...ACTOR,
      "--json",
    ]);
    expect(wrongCase.exitCode).toBe(6);
    const miss = diagnostic(wrongCase);
    expect(miss).toMatchObject({
      error_type: "validation",
      input: {
        record: "T-1",
        flag: "--remove-alias",
        unmatched: ["mixedcase"],
      },
    });
    expect(miss.message).toBe(
      'T-1 --remove-alias: no entry matches "mixedcase". Nothing was removed.',
    );

    // A task's own canonical id is not stored among its aliases, so asking to
    // remove it is the same loud miss.
    const ownId = await run([
      "task",
      "edit",
      "T-1",
      "--remove-alias",
      "T-1",
      ...ACTOR,
      "--json",
    ]);
    expect(ownId.exitCode).toBe(6);
    expect(diagnostic(ownId).message).toBe(
      'T-1 --remove-alias: no entry matches "T-1". Nothing was removed.',
    );

    // One unmatched value fails the whole flag: the matched value is not
    // removed either.
    const mixed = await run([
      "task",
      "edit",
      "T-1",
      "--remove-alias",
      "keep",
      "--remove-alias",
      "nope",
      ...ACTOR,
      "--json",
    ]);
    expect(mixed.exitCode).toBe(6);
    expect(diagnostic(mixed).input).toMatchObject({ unmatched: ["nope"] });

    const view = JSON.parse(
      (await run(["task", "view", "T-1", "--json"])).stdout,
    ).data;
    expect(view.aliases).toEqual(["MixedCase", "keep"]);
  });
});

test("OTSK-691: a merged duplicate alias is locked and repaired with ONLY task edit --remove-alias", async () => {
  await withStore(async (run, root) => {
    await createTaskAt(run, "T-2");
    await createTaskAt(run, "T-3");
    // The post-merge state: two branches each registered the same alias.
    await mutateTask(root, "T-2", (record) => {
      record.aliases = ["dup"];
    });
    await mutateTask(root, "T-3", (record) => {
      record.aliases = ["dup"];
    });

    let repairFromHint: readonly string[] = [];
    for (const argv of [
      ["task", "create", "Blocked by alias", ...ACTOR, "--json"],
      ["task", "edit", "T-2", "--add-label", "probe", ...ACTOR, "--json"],
      ["task", "list", "--ready", "--json"],
    ] as const) {
      const result = await run(argv);
      expect(result.exitCode).toBe(6);
      expect(result.stdout).toBe("");
      const error = diagnostic(result);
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
            { taskId: "T-2", value: "dup", source: "alias" },
            { taskId: "T-3", value: "dup", source: "alias" },
          ],
        },
      });
      expect(error.hint).toContain('T-2 (alias "dup")');
      expect(error.hint).toContain('T-3 (alias "dup")');
      expect(error.hint).toContain(
        'opum-tasks task edit T-3 --remove-alias "dup"',
      );
      repairFromHint = repairArgv(error.hint);
    }

    // ONLY the repair command the hint printed: no hand edit, no doctor,
    // nothing else.
    const repaired = await run([...repairFromHint, ...ACTOR, "--json"]);
    expect(repaired.exitCode).toBe(0);
    expect(JSON.parse(repaired.stdout).data.aliases).toEqual([]);

    // The other task keeps its alias, which now resolves uniquely to it.
    const other = JSON.parse(
      (await run(["task", "view", "T-2", "--json"])).stdout,
    ).data;
    expect(other.aliases).toEqual(["dup"]);
    expect(
      JSON.parse((await run(["task", "view", "dup", "--json"])).stdout).data.id,
    ).toBe("T-2");

    // The store is unlocked: create, edit and readiness all succeed again.
    expect(
      (await run(["task", "create", "After repair", ...ACTOR, "--json"]))
        .exitCode,
    ).toBe(0);
    expect(
      (
        await run([
          "task",
          "edit",
          "T-2",
          "--add-label",
          "probe",
          ...ACTOR,
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: an alias colliding with another task's canonical id names the alias owner and its stored spelling", async () => {
  await withStore(async (run, root) => {
    await createTaskAt(run, "T-4");
    await createTaskAt(run, "T-5");
    // Alias-vs-canonical-id: T-4's alias is T-5's canonical id. The alias to
    // remove is T-4's, and the hint must name T-4, not T-5.
    await mutateTask(root, "T-4", (record) => {
      record.aliases = ["T-5"];
    });
    const blocked = await run(["task", "list", "--ready", "--json"]);
    expect(blocked.exitCode).toBe(6);
    expect(diagnostic(blocked)).toMatchObject({
      input: {
        key: "t-5",
        alias: "T-5",
        taskIds: ["T-4", "T-5"],
        kind: "alias",
        aliasOwnerId: "T-4",
      },
    });
    expect(diagnostic(blocked).hint).toContain('T-4 (alias "T-5")');
    expect(diagnostic(blocked).hint).toContain('T-5 (canonical id "T-5")');
    expect(diagnostic(blocked).hint).toContain(
      'opum-tasks task edit T-4 --remove-alias "T-5"',
    );
    const repairedIdCollision = await run([
      "task",
      "edit",
      "T-4",
      "--remove-alias",
      "T-5",
      ...ACTOR,
      "--json",
    ]);
    expect(repairedIdCollision.exitCode).toBe(0);
    expect((await run(["task", "view", "T-5", "--json"])).exitCode).toBe(0);

    // Alias-vs-alias differing only in case: alias keys fold case, removal
    // matches text exactly -- so the hint must print BOTH stored spellings,
    // and the command copied from it must repair the store verbatim.
    await createTaskAt(run, "T-6", "--alias", "Win");
    await createTaskAt(run, "T-7");
    await mutateTask(root, "T-7", (record) => {
      record.aliases = ["win"];
    });
    const caseBlocked = await run(["task", "list", "--ready", "--json"]);
    expect(caseBlocked.exitCode).toBe(6);
    const caseError = diagnostic(caseBlocked);
    expect(caseError).toMatchObject({
      input: {
        key: "win",
        alias: "win",
        taskIds: ["T-6", "T-7"],
        kind: "alias",
        aliasOwnerId: "T-7",
        claims: [
          { taskId: "T-6", value: "Win", source: "alias" },
          { taskId: "T-7", value: "win", source: "alias" },
        ],
      },
    });
    expect(caseError.hint).toContain('T-6 (alias "Win")');
    expect(caseError.hint).toContain('T-7 (alias "win")');
    expect(caseError.hint).toContain(
      'opum-tasks task edit T-7 --remove-alias "win"',
    );
    const repairedCase = await run([
      ...repairArgv(caseError.hint),
      ...ACTOR,
      "--json",
    ]);
    expect(repairedCase.exitCode).toBe(0);
    expect(JSON.parse(repairedCase.stdout).data.aliases).toEqual([]);
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
    expect(
      JSON.parse((await run(["task", "view", "T-6", "--json"])).stdout).data
        .aliases,
    ).toEqual(["Win"]);
  });
});

test("OTSK-691: a redundantly stored own-id alias (the migration shape) is removable and the canonical id stays resolvable", async () => {
  await withStore(async (run) => {
    // A migrated record can carry its own canonical id among its aliases
    // (e.g. OPAG-1 holding "OPAG-1"); it is redundant, not protected.
    await createTaskAt(run, "OPAG-1", "--alias", "OPAG-1", "--alias", "legacy");
    expect(
      JSON.parse((await run(["task", "view", "OPAG-1", "--json"])).stdout).data
        .aliases,
    ).toEqual(["OPAG-1", "legacy"]);

    const removedOwnId = await run([
      "task",
      "edit",
      "OPAG-1",
      "--remove-alias",
      "OPAG-1",
      ...ACTOR,
      "--json",
    ]);
    expect(removedOwnId.exitCode).toBe(0);
    expect(JSON.parse(removedOwnId.stdout).data.aliases).toEqual(["legacy"]);
    expect((await run(["task", "view", "OPAG-1", "--json"])).exitCode).toBe(0);

    // Removing the last alias still leaves the canonical id resolvable.
    const removedLast = await run([
      "task",
      "edit",
      "OPAG-1",
      "--remove-alias",
      "legacy",
      ...ACTOR,
      "--json",
    ]);
    expect(removedLast.exitCode).toBe(0);
    expect(JSON.parse(removedLast.stdout).data.aliases).toEqual([]);
    expect((await run(["task", "view", "OPAG-1", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: repair removes an alias from an owner in completed/ or archive/tasks in place", async () => {
  await withStore(async (run, root) => {
    // Owner in completed/: T-3 is completed, then given the colliding alias
    // its branch introduced before the merge.
    await createTaskAt(run, "T-2");
    await createTaskAt(run, "T-3");
    expect(
      (
        await run([
          "task",
          "edit",
          "T-3",
          "--status",
          "In Progress",
          ...ACTOR,
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      (await run(["task", "complete", "T-3", ...ACTOR, "--json"])).exitCode,
    ).toBe(0);
    await mutateTask(root, "T-2", (record) => {
      record.aliases = ["dup"];
    });
    await mutateTask(
      root,
      "T-3",
      (record) => {
        record.aliases = ["dup"];
      },
      "completed",
    );
    const completedBlocked = await run(["task", "list", "--ready", "--json"]);
    expect(completedBlocked.exitCode).toBe(6);
    const completedError = diagnostic(completedBlocked);
    expect(completedError.input).toMatchObject({
      alias: "dup",
      taskIds: ["T-2", "T-3"],
      aliasOwnerId: "T-3",
    });
    const repairedCompleted = await run([
      ...repairArgv(completedError.hint),
      ...ACTOR,
      "--json",
    ]);
    expect(repairedCompleted.exitCode).toBe(0);
    // The record stays in completed/ (edited in place, not relocated).
    const completedRecord = JSON.parse(
      await readFile(
        join(root, ".opum", "tasks", "completed", "T-3.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(completedRecord.aliases).toEqual([]);
    await expect(
      readFile(join(root, ".opum", "tasks", "tasks", "T-3.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);

    // Owner in archive/tasks/: T-5 is completed then archived.
    await createTaskAt(run, "T-4");
    await createTaskAt(run, "T-5");
    expect(
      (
        await run([
          "task",
          "edit",
          "T-5",
          "--status",
          "In Progress",
          ...ACTOR,
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      (await run(["task", "complete", "T-5", ...ACTOR, "--json"])).exitCode,
    ).toBe(0);
    expect(
      (await run(["task", "archive", "T-5", ...ACTOR, "--json"])).exitCode,
    ).toBe(0);
    await mutateTask(root, "T-4", (record) => {
      record.aliases = ["arch-dup"];
    });
    await mutateTask(
      root,
      "T-5",
      (record) => {
        record.aliases = ["arch-dup"];
      },
      "archive/tasks",
    );
    const archivedBlocked = await run(["task", "list", "--ready", "--json"]);
    expect(archivedBlocked.exitCode).toBe(6);
    const archivedError = diagnostic(archivedBlocked);
    expect(archivedError.input).toMatchObject({
      alias: "arch-dup",
      taskIds: ["T-4", "T-5"],
      aliasOwnerId: "T-5",
    });
    const repairedArchived = await run([
      ...repairArgv(archivedError.hint),
      ...ACTOR,
      "--json",
    ]);
    expect(repairedArchived.exitCode).toBe(0);
    const archivedRecord = JSON.parse(
      await readFile(
        join(root, ".opum", "tasks", "archive", "tasks", "T-5.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(archivedRecord.aliases).toEqual([]);
    await expect(
      readFile(join(root, ".opum", "tasks", "tasks", "T-5.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect((await run(["task", "list", "--ready", "--json"])).exitCode).toBe(0);
  });
});

test("OTSK-691: createTaskLinkSession.apply names the alias owner for a proposed colliding alias", () => {
  const first = createTask("T-1", { title: "A", aliases: ["shared"] });
  const second = createTask("T-2", { title: "B" });
  const session = createTaskLinkSession([first, second]);
  let caught: unknown;
  try {
    session.apply({ ...second, aliases: ["shared"] });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("dependency_target_ambiguous");
  expect((caught as { details?: unknown }).details).toEqual({
    code: "dependency_target_ambiguous",
    key: "shared",
    alias: "shared",
    taskIds: ["T-1", "T-2"],
    kind: "alias",
    aliasOwnerId: "T-2",
    claims: [
      { taskId: "T-1", value: "shared", source: "alias" },
      { taskId: "T-2", value: "shared", source: "alias" },
    ],
  });
});

import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { questGuides } from "../src/application/agents/guides.ts";
import { commandHelp } from "../src/application/command-help.ts";
import { commandManifest } from "../src/application/command-contract.ts";
import { flagParameter } from "../src/application/command-parameters.ts";
import { foldEditPatch } from "../src/application/tasks/edit-patch.ts";
import { runQuest } from "../src/cli/main.ts";
import type { TaskState } from "../src/domain/tasks/tasks.ts";

/**
 * OTSK-323. `task edit` had an `--add-*` for every list field except
 * `acceptanceCriteria` and `definitionOfDone`, so adding one criterion meant
 * restating the whole `--acceptance-criteria` array -- the one checklist
 * operation that could not follow the task-execution guide's advice to prefer
 * index-addressed edits over whole-list replacement.
 *
 * `--add-ac`/`--add-dod` append unchecked entries at the end of the existing
 * list. Existing items keep their text, order, 1-based `position` and checked
 * state; the guide's position contract therefore keeps holding across an
 * append.
 */

const actor = ["--actor", "person-1", "--actor-kind", "human"] as const;

type Run = (argv: readonly string[]) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}>;

async function withStore(body: (run: Run, store: string) => Promise<void>) {
  const store = await mkdtemp(join(tmpdir(), "otsk323-append-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = store;
  try {
    await body((argv) => runQuest(argv, false), store);
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(store, { recursive: true, force: true });
  }
}

function data(result: { stdout: string }): Record<string, unknown> {
  return (JSON.parse(result.stdout) as { data: Record<string, unknown> }).data;
}

function diagnostic(result: { stderr: string }): Record<string, unknown> {
  return JSON.parse(result.stderr) as Record<string, unknown>;
}

async function view(run: Run, id: string): Promise<Record<string, unknown>> {
  const result = await run(["task", "view", id, "--json"]);
  expect(result.exitCode).toBe(0);
  return data(result);
}

/** 1-based `position` is derived from array order (QCLI-269). */
function item(text: string, checked: boolean, index: number) {
  return { index, position: index + 1, text, checked };
}

async function seed(
  run: Run,
  criteria: readonly string[],
  dod: readonly string[] = [],
): Promise<string> {
  const created = await run([
    "task",
    "create",
    "Append probe",
    "--acceptance-criteria",
    JSON.stringify(criteria),
    "--definition-of-done",
    JSON.stringify(dod),
    ...actor,
    "--json",
  ]);
  expect(created.exitCode).toBe(0);
  return data(created).id as string;
}

function currentTask(
  acceptanceCriteria: TaskState["acceptanceCriteria"],
  definitionOfDone: TaskState["definitionOfDone"] = [],
): TaskState {
  return {
    id: "T-1",
    aliases: [],
    title: "Append probe",
    status: "To Do",
    acceptanceCriteria,
    definitionOfDone,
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
}

test("task edit --add-ac/--add-dod append to an existing checklist without disturbing existing items", async () => {
  await withStore(async (run) => {
    const id = await seed(run, ["first", "second"], ["reviewed"]);
    const checked = await run([
      "task",
      "edit",
      id,
      "--check-ac",
      "1",
      "--check-dod",
      "1",
      ...actor,
      "--json",
    ]);
    expect(checked.exitCode).toBe(0);

    const appended = await run([
      "task",
      "edit",
      id,
      "--add-ac",
      "third",
      "--add-ac",
      "fourth",
      "--add-dod",
      "shipped",
      ...actor,
      "--json",
    ]);
    expect(appended.exitCode).toBe(0);

    // The new entries land at the end, unchecked, in the order the repeated
    // flags were given; "first"/"reviewed" stay checked at position 1.
    const expectedCriteria = [
      item("first", true, 0),
      item("second", false, 1),
      item("third", false, 2),
      item("fourth", false, 3),
    ];
    const expectedDod = [item("reviewed", true, 0), item("shipped", false, 1)];
    expect(data(appended).acceptanceCriteria).toEqual(expectedCriteria);
    expect(data(appended).definitionOfDone).toEqual(expectedDod);

    // Read the record back rather than trusting only the update envelope.
    const viewed = await view(run, id);
    expect(viewed.acceptanceCriteria).toEqual(expectedCriteria);
    expect(viewed.definitionOfDone).toEqual(expectedDod);

    // Position 1 still names the same item after the append, so the
    // index-addressed contract survives it.
    const recheck = await run([
      "task",
      "edit",
      id,
      "--uncheck-ac",
      "1",
      "--check-ac",
      "3",
      ...actor,
      "--json",
    ]);
    expect(recheck.exitCode).toBe(0);
    expect(data(recheck).acceptanceCriteria).toEqual([
      item("first", false, 0),
      item("second", false, 1),
      item("third", true, 2),
      item("fourth", false, 3),
    ]);
  });
});

test("--add-ac and --add-dod work on an empty checklist and take one raw value per occurrence", async () => {
  await withStore(async (run) => {
    const created = await run([
      "task",
      "create",
      "Bare task",
      ...actor,
      "--json",
    ]);
    expect(created.exitCode).toBe(0);
    const id = data(created).id as string;

    // A value that looks like a JSON array is stored as one literal entry,
    // matching --add-plan/--add-note: these are repeatable raw-value flags,
    // not JSON-array flags.
    const added = await run([
      "task",
      "edit",
      id,
      "--add-ac",
      '["not","split"]',
      "--add-ac",
      "second",
      "--add-dod",
      "done",
      ...actor,
      "--json",
    ]);
    expect(added.exitCode).toBe(0);
    expect(data(added).acceptanceCriteria).toEqual([
      item('["not","split"]', false, 0),
      item("second", false, 1),
    ]);
    expect(data(added).definitionOfDone).toEqual([item("done", false, 0)]);
  });
});

test("appends compose with replacement and index operations, and clear stays exclusive", async () => {
  await withStore(async (run) => {
    const id = await seed(run, ["first", "second"], ["reviewed"]);

    // Replace-plus-append composes: the replacement supplies the base and the
    // appended entries follow it (the same rule as --plan/--add-plan).
    const composed = await run([
      "task",
      "edit",
      id,
      "--acceptance-criteria",
      '["base"]',
      "--add-ac",
      "extra",
      "--add-dod",
      "shipped",
      ...actor,
      "--json",
    ]);
    expect(composed.exitCode).toBe(0);
    expect(data(composed).acceptanceCriteria).toEqual([
      item("base", false, 0),
      item("extra", false, 1),
    ]);
    expect(data(composed).definitionOfDone).toEqual([
      item("reviewed", false, 0),
      item("shipped", false, 1),
    ]);

    // Index operations resolve against the existing list, then appended
    // entries follow the survivors.
    const indexed = await run([
      "task",
      "edit",
      id,
      "--check-ac",
      "1",
      "--remove-ac",
      "2",
      "--add-ac",
      "third",
      ...actor,
      "--json",
    ]);
    expect(indexed.exitCode).toBe(0);
    expect(data(indexed).acceptanceCriteria).toEqual([
      item("base", true, 0),
      item("third", false, 1),
    ]);

    // Appended entries are not addressable by position in the same edit: the
    // existing list has length 2, so position 3 is out of range.
    const outOfRange = await run([
      "task",
      "edit",
      id,
      "--check-ac",
      "3",
      "--add-ac",
      "fourth",
      ...actor,
      "--json",
    ]);
    expect(outOfRange.exitCode).toBe(6);
    expect(diagnostic(outOfRange)).toMatchObject({
      error_type: "validation",
      message: "A checklist position does not exist on this task.",
    });

    // Clear is exclusive with an append as it is with replacement/index ops.
    for (const argv of [
      ["--clear-ac", "--add-ac", "x"],
      ["--clear-dod", "--add-dod", "x"],
    ]) {
      const conflicting = await run([
        "task",
        "edit",
        id,
        ...argv,
        ...actor,
        "--json",
      ]);
      expect({ argv, exitCode: conflicting.exitCode }).toEqual({
        argv,
        exitCode: 2,
      });
      expect(diagnostic(conflicting)).toMatchObject({
        error_type: "usage",
        message: expect.stringContaining("--clear-ac/--clear-dod"),
      });
    }

    // Replacement combined with index operations stays refused even when an
    // append accompanies them.
    const replacedAndIndexed = await run([
      "task",
      "edit",
      id,
      "--acceptance-criteria",
      '["replacement"]',
      "--check-ac",
      "1",
      "--add-ac",
      "x",
      ...actor,
      "--json",
    ]);
    expect(replacedAndIndexed.exitCode).toBe(2);
    expect(diagnostic(replacedAndIndexed)).toMatchObject({
      error_type: "usage",
      message: expect.stringContaining(
        "Checklist replacement cannot be combined",
      ),
    });

    // A replacement that would silently clear a checked box is still refused
    // when an append is present too.
    await run(["task", "edit", id, "--check-ac", "1", ...actor, "--json"]);
    const checkedLoss = await run([
      "task",
      "edit",
      id,
      "--acceptance-criteria",
      '["bare replacement"]',
      "--add-ac",
      "x",
      ...actor,
      "--json",
    ]);
    expect(checkedLoss.exitCode).toBe(6);
    expect(diagnostic(checkedLoss)).toMatchObject({
      error_type: "validation",
      message:
        "This checklist replacement would clear a box that is currently checked.",
    });

    // A malformed authored index is still rejected by the domain, not
    // re-indexed by the append.
    const misindexed = await run([
      "task",
      "edit",
      id,
      "--acceptance-criteria",
      '[{"index":3,"text":"wrong slot","checked":false}]',
      "--add-ac",
      "x",
      ...actor,
      "--json",
    ]);
    expect(misindexed.exitCode).toBe(6);
    expect(diagnostic(misindexed)).toMatchObject({
      error_type: "validation",
      message: "check_item_index_mismatch",
    });
  });
});

test("foldEditPatch appends unchecked entries at the end and preserves existing state", () => {
  const current = currentTask(
    [
      { index: 0, text: "first", checked: true },
      { index: 1, text: "second", checked: false },
    ],
    [{ index: 0, text: "reviewed", checked: true }],
  );
  const resolve = (status: string) => status;

  const appended = foldEditPatch(
    current,
    {
      addAcceptanceCriteria: ["third", "fourth"],
      addDefinitionOfDone: ["shipped"],
    },
    resolve,
  );
  expect(appended.acceptanceCriteria).toEqual([
    { index: 0, text: "first", checked: true },
    { index: 1, text: "second", checked: false },
    { index: 2, text: "third", checked: false },
    { index: 3, text: "fourth", checked: false },
  ]);
  expect(appended.definitionOfDone).toEqual([
    { index: 0, text: "reviewed", checked: true },
    { index: 1, text: "shipped", checked: false },
  ]);

  // Replacement-plus-append composes: the replacement supplies the base and
  // the appended entry follows it.
  const composed = foldEditPatch(
    current,
    {
      acceptanceCriteria: [{ index: 0, text: "replacement", checked: true }],
      addAcceptanceCriteria: ["next"],
      addDefinitionOfDone: ["dod two"],
    },
    resolve,
  );
  expect(composed.acceptanceCriteria).toEqual([
    { index: 0, text: "replacement", checked: true },
    { index: 1, text: "next", checked: false },
  ]);
  expect(composed.definitionOfDone).toEqual([
    { index: 0, text: "reviewed", checked: true },
    { index: 1, text: "dod two", checked: false },
  ]);
});

test("foldEditPatch keeps an unknown field on an existing checklist entry when appending", () => {
  const current = currentTask([
    { index: 0, text: "first", checked: false, extra: "kept" },
  ] as unknown as TaskState["acceptanceCriteria"]);
  const resolve = (status: string) => status;

  // Append alone: the existing entry keeps its extra field as it stands.
  const appended = foldEditPatch(
    current,
    { addAcceptanceCriteria: ["second"] },
    resolve,
  );
  expect(appended.acceptanceCriteria).toEqual([
    { index: 0, text: "first", checked: false, extra: "kept" },
    { index: 1, text: "second", checked: false },
  ]);

  // Replacement plus append: the restated entry keeps its extra field too,
  // and the appended entry follows it.
  const replaced = foldEditPatch(
    current,
    {
      acceptanceCriteria: ["first"],
      addAcceptanceCriteria: ["second"],
    },
    resolve,
  );
  expect(replaced.acceptanceCriteria).toEqual([
    { index: 0, text: "first", checked: false, extra: "kept" },
    { index: 1, text: "second", checked: false },
  ]);
});

test("foldEditPatch appends repeated and empty texts as given, also to a list of plain texts", () => {
  const plain = ["first"] as unknown as TaskState["acceptanceCriteria"];
  const appended = foldEditPatch(
    currentTask(plain),
    { addAcceptanceCriteria: ["first", "", "first"] },
    (status: string) => status,
  );
  expect(appended.acceptanceCriteria).toEqual([
    { index: 0, text: "first", checked: false },
    { index: 1, text: "first", checked: false },
    { index: 2, text: "", checked: false },
    { index: 3, text: "first", checked: false },
  ]);
});

test("foldEditPatch refuses replacement with index operations and clear with append", () => {
  const current = currentTask([
    { index: 0, text: "first", checked: false },
    { index: 1, text: "second", checked: false },
  ]);
  const resolve = (status: string) => status;

  expect(() =>
    foldEditPatch(
      current,
      {
        acceptanceCriteria: ["replacement"],
        checkAcceptanceCriteria: [1],
        addAcceptanceCriteria: ["next"],
      },
      resolve,
    ),
  ).toThrow("check_operation_conflict");
  expect(() =>
    foldEditPatch(
      current,
      { clearAcceptanceCriteria: true, addAcceptanceCriteria: ["next"] },
      resolve,
    ),
  ).toThrow("check_operation_conflict");
  expect(() =>
    foldEditPatch(
      current,
      { clearDefinitionOfDone: true, addDefinitionOfDone: ["next"] },
      resolve,
    ),
  ).toThrow("check_operation_conflict");
  expect(() =>
    foldEditPatch(
      current,
      { checkAcceptanceCriteria: [3], addAcceptanceCriteria: ["next"] },
      resolve,
    ),
  ).toThrow("check_index_out_of_range");

  // Index operations compose with append: positions resolve against the
  // existing list, and the appended entry follows the survivors unchecked.
  const indexedAndAppended = foldEditPatch(
    current,
    {
      checkAcceptanceCriteria: [1],
      removeAcceptanceCriteria: [2],
      addAcceptanceCriteria: ["third"],
    },
    resolve,
  );
  expect(indexedAndAppended.acceptanceCriteria).toEqual([
    { index: 0, text: "first", checked: true },
    { index: 1, text: "third", checked: false },
  ]);
});

test("edit-batch appends through the shared fold and types the new patch fields", async () => {
  await withStore(async (run, store) => {
    const id = await seed(run, ["first", "second"], ["reviewed"]);
    const checked = await run([
      "task",
      "edit",
      id,
      "--check-ac",
      "1",
      "--check-dod",
      "1",
      ...actor,
      "--json",
    ]);
    expect(checked.exitCode).toBe(0);

    const operations = join(store, "operations.jsonl");
    await writeFile(
      operations,
      JSON.stringify({
        reference: id,
        operationId: "op-append",
        patch: {
          addAcceptanceCriteria: ["third"],
          addDefinitionOfDone: ["shipped"],
        },
      }),
    );
    const batch = await run([
      "task",
      "edit-batch",
      "--file",
      operations,
      ...actor,
      "--json",
    ]);
    expect(batch.exitCode).toBe(0);
    expect(data(batch).applied).toBe(1);
    const viewed = await view(run, id);
    expect(viewed.acceptanceCriteria).toEqual([
      item("first", true, 0),
      item("second", false, 1),
      item("third", false, 2),
    ]);
    expect(viewed.definitionOfDone).toEqual([
      item("reviewed", true, 0),
      item("shipped", false, 1),
    ]);

    // The batch grammar classifies the append fields as string lists because
    // they are published in the manifest's field vocabulary.
    await writeFile(
      operations,
      JSON.stringify({
        reference: id,
        operationId: "op-bad",
        patch: { addAcceptanceCriteria: "not a list" },
      }),
    );
    const rejected = await run([
      "task",
      "edit-batch",
      "--file",
      operations,
      ...actor,
      "--json",
    ]);
    expect(rejected.exitCode).toBe(2);
    expect(diagnostic(rejected).message).toContain(
      "Invalid list value for patch key addAcceptanceCriteria",
    );
  });
});

test("guide, help and manifest describe the append flags and the position contract", () => {
  const execution =
    questGuides
      .find((guide) => guide.name === "task-execution")
      ?.content.replace(/\s+/g, " ") ?? "";
  expect(execution).toContain("--add-ac");
  expect(execution).toContain("--add-dod");
  expect(execution).toContain("never renumbers existing items");
  expect(execution).toContain("Prefer these operations");
  // The old advice was blanket "prefer them over replacing a whole list"
  // while append had no operation of its own. Append is now named beside the
  // position edits it advised.
  expect(execution).not.toContain("Prefer them over replacing a whole list.");

  const creation =
    questGuides
      .find((guide) => guide.name === "task-creation")
      ?.content.replace(/\s+/g, " ") ?? "";
  expect(creation).toContain("--add-ac");
  expect(creation).toContain("--add-dod");

  expect(commandHelp["task edit"]?.flags).toContain("--add-ac");
  expect(commandHelp["task edit"]?.flags).toContain("--add-dod");
  expect(commandHelp["task edit"]?.summary).toContain("--add-ac/--add-dod");
  expect(commandHelp["task edit"]?.summary).toContain(
    "append one unchecked entry",
  );

  expect(flagParameter("--add-ac", "task edit")).toEqual({
    value: "string",
    repeatable: true,
  });
  expect(flagParameter("--add-dod", "task edit")).toEqual({
    value: "string",
    repeatable: true,
  });

  for (const name of ["task edit", "task edit-batch"]) {
    const entry = commandManifest.commands.find(
      (command) => command.name === name,
    ) as { fields?: readonly string[] } | undefined;
    expect(entry?.fields, `${name} fields`).toContain("addAcceptanceCriteria");
    expect(entry?.fields, `${name} fields`).toContain("addDefinitionOfDone");
  }
});

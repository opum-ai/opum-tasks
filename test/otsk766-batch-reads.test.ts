import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalTaskRepository } from "../src/application/tasks/local-task-repository.ts";
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-766: `task edit-batch` reads the store at most ONCE for a whole batch
 * to learn who the moved tasks were assigned to, and not at all for a
 * person, who is never warned. Counted on `readAll`, the store read --
 * never by time.
 */

const PERSON = ["--actor", "pat", "--actor-kind", "human"] as const;
const AGENT = [
  "--actor",
  "kim",
  "--actor-kind",
  "delegated-agent",
  "--accountable-human",
  "pat",
] as const;

async function withStore(
  body: (
    run: (...argv: string[]) => Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }>,
    json: (...argv: string[]) => Promise<Record<string, unknown>>,
    root: string,
  ) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "otsk766-reads-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = root;
  const run = (...argv: string[]) => runQuest(argv, false);
  try {
    await body(
      run,
      async (...argv) => {
        const result = await run(...argv, "--json");
        expect({ argv, exit: result.exitCode }).toEqual({ argv, exit: 0 });
        return JSON.parse(result.stdout);
      },
      root,
    );
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(root, { recursive: true, force: true });
  }
}

/** One `edit-batch` command, with the store reads it cost counted. */
async function countedReads(
  run: (...argv: string[]) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>,
  argv: readonly string[],
): Promise<number> {
  const reads = spyOn(LocalTaskRepository.prototype, "readAll");
  try {
    const result = await run(...argv);
    expect(result.exitCode).toBe(0);
    return reads.mock.calls.length;
  } finally {
    reads.mockRestore();
  }
}

const movingOperations = [
  { reference: "T-1", patch: { removeAssignees: ["kim"] } },
  { reference: "T-2", patch: { addAssignees: ["kim"] } },
  { reference: "T-3", patch: { removeAssignees: ["other"] } },
];

test("edit-batch reads the store once for a whole batch, and not at all for a person", async () => {
  // Two identical stores: the same batch that moves three assignments runs
  // once as an agent and once as a person. The write itself reads the store
  // the same number of times in both, so the difference is exactly the ONE
  // extra read the agent's batch snapshot costs -- 1, never 3 (one per item),
  // and the person costs 0.
  const counts: number[] = [];
  for (const actor of [PERSON, AGENT]) {
    await withStore(async (run, json, root) => {
      await json("task", "create", "A", "--assignee", "kim", ...PERSON);
      await json("task", "create", "B", "--assignee", "lee", ...PERSON);
      await json("task", "create", "C", "--assignee", "other", ...PERSON);
      const file = join(root, "ops.jsonl");
      await writeFile(
        file,
        movingOperations
          .map((entry, index) =>
            JSON.stringify({ operationId: `op-${index}`, ...entry }),
          )
          .join("\n"),
      );
      counts.push(
        await countedReads(run, [
          "task",
          "edit-batch",
          "--file",
          file,
          ...actor,
        ]),
      );
    });
  }
  const [person, agent] = counts;
  expect({ person, agent, extra: agent - person }).toEqual({
    person,
    agent,
    extra: 1,
  });
});

test("a single edit by a person costs no extra read when it moves an assignment", async () => {
  // Same store and the same write either way; the difference is exactly the
  // read that names who had the task -- which a person never needs.
  const counts: number[] = [];
  for (const moving of [false, true]) {
    await withStore(async (run, json) => {
      await json("task", "create", "A", "--assignee", "kim", ...PERSON);
      counts.push(
        await countedReads(
          run,
          moving
            ? ["task", "edit", "T-1", "--add-assignee", "lee", ...PERSON]
            : ["task", "edit", "T-1", "--title", "B", ...PERSON],
        ),
      );
    });
  }
  const [title, moved] = counts;
  expect({ title, moved, extra: moved - title }).toEqual({
    title,
    moved,
    extra: 0,
  });
});

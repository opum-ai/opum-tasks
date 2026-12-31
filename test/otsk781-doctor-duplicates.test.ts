import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runQuest } from "../src/cli/main.ts";

/** OTSK-781: `doctor` names a duplicate task or draft id once, not twice. */

const task = (id: string, extra: Record<string, unknown> = {}) => ({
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

const draft = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Draft ${id}`,
  labels: [],
  documentation: [],
  ...extra,
});

async function withStore(
  files: Readonly<Record<string, unknown>>,
  body: (
    run: (...argv: string[]) => ReturnType<typeof runQuest>,
  ) => Promise<void>,
) {
  const store = await mkdtemp(join(tmpdir(), "otsk781-doctor-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = store;
  try {
    for (const [path, value] of Object.entries(files)) {
      const target = join(store, ".opum", "tasks", path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, `${JSON.stringify(value)}\n`);
    }
    await body((...argv) => runQuest([...argv, "--json"], false));
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(store, { recursive: true, force: true });
  }
}

test("doctor lists a double task id and a double draft id once each", async () => {
  await withStore(
    {
      "tasks/T-1.json": task("T-1"),
      "completed/T-1.json": task("T-1"),
      "drafts/D-1.json": draft("D-1"),
      "archive/drafts/D-1.json": draft("D-1"),
    },
    async (run) => {
      const doctor = await run("doctor");
      expect(doctor.exitCode).toBe(0);
      const issues = (
        JSON.parse(doctor.stdout) as {
          data: { issues: { code: string; id: string }[] };
        }
      ).data.issues;
      const taskIssues = issues.filter(
        (issue) => issue.code === "task_lifecycle_duplicate_identity",
      );
      const draftIssues = issues.filter(
        (issue) => issue.code === "draft_lifecycle_duplicate_identity",
      );
      expect(taskIssues.map((issue) => issue.id)).toEqual(["T-1"]);
      expect(draftIssues.map((issue) => issue.id)).toEqual(["D-1"]);
    },
  );
});

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runQuest } from "../src/cli/main.ts";
import { COMMAND_NAME } from "../src/domain/command-name.ts";

/** OTSK-781: the doctor hint for a missing question can be copied as printed. */

test("doctor's question_missing hint unblocks the task through the CLI", async () => {
  const store = await mkdtemp(join(tmpdir(), "otsk781-question-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = store;
  try {
    const target = join(store, ".opum", "tasks", "tasks", "T-1.json");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(
      target,
      `${JSON.stringify({
        id: "T-1",
        aliases: [],
        title: "Task T-1",
        status: "To Do",
        acceptanceCriteria: [],
        definitionOfDone: [],
        plan: [],
        implementationNotes: [],
        comments: [],
        labels: [],
        documentation: [],
        dependencies: [],
        blockers: [
          {
            kind: "opened",
            blockId: "Q-1",
            actorId: "human-1",
            at: "2026-12-29T00:00:00.000Z",
            reason: "needs a decision",
          },
        ],
        gates: [],
        gateEvents: [],
      })}\n`,
    );

    const doctor = await runQuest(["doctor", "--json"], false, false);
    expect(doctor.exitCode).toBe(0);
    const issue = (
      JSON.parse(doctor.stdout) as {
        data: { issues: { code: string; hint?: string }[] };
      }
    ).data.issues.find((entry) => entry.code === "question_missing");
    expect(issue?.hint).toBeString();
    const command = issue?.hint?.match(/`([^`]+)`/u)?.[1];
    expect(command).toBeString();
    const tokens = (command as string)
      .replace("<text>", "recovered")
      .replace("<name>", "human-1")
      .split(" ");
    expect(tokens[0]).toBe(COMMAND_NAME);
    const unblocked = await runQuest(
      [...tokens.slice(1), "--json"],
      false,
      false,
    );
    expect(`${unblocked.exitCode} ${unblocked.stderr}`).toStartWith("0 ");
    const next = await runQuest(["doctor", "--json"], false, false);
    expect(next.exitCode).toBe(0);
    expect(
      (JSON.parse(next.stdout) as { data: { healthy: boolean } }).data.healthy,
    ).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(store, { recursive: true, force: true });
  }
});

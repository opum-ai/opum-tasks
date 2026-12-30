import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { answeredSinceLastChange } from "../src/application/tasks/answered.ts";
import type { Question } from "../src/domain/questions/questions.ts";
import type { TaskState } from "../src/domain/tasks/tasks.ts";
import { runCommand } from "./helpers/spawn.ts";

/**
 * OTSK-761 (ODOC-734): `question answer` and `question withdraw` take
 * `--if-revision`, and `task list --answered` shows the tasks whose question
 * was answered and that nobody has touched since.
 */
const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;
const HUMAN = ["--actor", "human-1", "--actor-kind", "human"] as const;

function run(root: string, args: readonly string[]) {
  return runCommand([process.execPath, MAIN, ...args, "--json"], {
    cwd: root,
    stdin: "ignore",
  });
}

function ok(root: string, args: readonly string[]) {
  const result = run(root, args);
  expect({ args, exit: result.exitCode, stderr: result.stderr }).toEqual({
    args,
    exit: 0,
    stderr: result.stderr,
  });
  return JSON.parse(result.stdout).data;
}

async function workspace(body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "tasks-otsk761-"));
  try {
    await Bun.spawn(["git", "init", "-q"], { cwd: root }).exited;
    ok(root, ["init"]);
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function ask(root: string): string {
  return ok(root, [
    "question",
    "ask",
    "--title",
    "Which store?",
    "--option",
    "a=One file::Simple",
    "--option",
    "b=Many files::Mergeable",
    "--recommend",
    "a",
    ...HUMAN,
  ]).id;
}

const answer = (root: string, id: string, ...more: string[]) =>
  run(root, ["question", "answer", id, "--choice", "a", ...HUMAN, ...more]);
const withdraw = (root: string, id: string, ...more: string[]) =>
  run(root, ["question", "withdraw", id, "--reason", "x", ...HUMAN, ...more]);

/** A task In Progress that waits for the given questions. */
function waiting(root: string, ...questions: string[]): string {
  const id = ok(root, ["task", "create", "Subject", ...HUMAN]).id;
  ok(root, ["task", "start", id, ...HUMAN]);
  for (const question of questions)
    ok(root, [
      "task",
      "block",
      id,
      "--question",
      question,
      "--reason",
      "needs a decision",
      ...HUMAN,
    ]);
  return id;
}

const answeredIds = (root: string, ...more: string[]): string[] =>
  ok(root, ["task", "list", "--answered", ...more]).map(
    (task: { id: string }) => task.id,
  );

test("--if-revision: the current revision is accepted, a stale one is exit 5 and writes nothing", async () => {
  await workspace(async (root) => {
    for (const [write, kind] of [
      [answer, "answered"],
      [withdraw, "withdrawn"],
    ] as const) {
      const id = ask(root);
      const file = join(root, ".opum/tasks/questions", `${id}.json`);
      const read = ok(root, ["question", "view", id]).revision;
      expect(read).toMatch(/^[0-9a-f]{64}$/);

      // Somebody else changes a field, one this version has no name for: an
      // address with a login, so the record cleaned for display (OTSK-738)
      // differs from the stored one. The revision must follow the stored one.
      const stored = JSON.parse(await readFile(file, "utf8"));
      await writeFile(
        file,
        `${JSON.stringify({ ...stored, later: "https://made:up@example.com/x" })}\n`,
      );
      const current = ok(root, ["question", "view", id]).revision;
      expect(current).not.toBe(read);

      const before = await readFile(file, "utf8");
      const stale = write(root, id, "--if-revision", read);
      expect(stale.exitCode).toBe(5);
      const failure = JSON.parse(stale.stderr || stale.stdout);
      expect(failure.input).toEqual({
        sentRevision: read,
        actualRevision: current,
      });
      expect(failure.hint).toContain("question view");
      expect(await readFile(file, "utf8")).toBe(before);

      expect(write(root, id, "--if-revision", current).exitCode).toBe(0);
      expect(ok(root, ["question", "view", id]).status).toBe(kind);
      // A stale read of a question that moved on is the conflict, not exit 6.
      expect(write(root, id, "--if-revision", current).exitCode).toBe(5);
      const closed = ok(root, ["question", "view", id]).revision;
      expect(write(root, id, "--if-revision", closed).exitCode).toBe(6);
    }
    // Without the flag nothing changes, and only `view` carries the revision.
    expect(answer(root, ask(root)).exitCode).toBe(0);
    expect(ok(root, ["question", "list"])[0].revision).toBeUndefined();
  });
}, 60_000);

test("--answered: answered after the task's last change, until the next edit", async () => {
  await workspace(async (root) => {
    const first = ask(root);
    const second = ask(root);
    const one = waiting(root, first);
    const two = waiting(root, first, second);
    expect(answeredIds(root)).toEqual([]);

    expect(answer(root, first).exitCode).toBe(0);
    expect(answeredIds(root)).toEqual([one, two]);
    expect(answeredIds(root, "--limit", "1")).toEqual([one]);
    expect(answeredIds(root, "--sort", "id:desc", "--limit", "1")).toEqual([
      two,
    ]);
    expect(ok(root, ["task", "list", "--answered", "--fields", "id"])).toEqual([
      { id: one },
      { id: two },
    ]);

    // A comment is an edit: the task is off.
    ok(root, [
      "task",
      "edit",
      one,
      "--add-comment",
      '[{"id":"c1","authorId":"human-1","body":"seen","createdAt":"2026-12-29T10:00:00.000Z"}]',
      ...HUMAN,
    ]);
    expect(answeredIds(root)).toEqual([two]);
    // The limit is applied after the filter, not before it.
    expect(answeredIds(root, "--limit", "1")).toEqual([two]);

    // Answered before the task's last change does not count, the later does.
    ok(root, ["task", "edit", two, "--title", "Touched", ...HUMAN]);
    expect(answeredIds(root)).toEqual([]);
    expect(answer(root, second).exitCode).toBe(0);
    expect(answeredIds(root)).toEqual([two]);

    expect(
      run(root, ["task", "list", "--answered", "--across-refs"]).exitCode,
    ).toBe(2);
  });
}, 60_000);

test("--answered: not for a paused, unblocked or withdrawn question's task", async () => {
  await workspace(async (root) => {
    const question = ask(root);
    const dropped = ask(root);
    const paused = waiting(root, question);
    ok(root, ["task", "pause", paused, ...HUMAN]);
    const unblocked = waiting(root, question);
    ok(root, [
      "task",
      "unblock",
      unblocked,
      "--question",
      question,
      "--reason",
      "no longer needed",
      ...HUMAN,
    ]);
    waiting(root, dropped);
    const stays = waiting(root, question);
    expect(withdraw(root, dropped).exitCode).toBe(0);
    expect(answer(root, question).exitCode).toBe(0);
    expect(answeredIds(root)).toEqual([stays]);
  });
}, 60_000);

test("--answered: a question file that can't be read is exit 6, not silence", async () => {
  await workspace(async (root) => {
    const first = ask(root);
    const second = ask(root);
    const one = waiting(root, first);
    const two = waiting(root, second);
    expect(answer(root, first).exitCode).toBe(0);
    expect(answer(root, second).exitCode).toBe(0);
    expect(answeredIds(root)).toEqual([one, two]);

    // The file of the second question breaks: its answer can no longer be
    // read, so the list must say so instead of looking complete.
    await writeFile(join(root, ".opum/tasks/questions", `${second}.json`), "{");
    const listed = run(root, ["task", "list", "--answered"]);
    expect(listed.exitCode).toBe(6);
    const envelope = JSON.parse(listed.stdout);
    // The healthy tasks are still listed; only the one whose answer is gone.
    expect(envelope.data.map((task: { id: string }) => task.id)).toEqual([one]);
    expect(envelope.recordProblems.incomplete).toBe(true);

    // Without --answered the same break is a warning, not a refusal.
    const plain = run(root, ["task", "list"]);
    expect(plain.exitCode).toBe(0);
    expect("recordProblems" in JSON.parse(plain.stdout)).toBe(false);
  });
}, 60_000);

test("--answered: the two times are compared strictly, and no time means no order", () => {
  const at = "2026-12-29T10:00:00.000Z";
  const later = "2026-12-29T10:00:00.001Z";
  const questions = [
    { id: "Q-1", status: "answered", answer: { answeredAt: later } },
  ] as unknown as readonly Question[];
  const task = (times: { createdAt?: string; updatedAt?: string }) =>
    ({
      status: "In Progress",
      blockers: [{ kind: "opened", blockId: "Q-1", reason: "r" }],
      ...times,
    }) as unknown as TaskState;
  const listed = (times: { createdAt?: string; updatedAt?: string }) =>
    answeredSinceLastChange([task(times)], questions).length === 1;

  expect(listed({ updatedAt: at })).toBe(true);
  expect(listed({ updatedAt: later })).toBe(false);
  expect(listed({ createdAt: at })).toBe(true);
  expect(listed({ createdAt: at, updatedAt: later })).toBe(false);
  expect(listed({})).toBe(false);
});

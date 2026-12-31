import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { LocalQuestionRepository } from "../src/adapters/questions/local-question-repository.ts";
import { LocalTaskRepository } from "../src/application/tasks/local-task-repository.ts";
import { askAndBlock } from "../src/application/work/ask-and-block.ts";
import {
  contentHash,
  settleWorkJournal,
  takeWorkNotices,
  WORK_JOURNAL,
  writeWhole,
} from "../src/application/work/write-set.ts";
import { COMMAND_NAME } from "../src/domain/command-name.ts";
import { runCommand } from "./helpers/spawn.ts";

/** OTSK-764 (ODOC-734): `question ask --blocks` writes all of it or nothing. */
const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));

// A test that finishes a write in this process leaves its notice behind; the
// next test file would print it.
afterEach(() => void takeWorkNotices());

const HUMAN = ["--actor", "human-1", "--actor-kind", "human"] as const;
const OPTIONS = [
  "--option",
  "a=One::first",
  "--option",
  "b=Two::second",
  "--recommend",
  "a",
  ...HUMAN,
];

function run(root: string, args: readonly string[]) {
  return runCommand([process.execPath, MAIN, ...args, "--json"], {
    cwd: root,
    stdin: "ignore",
  });
}

function ok(root: string, args: readonly string[]) {
  const result = run(root, args);
  expect(`${result.exitCode} ${result.stderr}`).toStartWith("0 ");
  return JSON.parse(result.stdout);
}

const ask = (root: string, ...blocks: string[]) =>
  run(root, [
    "question",
    "ask",
    "--title",
    "Which?",
    ...blocks.flatMap((id) => ["--blocks", id]),
    ...OPTIONS,
  ]);

async function workspace(
  body: (root: string, tasks: readonly [string, string]) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "tasks-otsk764-"));
  try {
    await Bun.spawn(["git", "init", "-q"], { cwd: root }).exited;
    ok(root, ["init"]);
    const create = (title: string): string =>
      ok(root, ["task", "create", title, ...HUMAN]).data.id;
    await body(root, [create("first"), create("second")]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const data = (root: string) => join(root, ".opum/tasks");
const taskFile = (root: string, id: string) =>
  join(data(root), "tasks", `${id}.json`);
const questionFile = (root: string, id = "Q-1") =>
  join(data(root), "questions", `${id}.json`);
const journalLeft = (root: string) =>
  existsSync(join(data(root), WORK_JOURNAL));

/** A valid question record for a planted journal. */
function question(id: string) {
  const at = "2026-12-29T00:00:00.000Z";
  return {
    id,
    title: "Which?",
    options: [
      { key: "a", label: "One", description: "first" },
      { key: "b", label: "Two", description: "second" },
    ],
    recommended: "a",
    status: "open",
    createdAt: at,
    updatedAt: at,
  };
}

/** Replaces `folder` with a link to `outside`: `false` when the platform
 * won't make the link (a Windows junction), and the test skips itself. */
async function linkFolder(folder: string, outside: string): Promise<boolean> {
  await rm(folder, { recursive: true, force: true });
  try {
    await symlink(
      outside,
      folder,
      process.platform === "win32" ? "junction" : "dir",
    );
    return true;
  } catch {
    return false;
  }
}

/** Every file of a folder and its bytes, for a byte-for-byte comparison. */
async function outsideBytes(folder: string): Promise<Record<string, string>> {
  const bytes: Record<string, string> = {};
  for (const name of await readdir(folder))
    bytes[name] = await readFile(join(folder, name), "utf8");
  return bytes;
}

async function blocksOf(root: string, id: string): Promise<string[]> {
  const task = JSON.parse(await readFile(taskFile(root, id), "utf8"));
  return (task.blockers ?? []).map(
    (event: { blockId: string }) => event.blockId,
  );
}

/** Runs the blocked ask and stops it before its `stopAt`th file, returning
 * the refusal of the cut-off write itself. */
async function refusalAt(
  root: string,
  blocks: readonly string[],
  stopAt: number,
): Promise<Error> {
  let step = 0;
  const at = new Date().toISOString();
  return await askAndBlock(
    {
      directory: data(root),
      tasks: new LocalTaskRepository(join(data(root), "tasks")),
      questions: new LocalQuestionRepository(root, ".opum/tasks"),
      step: async (path, content) => {
        if (step++ === stopAt) throw new Error("stopped");
        await writeWhole(path, content);
      },
    },
    {
      id: "Q-1",
      explicit: false,
      input: {
        title: "Which?",
        options: [
          { key: "a", label: "One", description: "first" },
          { key: "b", label: "Two", description: "second" },
        ],
        recommended: "a",
        createdAt: at,
      },
      blocks: [...blocks],
      actorId: "human-1",
    },
  ).then(
    () => new Error("the cut-off write was not refused"),
    (failure: unknown) =>
      failure instanceof Error ? failure : new Error(String(failure)),
  );
}

/** The write is cut off before its `stopAt`th file: 0 is the journal, then
 * the two tasks, then the question. */
async function stopped(
  root: string,
  blocks: readonly string[],
  stopAt: number,
): Promise<void> {
  await expect((await refusalAt(root, blocks, stopAt)).message).toContain(
    "stopped",
  );
}

test("asks and blocks in one step, with today's blocker entry", async () => {
  await workspace(async (root, [one, two]) => {
    const result = ask(root, one, two, one);
    expect(result.exitCode).toBe(0);
    const reply = JSON.parse(result.stdout);
    expect(reply.blocks).toEqual([one, two]);
    expect(reply.data.id).toBe("Q-1");
    expect(await blocksOf(root, one)).toEqual(["Q-1"]);
    expect(await blocksOf(root, two)).toEqual(["Q-1"]);
    expect(journalLeft(root)).toBe(false);
    expect(ok(root, ["task", "list", "--ready"]).data).toEqual([]);
    expect(ok(root, ["doctor"]).data.issues).toEqual([]);
    const plain = JSON.parse(ask(root).stdout);
    expect("blocks" in plain).toBe(false);
  });
}, 60_000);

test("a finished or unknown task refuses, and nothing is written", async () => {
  await workspace(async (root, [one, two]) => {
    ok(root, ["task", "start", two, ...HUMAN]);
    ok(root, ["task", "complete", two, ...HUMAN]);
    const before = await readFile(taskFile(root, one), "utf8");
    const moved = ask(root, one, two);
    expect(moved.exitCode).toBe(6);
    expect(moved.stderr).toContain("is finished");
    // Done, and not yet moved out of the active folder.
    const done = ok(root, ["task", "create", "done", ...HUMAN]).data.id;
    ok(root, ["task", "start", done, ...HUMAN]);
    ok(root, ["task", "edit", done, "--status", "Done", ...HUMAN]);
    expect(existsSync(taskFile(root, done))).toBe(true);
    expect(ask(root, one, done).exitCode).toBe(6);
    expect(ask(root, one, "T-99").exitCode).toBe(3);
    // An archived task is the same refusal, and says so.
    const archived = ok(root, ["task", "create", "archived", ...HUMAN]).data.id;
    await mkdir(join(data(root), "archive", "tasks"), { recursive: true });
    await rename(
      taskFile(root, archived),
      join(data(root), "archive", "tasks", `${archived}.json`),
    );
    const movedOut = ask(root, one, archived);
    expect(movedOut.exitCode).toBe(6);
    expect(movedOut.stderr).toContain("is finished or archived");
    expect(await readFile(taskFile(root, one), "utf8")).toBe(before);
    expect(existsSync(questionFile(root))).toBe(false);
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

test("one broken question file refuses the ask with exit 6, and nothing is written", async () => {
  await workspace(async (root, [one, two]) => {
    ok(root, ["question", "ask", "--title", "Old?", ...OPTIONS]);
    ok(root, ["task", "start", one, ...HUMAN]);
    ok(root, [
      "task",
      "block",
      one,
      "--question",
      "Q-1",
      "--reason",
      "needs a decision",
      ...HUMAN,
    ]);
    await writeFile(questionFile(root), "{");
    const before = await readFile(taskFile(root, one), "utf8");
    // The allocation reads the questions: refused there, before the write.
    const allocated = ask(root, one, two);
    expect(allocated.exitCode).toBe(6);
    // An explicit id skips the allocation: refused at the store's read.
    const named = run(root, [
      "question",
      "ask",
      "--id",
      "Q-9",
      "--title",
      "Which?",
      "--blocks",
      one,
      ...OPTIONS,
    ]);
    expect(named.exitCode).toBe(6);
    // Nothing was written: not the tasks, not a new question, no journal,
    // and the broken file is still what it was.
    expect(await readFile(taskFile(root, one), "utf8")).toBe(before);
    expect(await blocksOf(root, one)).toEqual(["Q-1"]);
    expect(await blocksOf(root, two)).toEqual([]);
    expect(await readFile(questionFile(root), "utf8")).toBe("{");
    expect(existsSync(questionFile(root, "Q-2"))).toBe(false);
    expect(existsSync(questionFile(root, "Q-9"))).toBe(false);
    expect(journalLeft(root)).toBe(false);
    // The read names the broken file and does not call the question missing:
    // a broken question file is its own issue, not a missing one.
    const doctor = ok(root, ["doctor"]).data;
    expect(doctor.healthy).toBe(false);
    expect(doctor.issues).toMatchObject([
      { code: "record_unreadable", id: "Q-1" },
    ]);
    expect(
      doctor.issues.map((issue: { code: string }) => issue.code),
    ).not.toContain("question_missing");
  });
}, 60_000);

test("stopped at every write, the next write finishes it", async () => {
  for (const stopAt of [0, 1, 2, 3])
    for (const next of ["task", "question", "library"])
      await workspace(async (root, [one, two]) => {
        await stopped(root, [one, two], stopAt);
        expect(journalLeft(root)).toBe(stopAt > 0);
        expect(existsSync(questionFile(root))).toBe(false);
        if (next === "library")
          await new LocalTaskRepository(
            join(data(root), "tasks"),
          ).probeWriteLock();
        else if (next === "task")
          ok(root, ["task", "create", "third", ...HUMAN]);
        // Any question write: this one needs Q-1 to have been finished.
        else
          expect(
            run(root, [
              "question",
              "withdraw",
              "Q-1",
              "--reason",
              "x",
              ...HUMAN,
            ]).exitCode,
          ).toBe(stopAt > 0 ? 0 : 3);
        const written = stopAt > 0;
        expect(journalLeft(root)).toBe(false);
        expect(existsSync(questionFile(root))).toBe(written);
        for (const id of [one, two])
          expect(await blocksOf(root, id)).toEqual(written ? ["Q-1"] : []);
      });
}, 120_000);

test("a plain ask after a stop takes the next id", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 1);
    expect(JSON.parse(ask(root).stdout).data.id).toBe("Q-2");
    expect(await blocksOf(root, two)).toEqual(["Q-1"]);
  });
}, 60_000);

/** An older version's edit: the file changes and the journal stays. */
async function olderEdit(root: string, id: string): Promise<void> {
  const task = JSON.parse(await readFile(taskFile(root, id), "utf8"));
  await writeFile(
    taskFile(root, id),
    `${JSON.stringify({ ...task, title: "edited by 1.0.x" })}\n`,
  );
}

test("stopped, then a record it still has to write changed: dropped, blocks removed, and the notice says to ask again", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 2);
    await olderEdit(root, two);
    const next = run(root, ["task", "create", "third", ...HUMAN]);
    expect(next.stderr).toContain("Q-1 was dropped");
    expect(next.stderr).toContain("was not asked");
    expect(next.stderr).toContain("no task waits");
    expect(next.stderr).toContain(
      "if you haven't asked it again already, ask it again",
    );
    expect(next.stderr).not.toContain(`${COMMAND_NAME} task unblock`);
    expect(journalLeft(root)).toBe(false);
    expect(existsSync(questionFile(root))).toBe(false);
    // The block the first task already had is taken out again, and the
    // older edit of the second is kept.
    expect(await blocksOf(root, one)).toEqual([]);
    expect(await blocksOf(root, two)).toEqual([]);
    expect(await readFile(taskFile(root, two), "utf8")).toContain(
      "edited by 1.0.x",
    );
    expect(ok(root, ["doctor"]).data.issues).toEqual([]);
    // The same id can be asked again for both.
    expect(ask(root, one, two).exitCode).toBe(0);
    expect(await blocksOf(root, one)).toEqual(["Q-1"]);
    expect(await blocksOf(root, two)).toEqual(["Q-1"]);
    expect(ok(root, ["doctor"]).data.issues).toEqual([]);
  });
}, 60_000);

test("a repeated ask that settles a dropped unfinished write does not say to ask again unconditionally", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 2);
    await olderEdit(root, two);
    const next = ask(root, one, two);
    expect(next.exitCode).toBe(0);
    expect(next.stderr).toContain("was not asked");
    expect(next.stderr).toContain("no task waits");
    expect(next.stderr).toContain(
      "if you haven't asked it again already, ask it again",
    );
    expect(next.stderr).not.toContain("; ask again.");
    expect(JSON.parse(next.stdout).data.id).toBe("Q-1");
    expect(await blocksOf(root, one)).toEqual(["Q-1"]);
    expect(await blocksOf(root, two)).toEqual(["Q-1"]);
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

test("stopped, then an edit of a task that has its block: still finished", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 2);
    await olderEdit(root, one);
    ok(root, ["task", "create", "third", ...HUMAN]);
    expect(existsSync(questionFile(root))).toBe(true);
    expect(await blocksOf(root, two)).toEqual(["Q-1"]);
    expect(await readFile(taskFile(root, one), "utf8")).toContain("1.0.x");
  });
}, 60_000);

test("a journal that names another place is refused and kept", async () => {
  await workspace(async (root) => {
    await mkdir(data(root), { recursive: true });
    await writeFile(
      join(data(root), WORK_JOURNAL),
      JSON.stringify({
        schemaVersion: 1,
        question: "Q-1",
        at: "2026-12-29T00:00:00.000Z",
        writes: [{ path: "tasks/../../x.json", before: null, content: "{}" }],
      }),
    );
    expect(run(root, ["task", "create", "x", ...HUMAN]).exitCode).toBe(6);
    expect(journalLeft(root)).toBe(true);
    expect(existsSync(join(root, ".opum/x.json"))).toBe(false);
  });
}, 60_000);

/** A journal file, as a copied repository might carry one. */
async function plantedJournal(
  root: string,
  writes: readonly {
    path: string;
    before: string | null;
    content: string;
  }[],
  question = "Q-1",
): Promise<void> {
  await writeFile(
    join(data(root), WORK_JOURNAL),
    `${JSON.stringify({
      schemaVersion: 1,
      question,
      at: "2026-12-29T00:00:00.000Z",
      writes,
    })}\n`,
  );
}

/** A reply with the per-run timestamps removed, for two runs of one command. */
function withoutTimestamps(stdout: string): string {
  const envelope = JSON.parse(stdout) as { data?: Record<string, unknown> };
  if (envelope.data) {
    delete envelope.data.createdAt;
    delete envelope.data.updatedAt;
  }
  return JSON.stringify(envelope);
}

test("a journal that names a non-record file is refused, and nothing is written", async () => {
  await workspace(async (root, [one, two]) => {
    // `tasks/settings.json` is not a task record path.
    await plantedJournal(root, [
      { path: "tasks/settings.json", before: null, content: "{}" },
    ]);
    const settings = run(root, ["task", "create", "x", ...HUMAN]);
    expect(settings.exitCode).toBe(6);
    expect(settings.stderr).toContain("invalid_work_journal");
    expect(existsSync(join(data(root), "tasks", "settings.json"))).toBe(false);
    expect(existsSync(taskFile(root, "T-3"))).toBe(false);
    expect(journalLeft(root)).toBe(true);
    // `tasks/T-8.json` is a task path, but the content is no task record.
    await plantedJournal(root, [
      {
        path: "tasks/T-8.json",
        before: contentHash("no task"),
        content: `${JSON.stringify({ title: "no task" })}\n`,
      },
      {
        path: "questions/Q-1.json",
        before: null,
        content: `${JSON.stringify(question("Q-1"))}\n`,
      },
    ]);
    const noTask = run(root, ["task", "create", "x", ...HUMAN]);
    expect(noTask.exitCode).toBe(6);
    expect(noTask.stderr).toContain("invalid_work_journal");
    expect(existsSync(join(data(root), "tasks", "T-8.json"))).toBe(false);
    expect(journalLeft(root)).toBe(true);
  });
}, 60_000);

test("a journal through a linked tasks folder leaves the outside folder unchanged", async () => {
  await workspace(async (root, [one]) => {
    const outside = await mkdtemp(join(tmpdir(), "otsk764-outside-"));
    try {
      // Both writes are valid records in the form an ask writes, so the link
      // is what is refused: a new file would land outside, and a replaced one
      // would change there.
      const base = JSON.parse(await readFile(taskFile(root, one), "utf8"));
      const planted = JSON.stringify({ ...base, id: "T-8", title: "planted" });
      const replaced = JSON.stringify({ ...base, id: "T-9", title: "outside" });
      await writeFile(join(outside, "T-9.json"), replaced);
      if (!(await linkFolder(join(data(root), "tasks"), outside))) return;
      const before = await outsideBytes(outside);
      await plantedJournal(root, [
        {
          path: "tasks/T-8.json",
          before: contentHash("not there"),
          content: `${planted}\n`,
        },
        {
          path: "tasks/T-9.json",
          before: contentHash(replaced),
          content: `${JSON.stringify({ ...base, id: "T-9", title: "retitled" })}\n`,
        },
        {
          path: "questions/Q-1.json",
          before: null,
          content: `${JSON.stringify(question("Q-1"))}\n`,
        },
      ]);
      const result = run(root, ["task", "create", "x", ...HUMAN]);
      expect(result.exitCode).toBe(6);
      expect(result.stderr).toContain("invalid_work_journal");
      expect(result.stderr).toContain("tasks folder");
      expect(await outsideBytes(outside)).toEqual(before);
      expect(journalLeft(root)).toBe(true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
}, 60_000);

test("a journal through a linked questions folder leaves the outside folder unchanged", async () => {
  await workspace(async (root, [one]) => {
    const outside = await mkdtemp(join(tmpdir(), "otsk764-questions-outside-"));
    try {
      const current = await readFile(taskFile(root, one), "utf8");
      const task = JSON.parse(current);
      if (!(await linkFolder(join(data(root), "questions"), outside))) return;
      await plantedJournal(
        root,
        [
          {
            path: `tasks/${one}.json`,
            before: contentHash(current),
            content: `${JSON.stringify({ ...task, title: "retitled" })}\n`,
          },
          {
            path: "questions/Q-7.json",
            before: null,
            content: `${JSON.stringify(question("Q-7"))}\n`,
          },
        ],
        "Q-7",
      );
      const result = run(root, ["task", "create", "x", ...HUMAN]);
      expect(result.exitCode).toBe(6);
      expect(result.stderr).toContain("invalid_work_journal");
      expect(result.stderr).toContain("questions folder");
      expect(await outsideBytes(outside)).toEqual({});
      expect(await readFile(taskFile(root, one), "utf8")).toBe(current);
      expect(journalLeft(root)).toBe(true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
}, 60_000);

test("a bad questions folder with a journal is refused before the locks, naming the folder", async () => {
  await workspace(async (root, [one]) => {
    const text = await readFile(taskFile(root, one), "utf8");
    const planted = async () =>
      plantedJournal(root, [
        {
          path: `tasks/${one}.json`,
          before: contentHash(text),
          content: `${JSON.stringify({ ...JSON.parse(text), title: "retitled" })}\n`,
        },
        {
          path: "questions/Q-1.json",
          before: null,
          content: `${JSON.stringify(question("Q-1"))}\n`,
        },
      ]);
    // A link to the tasks folder: the folder refusal at once, never a 2 s
    // wait on a lock that only looks held through the link.
    await planted();
    if (
      !(await linkFolder(
        join(data(root), "questions"),
        join(data(root), "tasks"),
      ))
    )
      return;
    const linked = run(root, ["task", "create", "x", ...HUMAN]);
    expect(linked.exitCode).toBe(6);
    expect(linked.stderr).toContain("invalid_work_journal");
    expect(linked.stderr).toContain("questions folder");
    expect(linked.stderr).toContain(`move .opum/tasks/${WORK_JOURNAL} away`);
    expect(existsSync(taskFile(root, "T-3"))).toBe(false);
    expect(await readFile(taskFile(root, one), "utf8")).toBe(text);
    expect(journalLeft(root)).toBe(true);
    expect(ok(root, ["doctor"]).data.issues[0]).toMatchObject({
      code: "work_unfinished",
      file: expect.stringContaining(WORK_JOURNAL),
    });
    await rm(join(data(root), "questions"), { force: true });
    await rm(join(data(root), WORK_JOURNAL), { force: true });
    // A link to nowhere is the same refusal.
    await planted();
    if (
      !(await linkFolder(join(data(root), "questions"), join(root, "nowhere")))
    )
      return;
    const dangling = run(root, ["task", "create", "x", ...HUMAN]);
    expect(dangling.exitCode).toBe(6);
    expect(dangling.stderr).toContain("invalid_work_journal");
    expect(dangling.stderr).toContain("questions folder");
    expect(existsSync(taskFile(root, "T-3"))).toBe(false);
    expect(journalLeft(root)).toBe(true);
    await rm(join(data(root), "questions"), { force: true });
    await rm(join(data(root), WORK_JOURNAL), { force: true });
    // A plain file in the folder's place is refused too: nothing is written,
    // the journal stays, and doctor still names the journal.
    await planted();
    await writeFile(join(data(root), "questions"), "plain file");
    const plain = run(root, ["task", "create", "x", ...HUMAN]);
    expect(plain.exitCode).toBe(6);
    expect(plain.stderr).toContain("questions");
    expect(existsSync(taskFile(root, "T-3"))).toBe(false);
    expect(await readFile(taskFile(root, one), "utf8")).toBe(text);
    expect(journalLeft(root)).toBe(true);
    expect(ok(root, ["doctor"]).data.issues[0]).toMatchObject({
      code: "work_unfinished",
      file: expect.stringContaining(WORK_JOURNAL),
    });
  });
}, 60_000);

test("an ask into a linked folder refuses before it writes its journal", async () => {
  await workspace(async (root, [one]) => {
    const outside = await mkdtemp(join(tmpdir(), "otsk764-ask-outside-"));
    try {
      // The linked tasks folder holds the task the ask blocks, so the ask
      // reaches the write; the folder check refuses it there.
      await writeFile(
        join(outside, `${one}.json`),
        await readFile(taskFile(root, one), "utf8"),
      );
      if (!(await linkFolder(join(data(root), "tasks"), outside))) return;
      const before = await outsideBytes(outside);
      const result = ask(root, one);
      expect(result.exitCode).toBe(6);
      expect(result.stderr).toContain("invalid_work_journal");
      expect(result.stderr).toContain("tasks folder");
      expect(await outsideBytes(outside)).toEqual(before);
      expect(journalLeft(root)).toBe(false);
      expect(existsSync(questionFile(root))).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
  // The questions folder is the same refusal.
  await workspace(async (root, [one]) => {
    const outside = await mkdtemp(
      join(tmpdir(), "otsk764-ask-questions-outside-"),
    );
    try {
      if (!(await linkFolder(join(data(root), "questions"), outside))) return;
      const result = ask(root, one);
      expect(result.exitCode).toBe(6);
      expect(result.stderr).toContain("invalid_work_journal");
      expect(result.stderr).toContain("questions folder");
      expect(await outsideBytes(outside)).toEqual({});
      expect(journalLeft(root)).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
}, 60_000);

test("a journal whose writes are not the form an ask writes is refused", async () => {
  await workspace(async (root, [one]) => {
    const text = await readFile(taskFile(root, one), "utf8");
    const current = JSON.parse(text);
    const taskWrite = {
      path: `tasks/${one}.json`,
      before: contentHash(text),
      content: `${JSON.stringify({ ...current, title: "retitled" })}\n`,
    };
    const questionWrite = {
      path: "questions/Q-1.json",
      before: null,
      content: `${JSON.stringify(question("Q-1"))}\n`,
    };
    const refused = async (stderr: string) => {
      expect(stderr).toContain("invalid_work_journal");
      expect(await readFile(taskFile(root, one), "utf8")).toBe(text);
      expect(existsSync(questionFile(root))).toBe(false);
      expect(existsSync(taskFile(root, "T-3"))).toBe(false);
      expect(journalLeft(root)).toBe(true);
    };
    // No writes at all.
    await plantedJournal(root, []);
    await refused(run(root, ["task", "create", "x", ...HUMAN]).stderr);
    // Tasks without the question.
    await plantedJournal(root, [taskWrite]);
    await refused(run(root, ["task", "create", "x", ...HUMAN]).stderr);
    // The same path twice.
    await plantedJournal(root, [taskWrite, taskWrite, questionWrite]);
    await refused(run(root, ["task", "create", "x", ...HUMAN]).stderr);
    // A task write without the hash of what was there.
    await plantedJournal(root, [{ ...taskWrite, before: null }, questionWrite]);
    await refused(run(root, ["task", "create", "x", ...HUMAN]).stderr);
    // A task write that names another task's file.
    await plantedJournal(root, [
      { ...taskWrite, path: "tasks/T-8.json" },
      questionWrite,
    ]);
    await refused(run(root, ["task", "create", "x", ...HUMAN]).stderr);
    expect(existsSync(join(data(root), "tasks", "T-8.json"))).toBe(false);
    // A question write that is not the journal's question.
    await plantedJournal(root, [
      {
        path: "questions/Q-2.json",
        before: null,
        content: `${JSON.stringify(question("Q-2"))}\n`,
      },
    ]);
    await refused(run(root, ["task", "create", "x", ...HUMAN]).stderr);
    expect(existsSync(questionFile(root, "Q-2"))).toBe(false);
    // The question write with a hash of what was there: an ask writes none.
    await plantedJournal(root, [
      { ...questionWrite, before: contentHash("had been there") },
    ]);
    await refused(run(root, ["task", "create", "x", ...HUMAN]).stderr);
  });
}, 60_000);

test("a journal for an archived or completed task is dropped, before any write", async () => {
  await workspace(async (root, [one, two]) => {
    const text = await readFile(taskFile(root, two), "utf8");
    const current = JSON.parse(text);
    // Archived: the file lives in another folder of the store. The write is
    // dropped with a warning, and nothing is written back into `tasks`.
    await mkdir(join(data(root), "archive", "tasks"), { recursive: true });
    await rename(
      taskFile(root, two),
      join(data(root), "archive", "tasks", `${two}.json`),
    );
    await plantedJournal(root, [
      {
        path: `tasks/${two}.json`,
        before: contentHash(text),
        content: `${JSON.stringify({ ...current, title: "back" })}\n`,
      },
      {
        path: "questions/Q-1.json",
        before: null,
        content: `${JSON.stringify(question("Q-1"))}\n`,
      },
    ]);
    const next = run(root, ["task", "create", "third", ...HUMAN]);
    expect(next.exitCode).toBe(0);
    expect(next.stderr).toContain("Q-1 was dropped");
    expect(next.stderr).toContain(`tasks/${two}.json`);
    // The archived file is unchanged byte for byte, no file for the task is
    // written back into `tasks`, no question appears, the journal is gone,
    // and the store still reads: the duplicate identity never happened.
    expect(
      await readFile(
        join(data(root), "archive", "tasks", `${two}.json`),
        "utf8",
      ),
    ).toBe(text);
    expect(existsSync(taskFile(root, two))).toBe(false);
    expect(existsSync(questionFile(root))).toBe(false);
    expect(journalLeft(root)).toBe(false);
    ok(root, ["task", "list"]);
    // Completed: a closed task lives in `completed`, and the drop is the same.
    const closed = ok(root, ["task", "create", "closed", ...HUMAN]).data.id;
    ok(root, ["task", "close", closed, "--resolution", "wont-do", ...HUMAN]);
    const closedText = await readFile(
      join(data(root), "completed", `${closed}.json`),
      "utf8",
    );
    const closedTask = JSON.parse(closedText);
    await plantedJournal(root, [
      {
        path: `tasks/${closed}.json`,
        before: contentHash(closedText),
        content: `${JSON.stringify({ ...closedTask, title: "back" })}\n`,
      },
      {
        path: "questions/Q-1.json",
        before: null,
        content: `${JSON.stringify(question("Q-1"))}\n`,
      },
    ]);
    const also = run(root, ["task", "create", "fourth", ...HUMAN]);
    expect(also.exitCode).toBe(0);
    expect(also.stderr).toContain("Q-1 was dropped");
    expect(also.stderr).toContain(`tasks/${closed}.json`);
    expect(
      await readFile(join(data(root), "completed", `${closed}.json`), "utf8"),
    ).toBe(closedText);
    expect(existsSync(taskFile(root, closed))).toBe(false);
    expect(existsSync(questionFile(root))).toBe(false);
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

test("a journal whose task file is a folder is refused, naming the file", async () => {
  await workspace(async (root, [one, two]) => {
    const text = await readFile(taskFile(root, two), "utf8");
    await rm(taskFile(root, two), { force: true });
    await mkdir(taskFile(root, two));
    await plantedJournal(root, [
      {
        path: `tasks/${two}.json`,
        before: contentHash(text),
        content: `${JSON.stringify({ ...JSON.parse(text), title: "retitled" })}\n`,
      },
      {
        path: "questions/Q-1.json",
        before: null,
        content: `${JSON.stringify(question("Q-1"))}\n`,
      },
    ]);
    const result = run(root, ["task", "create", "x", ...HUMAN]);
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("invalid_work_journal");
    expect(result.stderr).toContain(`tasks/${two}.json`);
    expect(existsSync(taskFile(root, "T-3"))).toBe(false);
    expect(journalLeft(root)).toBe(true);
    // doctor names both files: the journal, and the folder where the file was.
    const doctor = ok(root, ["doctor"]).data;
    expect(doctor.issues).toMatchObject([
      { code: "work_unfinished", file: expect.stringContaining(WORK_JOURNAL) },
      {
        code: "record_unreadable",
        file: expect.stringContaining(`${two}.json`),
      },
    ]);
  });
}, 60_000);

test("a journal that is a folder refuses every write and names the journal", async () => {
  await workspace(async (root) => {
    await mkdir(join(data(root), WORK_JOURNAL));
    const result = run(root, ["task", "create", "x", ...HUMAN]);
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("invalid_work_journal");
    expect(result.stderr).toContain(WORK_JOURNAL);
    expect(existsSync(taskFile(root, "T-3"))).toBe(false);
    // doctor reports the journal as an issue, never the read error.
    const doctor = ok(root, ["doctor"]).data;
    expect(doctor.healthy).toBe(false);
    expect(doctor.issues).toMatchObject([
      {
        code: "work_unfinished",
        file: expect.stringContaining(WORK_JOURNAL),
      },
    ]);
    expect(doctor.issues[0].question).toBeUndefined();
  });
}, 60_000);

test("a block cleared since is not said to wait", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 2);
    // The block on the first task is cleared, by hand, so no write settles
    // the journal first.
    const cleared = JSON.parse(await readFile(taskFile(root, one), "utf8"));
    await writeFile(
      taskFile(root, one),
      `${JSON.stringify({
        ...cleared,
        blockers: [
          ...cleared.blockers,
          {
            kind: "cleared",
            blockId: "Q-1",
            actorId: "human-1",
            at: "2026-12-29T00:00:00.000Z",
            reason: "no longer waits",
          },
        ],
      })}\n`,
    );
    const next = run(root, ["task", "create", "third", ...HUMAN]);
    expect(next.exitCode).toBe(0);
    expect(next.stderr).toContain("Q-1 was dropped");
    expect(next.stderr).not.toContain("waits for Q-1 already");
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

test("a journal whose question is no question id is refused, and its characters stay off stderr", async () => {
  await workspace(async (root, [one, two]) => {
    const current = await readFile(taskFile(root, one), "utf8");
    await plantedJournal(
      root,
      [
        {
          path: `tasks/${one}.json`,
          before: contentHash(current),
          content: `${JSON.stringify({
            ...JSON.parse(current),
            title: "retitled",
          })}\n`,
        },
      ],
      `Q-1\u001b\nx`,
    );
    const result = run(root, ["task", "create", "x", ...HUMAN]);
    expect(result.exitCode).toBe(6);
    const stderr = result.stderr.replace(/\n$/u, "");
    expect(stderr).not.toContain("\u001b");
    expect(stderr).not.toContain("\n");
    expect(await readFile(taskFile(root, one), "utf8")).toBe(current);
    expect(journalLeft(root)).toBe(true);
  });
}, 60_000);

test("a stop at the question says it is only partly written; the next write finishes it cleanly", async () => {
  await workspace(async (root, [one, two]) => {
    const refusal = await refusalAt(root, [one, two], 3);
    expect(refusal.message).toContain("work_unfinished");
    expect(refusal.message).toContain("only partly written");
    expect(refusal.message).toContain(
      "the next command that writes finishes it",
    );
    expect(refusal.message).toContain("Don't ask it again");
    expect(journalLeft(root)).toBe(true);
    expect(existsSync(questionFile(root))).toBe(false);
    const next = run(root, ["task", "create", "third", ...HUMAN]);
    expect(next.exitCode).toBe(0);
    expect(next.stderr).toContain("Notice: question Q-1 was finished now");
    expect(next.stderr).toContain("Don't ask it again");
    expect(next.stdout).not.toContain("finished now");
    expect(existsSync(questionFile(root))).toBe(true);
    expect(journalLeft(root)).toBe(false);
    expect(await blocksOf(root, one)).toEqual(["Q-1"]);
    expect(await blocksOf(root, two)).toEqual(["Q-1"]);
    // The notice is on stderr; stdout is the same as without a journal.
    await workspace(async (fresh) => {
      const plain = run(fresh, ["task", "create", "third", ...HUMAN]);
      expect(plain.exitCode).toBe(0);
      expect(withoutTimestamps(plain.stdout)).toBe(
        withoutTimestamps(next.stdout),
      );
    });
  });
}, 60_000);

test("doctor names a journal cut off at the second write, and no question is missing", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 2);
    const doctor = ok(root, ["doctor"]).data;
    expect(doctor.healthy).toBe(false);
    expect(doctor.issues).toMatchObject([
      {
        code: "work_unfinished",
        question: "Q-1",
        file: expect.stringContaining(WORK_JOURNAL),
      },
    ]);
    expect(
      doctor.issues.map((issue: { code: string }) => issue.code),
    ).not.toContain("question_missing");
  });
}, 60_000);

test("doctor names a journal it can't read, with the file and the remedy", async () => {
  await workspace(async (root) => {
    await writeFile(join(data(root), WORK_JOURNAL), "{");
    const doctor = ok(root, ["doctor"]).data;
    expect(doctor.healthy).toBe(false);
    expect(doctor.issues).toMatchObject([
      {
        code: "work_unfinished",
        file: expect.stringContaining(WORK_JOURNAL),
        problem:
          "isn't a journal this version can finish, so every write is refused",
        hint: "Update Opum Tasks if a newer version wrote it; otherwise move the file away.",
      },
    ]);
    expect(doctor.issues[0].question).toBeUndefined();
  });
}, 60_000);

test.skipIf(process.platform === "win32" || (process.getuid?.() ?? 0) === 0)(
  "an unopenable questions folder is record_unreadable, not question_missing",
  async () => {
    await workspace(async (root, [one, two]) => {
      ok(root, ["question", "ask", "--title", "Old?", ...OPTIONS]);
      ok(root, ["task", "start", one, ...HUMAN]);
      ok(root, [
        "task",
        "block",
        one,
        "--question",
        "Q-1",
        "--reason",
        "needs a decision",
        ...HUMAN,
      ]);
      const questions = join(data(root), "questions");
      await mkdir(questions, { recursive: true });
      await chmod(questions, 0o000);
      try {
        const doctor = ok(root, ["doctor"]).data;
        expect(
          doctor.issues.map((issue: { code: string }) => issue.code),
        ).not.toContain("question_missing");
        expect(doctor.issues).toMatchObject([
          {
            code: "record_unreadable",
            file: expect.stringContaining("questions"),
          },
        ]);
      } finally {
        await chmod(questions, 0o755);
      }
    });
  },
  60_000,
);

test("a question file that changed is dropped, the blocks are removed, and the notice says to ask again", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 3);
    const at = "2026-12-29T00:00:00.000Z";
    await writeFile(
      questionFile(root),
      `${JSON.stringify({
        id: "Q-1",
        title: "another text",
        options: [
          { key: "a", label: "One", description: "first" },
          { key: "b", label: "Two", description: "second" },
        ],
        recommended: "a",
        status: "open",
        createdAt: at,
        updatedAt: at,
      })}\n`,
    );
    const next = run(root, ["task", "create", "third", ...HUMAN]);
    expect(next.exitCode).toBe(0);
    expect(next.stderr).toContain("Q-1 was dropped");
    expect(next.stderr).toContain("was not asked");
    expect(next.stderr).toContain("no task waits");
    expect(next.stderr).toContain(
      "if you haven't asked it again already, ask it again",
    );
    expect(next.stderr).not.toContain(`${COMMAND_NAME} task unblock`);
    // The other text stays, and the blocks the operation set are taken out.
    expect(await readFile(questionFile(root), "utf8")).toContain(
      "another text",
    );
    expect(await blocksOf(root, two)).toEqual([]);
    expect(await blocksOf(root, one)).toEqual([]);
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

test("a journal whose planned record is newer is refused as drift, naming the journal", async () => {
  await workspace(async (root, [one, two]) => {
    const text = await readFile(taskFile(root, one), "utf8");
    const current = JSON.parse(text);
    await plantedJournal(root, [
      {
        path: `tasks/${one}.json`,
        before: contentHash(text),
        content: `${JSON.stringify({ ...current, schemaVersion: 99 })}\n`,
      },
      {
        path: "questions/Q-1.json",
        before: null,
        content: `${JSON.stringify(question("Q-1"))}\n`,
      },
    ]);
    const result = run(root, ["task", "create", "x", ...HUMAN]);
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("drift");
    expect(result.stderr).toContain("schemaVersion 99");
    // The mark is in the journal's text, so the journal is named, not the
    // task file that is fine.
    expect(result.stderr).toContain(WORK_JOURNAL);
    expect(result.stderr).not.toContain(`${one}.json has schemaVersion`);
    expect(existsSync(taskFile(root, "T-3"))).toBe(false);
    expect(journalLeft(root)).toBe(true);
    // doctor agrees: every write is refused, and says what to do.
    const doctor = ok(root, ["doctor"]).data;
    expect(doctor.issues).toMatchObject([
      {
        code: "work_unfinished",
        file: expect.stringContaining(WORK_JOURNAL),
        problem:
          "isn't a journal this version can finish, so every write is refused",
      },
    ]);
    expect(doctor.issues[0].question).toBeUndefined();
  });
}, 60_000);

test("a file a stopped write still has to reach, newer on disk: refused as drift", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 2);
    const stored = JSON.parse(await readFile(taskFile(root, two), "utf8"));
    await writeFile(
      taskFile(root, two),
      `${JSON.stringify({ ...stored, schemaVersion: 99 })}\n`,
    );
    const next = run(root, ["task", "create", "third", ...HUMAN]);
    expect(next.exitCode).toBe(6);
    expect(next.stderr).toContain("drift");
    expect(next.stderr).toContain("schemaVersion 99");
    expect(next.stderr).toContain(`tasks/${two}.json`);
    expect(existsSync(questionFile(root))).toBe(false);
    expect(journalLeft(root)).toBe(true);
  });
}, 60_000);

test("asking for a newer task record is refused as drift", async () => {
  await workspace(async (root, [one, two]) => {
    const stored = JSON.parse(await readFile(taskFile(root, one), "utf8"));
    await writeFile(
      taskFile(root, one),
      `${JSON.stringify({ ...stored, schemaVersion: 99 })}\n`,
    );
    const asked = ask(root, one, two);
    expect(asked.exitCode).toBe(6);
    expect(asked.stderr).toContain("drift");
    expect(asked.stderr).toContain("schemaVersion 99");
    expect(existsSync(questionFile(root))).toBe(false);
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

test("two asks at once leave one consistent result", async () => {
  await workspace(async (root, [one, two]) => {
    const spawn = () =>
      Bun.spawn(
        [
          process.execPath,
          MAIN,
          "question",
          "ask",
          "--title",
          "Which?",
          "--blocks",
          one,
          "--blocks",
          two,
          ...OPTIONS,
          "--json",
        ],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
      ).exited;
    const exits = await Promise.all([spawn(), spawn()]);
    expect(exits).toContain(0);
    for (const exit of exits) expect([0, 5]).toContain(exit);
    const asked = (await readdir(join(data(root), "questions")))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .sort();
    expect(asked.length).toBe(exits.filter((exit) => exit === 0).length);
    for (const id of [one, two])
      expect((await blocksOf(root, id)).sort()).toEqual(asked);
  });
}, 60_000);

test("a question written before the cut-off, a task changed without its block: the block stays and the warning names the task to block", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 2);
    const journal = JSON.parse(
      await readFile(join(data(root), WORK_JOURNAL), "utf8"),
    ) as { writes: { content: string }[] };
    const questionWrite = journal.writes.at(-1) as { content: string };
    await mkdir(join(data(root), "questions"), { recursive: true });
    await writeFile(questionFile(root), questionWrite.content);
    await olderEdit(root, two);
    const next = run(root, ["task", "create", "third", ...HUMAN]);
    expect(next.exitCode).toBe(0);
    expect(next.stderr).toContain("Q-1 was dropped");
    expect(next.stderr).toContain("was asked");
    expect(next.stderr).toContain(
      `${COMMAND_NAME} task block ${two} --question Q-1 --reason <text> --actor <name> --actor-kind human`,
    );
    expect(next.stderr).not.toContain(
      `${COMMAND_NAME} task block ${one} --question Q-1`,
    );
    expect(next.stderr).not.toContain(`${COMMAND_NAME} task unblock`);
    expect(await blocksOf(root, one)).toEqual(["Q-1"]);
    expect(await blocksOf(root, two)).toEqual([]);
    expect(await readFile(taskFile(root, two), "utf8")).toContain(
      "edited by 1.0.x",
    );
    expect(existsSync(questionFile(root))).toBe(true);
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

test("a question written then answered before the journal settled is finished, not dropped", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 3);
    const journal = JSON.parse(
      await readFile(join(data(root), WORK_JOURNAL), "utf8"),
    ) as { writes: { content: string }[] };
    const questionWrite = journal.writes.at(-1) as { content: string };
    const record = JSON.parse(questionWrite.content);
    await mkdir(join(data(root), "questions"), { recursive: true });
    await writeFile(
      questionFile(root),
      `${JSON.stringify({
        ...record,
        status: "answered",
        answer: {
          choice: "a",
          answeredAt: "2026-12-29T01:00:00.000Z",
          actor: "human-1",
        },
      })}\n`,
    );
    const next = run(root, ["task", "create", "third", ...HUMAN]);
    expect(next.exitCode).toBe(0);
    expect(next.stderr).toContain("Notice: question Q-1 was finished now");
    expect(next.stderr).not.toContain("Q-1 was dropped");
    expect(next.stderr).not.toContain(`${COMMAND_NAME} task unblock`);
    expect(await blocksOf(root, one)).toEqual(["Q-1"]);
    expect(await blocksOf(root, two)).toEqual(["Q-1"]);
    expect(existsSync(questionFile(root))).toBe(true);
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

test("question not written: removing the blocks keeps other changes in the tasks", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 2);
    const edited = JSON.parse(await readFile(taskFile(root, one), "utf8"));
    await writeFile(
      taskFile(root, one),
      `${JSON.stringify({
        ...edited,
        title: "keeping this",
        labels: ["kept"],
      })}\n`,
    );
    await olderEdit(root, two);
    const next = run(root, ["task", "create", "third", ...HUMAN]);
    expect(next.exitCode).toBe(0);
    expect(next.stderr).toContain("Q-1 was dropped");
    expect(await blocksOf(root, one)).toEqual([]);
    const kept = JSON.parse(await readFile(taskFile(root, one), "utf8"));
    expect(kept.title).toBe("keeping this");
    expect(kept.labels).toEqual(["kept"]);
    expect(kept.blockers).toEqual([]);
    expect(await readFile(taskFile(root, two), "utf8")).toContain(
      "edited by 1.0.x",
    );
    expect(existsSync(questionFile(root))).toBe(false);
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

test("question not written: a task that can't be changed keeps its unblock warning", async () => {
  await workspace(async (root, [one, two]) => {
    await stopped(root, [one, two], 2);
    await olderEdit(root, two);
    await settleWorkJournal(data(root), {
      step: async (path, content) => {
        if (path.endsWith(`${one}.json`)) throw new Error("cannot write");
        await writeWhole(path, content);
      },
    });
    const notice = takeWorkNotices().join("");
    expect(notice).toContain("Q-1 was dropped");
    expect(notice).toContain(
      `${COMMAND_NAME} task unblock ${one} --question Q-1 --reason <text> --actor <name> --actor-kind human`,
    );
    expect(await blocksOf(root, one)).toEqual(["Q-1"]);
    expect(await blocksOf(root, two)).toEqual([]);
    expect(existsSync(questionFile(root))).toBe(false);
    expect(journalLeft(root)).toBe(false);
  });
}, 60_000);

// Run with the released packages installed under `<dir>/<version>`.
const OLDER = process.env.OPUM_OLDER_TASKS;

test.skipIf(!OLDER)(
  "released versions read the block, and their edits are kept",
  async () => {
    for (const version of ["1.0.0", "1.0.1", "1.0.2"]) {
      const bin = join(
        OLDER as string,
        version,
        "node_modules/@opum-ai/tasks/bin/opum-tasks.cjs",
      );
      const older = (root: string, ...args: string[]) => {
        const result = runCommand(["node", bin, ...args, "--json"], {
          cwd: root,
          stdin: "ignore",
        });
        expect(`${version} ${result.exitCode} ${result.stderr}`).toStartWith(
          `${version} 0 `,
        );
        return JSON.parse(result.stdout).data;
      };
      const retitle = (root: string, id: string) =>
        older(root, "task", "edit", id, "--title", "by older", ...HUMAN);

      await workspace(async (root, [one, two]) => {
        expect(ask(root, one, two).exitCode).toBe(0);
        expect(older(root, "task", "list", "--ready")).toEqual([]);
        retitle(root, one);
        expect(await blocksOf(root, one)).toEqual(["Q-1"]);
      });
      // It edits a task the stopped write still has to reach: dropped.
      await workspace(async (root, [one, two]) => {
        await stopped(root, [one, two], 2);
        retitle(root, two);
        const next = run(root, ["task", "create", "third", ...HUMAN]);
        expect(next.stderr).toContain("Q-1 was dropped");
        expect(await readFile(taskFile(root, two), "utf8")).toContain(
          "by older",
        );
      });
      // It edits a task that has its block already: finished, edit kept.
      await workspace(async (root, [one, two]) => {
        await stopped(root, [one, two], 2);
        retitle(root, one);
        ok(root, ["task", "create", "third", ...HUMAN]);
        expect(existsSync(questionFile(root))).toBe(true);
        expect(await readFile(taskFile(root, one), "utf8")).toContain(
          "by older",
        );
      });
    }
  },
  180_000,
);

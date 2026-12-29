import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runQuest } from "../src/cli/main.ts";
import {
  BOTH_PRESENT_READ_NOTICE,
  BOTH_PRESENT_WRITE_MESSAGE,
} from "../src/domain/data-directory.ts";

/** OTSK-736 / OTSK-737: with both folders, what is only in `.quest/` is named. */

setDefaultTimeout(60_000);

const roots: string[] = [];
const savedStore = process.env.OPUM_TASKS_TASK_STORE;
afterEach(async () => {
  if (savedStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = savedStore;
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const ACTOR = ["--actor", "operator-1", "--actor-kind", "human"];
const OLD = ".quest";
const NEW = ".opum/tasks";
const TOML = 'schemaVersion = 1\nname = "w"\ntaskIdPrefix = "T"\n';
const SECRET = "made-up-token-736-not-a-real-key";

const task = (id: string, extra: object = {}) => ({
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
  dependencies: [],
  blockers: [],
  gates: [],
  gateEvents: [],
  ...extra,
});
const draft = (id: string) => ({
  id,
  title: `Draft ${id}`,
  labels: [],
  documentation: [],
});
const question = (id: string) => ({
  id,
  title: `Question ${id}`,
  options: [
    { key: "a", label: "A", description: "" },
    { key: "b", label: "B", description: "" },
  ],
  recommended: "a",
  status: "open",
});
const milestone = (id: string, title = `Milestone ${id}`) => ({
  id,
  title,
  status: "open",
  taskIds: [],
});
const decision = (id: string) => ({
  id,
  title: `Decision ${id}`,
  outcome: "Undecided",
  status: "proposed",
});

async function temp(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk736-")));
  roots.push(root);
  return root;
}

async function put(root: string, path: string, value: unknown): Promise<void> {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    typeof value === "string" ? value : `${JSON.stringify(value)}\n`,
  );
}

async function both(): Promise<string> {
  const root = await temp();
  await put(root, `${OLD}/workspace.toml`, TOML);
  await put(root, `${NEW}/workspace.toml`, TOML);
  return root;
}

function cli(root: string, ...argv: string[]) {
  process.env.OPUM_TASKS_TASK_STORE = root;
  return runQuest(argv, false, false);
}

async function refusal(root: string) {
  const result = await cli(root, "task", "create", "x", ...ACTOR);
  expect(result.exitCode).toBe(6);
  expect(result.stdout).toBe("");
  return JSON.parse(result.stderr) as {
    error_type: string;
    message: string;
    hint: string;
    input: { reason: string; onlyInOld: string[]; different: string[] };
  };
}

function git(root: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stdout}${result.stderr}`);
  return result.stdout;
}

const commit = (root: string, message: string) => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
};

/** A project moved to the new folder, then an older branch merged in. */
async function merged(silent = true): Promise<string> {
  const root = await temp();
  git(root, "init", "-q", "-b", "main");
  await put(root, `${OLD}/workspace.toml`, TOML);
  await put(
    root,
    `${OLD}/tasks/T-1.json`,
    task("T-1", { $schema: "../../.quest/schemas/task.json" }),
  );
  await put(root, `${OLD}/planning.json`, {
    milestones: [milestone("M-1")],
    decisions: [],
  });
  commit(root, "base");
  git(root, "branch", "old");
  const moved = await cli(root, "migrate");
  expect(moved.exitCode).toBe(0);
  await put(root, `${NEW}/tasks/T-2.json`, task("T-2", { title: "New two" }));
  commit(root, "moved");
  git(root, "checkout", "-q", "old");
  await put(root, `${OLD}/tasks/T-2.json`, task("T-2", { title: "Old two" }));
  await put(root, `${OLD}/tasks/T-3.json`, task("T-3"));
  await put(root, `${OLD}/planning.json`, {
    milestones: [milestone("M-1"), milestone("M-2")],
    decisions: [decision("DEC-1")],
  });
  commit(root, "work on the old branch");
  git(root, "checkout", "-q", "main");
  // By default Git notices the renamed folder here and stops with a conflict.
  // With this setting (or where it does not notice) the merge is silent.
  if (silent) git(root, "config", "merge.directoryRenames", "false");
  if (silent) git(root, "merge", "-q", "--no-edit", "old");
  return root;
}

test("with Git's default setting the merge stops with a conflict", async () => {
  const root = await merged(false);
  let output = "";
  try {
    git(root, "merge", "--no-edit", "old");
  } catch (error) {
    output = (error as Error).message;
  }
  expect(output).toContain("CONFLICT (file location)");
  // Git moves the added files into the new folder; `.quest/` does not come back.
  expect(existsSync(join(root, OLD))).toBe(false);
  expect(git(root, "status", "--porcelain")).toContain(
    "AA .opum/tasks/tasks/T-2.json",
  );
});

test("a real merge brings .quest/ back, and the hint followed to the end loses no record", async () => {
  const root = await merged();
  expect(existsSync(join(root, OLD, "tasks/T-3.json"))).toBe(true);
  expect(git(root, "status", "--porcelain")).toBe("");
  // Git carried the old branch's planning entries into the moved file; an older
  // version writing on in this checkout leaves them in the old place.
  await put(root, `${OLD}/planning.json`, {
    milestones: [milestone("M-1"), milestone("M-3")],
    decisions: [decision("DEC-2")],
  });
  commit(root, "planning in the old place");

  const error = await refusal(root);
  expect(error.input.onlyInOld).toEqual([
    "decision DEC-2 in planning.json",
    "milestone M-3 in planning.json",
    "tasks/T-3.json",
  ]);
  expect(error.input.different).toEqual(["tasks/T-2.json"]);
  expect(error.hint).toContain("opum-tasks doctor");
  expect((await cli(root, "doctor", "--json")).exitCode).toBe(0);

  // 1. Copy what is only in the old folder.
  await cp(
    join(root, OLD, "tasks/T-3.json"),
    join(root, NEW, "tasks/T-3.json"),
  );
  const planning = async (folder: string) =>
    JSON.parse(await readFile(join(root, folder, "planning.json"), "utf8"));
  const [old, next] = [await planning(OLD), await planning(NEW)];
  await put(root, `${NEW}/planning.json`, {
    ...next,
    milestones: [...next.milestones, old.milestones[1]],
    decisions: [...next.decisions, old.decisions[0]],
  });
  // 4. Rename the old folder.
  await rename(join(root, OLD), join(root, `${OLD}-old`));
  // 5. T-2 is another task under one id: create a new one and take over.
  expect(error.hint).toContain(
    "create a new task with `opum-tasks task create`",
  );
  expect(error.hint).not.toMatch(/change its|edit/);
  const kept = await readFile(join(root, NEW, "tasks/T-2.json"), "utf8");
  const oldTwo = await readFile(
    join(root, `${OLD}-old`, "tasks/T-2.json"),
    "utf8",
  );
  const create = await cli(
    root,
    "task",
    "create",
    JSON.parse(oldTwo).title,
    "--json",
    ...ACTOR,
  );
  expect(create.stderr).toBe("");
  expect(create.exitCode).toBe(0);
  expect(await readFile(join(root, NEW, "tasks/T-2.json"), "utf8")).toBe(kept);
  expect(
    await readFile(join(root, `${OLD}-old`, "tasks/T-2.json"), "utf8"),
  ).toBe(oldTwo);
  const list = JSON.parse((await cli(root, "task", "list", "--json")).stdout);
  expect(list.data.map((t: { title: string }) => t.title).sort()).toEqual([
    "New two",
    "Old two",
    "Task T-1",
    "Task T-3",
  ]);
  for (const [kind, id] of [
    ["milestone", "M-1"],
    ["milestone", "M-2"],
    ["milestone", "M-3"],
    ["decision", "DEC-1"],
    ["decision", "DEC-2"],
  ] as const)
    expect((await cli(root, kind, "view", id, "--json")).exitCode).toBe(0);
  const doctor = JSON.parse((await cli(root, "doctor", "--json")).stdout);
  expect(doctor.data.healthy).toBe(true);
});

test("each of the record places is named; equal and rewritten records are not", async () => {
  const root = await both();
  await put(root, `${OLD}/tasks/T-1.json`, task("T-1"));
  await put(root, `${OLD}/completed/T-2.json`, task("T-2"));
  await put(root, `${OLD}/archive/tasks/T-3.json`, task("T-3"));
  await put(root, `${OLD}/drafts/DRAFT-1.json`, draft("DRAFT-1"));
  await put(root, `${OLD}/questions/Q-1.json`, question("Q-1"));
  await put(root, `${OLD}/planning.json`, {
    milestones: [milestone("M-1"), milestone("M-2", "old title")],
    decisions: [decision("DEC-1")],
  });
  await put(root, `${NEW}/planning.json`, {
    milestones: [milestone("M-2", "new title")],
    decisions: [],
  });
  // The same content: as it is, and as `migrate` writes it.
  await put(root, `${OLD}/tasks/T-8.json`, task("T-8"));
  await put(
    root,
    `${NEW}/tasks/T-8.json`,
    JSON.stringify(task("T-8"), null, 2),
  );
  await put(
    root,
    `${OLD}/tasks/T-9.json`,
    task("T-9", { $schema: "../../.quest/schemas/task.json" }),
  );
  await put(
    root,
    `${NEW}/tasks/T-9.json`,
    task("T-9", { $schema: "../schemas/task.json" }),
  );
  // Files of the running program are not records.
  await put(root, `${OLD}/tasks/.write.lock`, "1");
  await put(root, `${OLD}/tasks/.lifecycle.journal.json`, "{}");
  await put(root, `${OLD}/cache/index.json`, "{}");

  const error = await refusal(root);
  expect(error.error_type).toBe("drift");
  expect(error.input).toEqual({
    reason: "both_folders",
    onlyInOld: [
      "archive/tasks/T-3.json",
      "completed/T-2.json",
      "decision DEC-1 in planning.json",
      "drafts/DRAFT-1.json",
      "milestone M-1 in planning.json",
      "questions/Q-1.json",
      "tasks/T-1.json",
    ],
    different: ["milestone M-2 in planning.json"],
  });
  expect(error.message).toContain(
    "only in .quest/ (7): archive/tasks/T-3.json, completed/T-2.json, decision DEC-1 in planning.json, drafts/DRAFT-1.json, milestone M-1 in planning.json, and 2 more;",
  );
  expect(error.message).toContain(
    "different in both (1): milestone M-2 in planning.json;",
  );
  expect(error.message).toContain(
    "nothing is written until .quest/ is gone from its place.",
  );
  expect(`${error.message}${error.hint}`).not.toMatch(/remov|will not run/);
  expect(error.message).not.toContain("title");

  const read = await cli(root, "task", "list");
  expect(read.exitCode).toBe(0);
  expect(read.stderr).toContain(
    "warning: both .quest/ and .opum/tasks/ exist; reading .opum/tasks/ only. 7 records are only in .quest/ and are not used: archive/tasks/T-3.json",
  );
  expect(read.stderr).toContain("and 2 more.");
  expect(read.stderr.trimEnd().split("\n")).toHaveLength(1);

  const migrate = await cli(root, "migrate", "--json");
  expect(migrate.exitCode).toBe(5);
  const conflict = JSON.parse(migrate.stderr);
  expect(conflict.error_type).toBe("conflict");
  expect(conflict.input).toEqual(error.input);
  expect(conflict.hint).toBe(error.hint);
  expect(conflict.message).not.toContain("by hand");
});

test("a moved task, and an id that means another task, are different, never only in the old folder", async () => {
  const root = await both();
  await put(root, `${OLD}/tasks/T-5.json`, task("T-5"));
  await put(root, `${NEW}/completed/T-5.json`, task("T-5"));
  await put(root, `${OLD}/tasks/T-6.json`, task("T-6", { title: "One" }));
  await put(root, `${NEW}/tasks/T-6.json`, task("T-6", { title: "Another" }));
  await put(root, `${OLD}/tasks/T-7.json`, task("T-7"));
  await put(root, `${NEW}/tasks/T-70.json`, task("T-70", { aliases: ["t-7"] }));

  const error = await refusal(root);
  expect(error.input.onlyInOld).toEqual([]);
  expect(error.input.different).toEqual([
    "tasks/T-5.json (new: completed/T-5.json)",
    "tasks/T-6.json",
    "tasks/T-7.json (new: tasks/T-70.json)",
  ]);
  expect(error.hint).toContain("where two different records have one id");
  const read = await cli(root, "task", "list");
  expect(read.stderr).not.toContain("T-5");
});

test("what can't be read is different and named, and a link is not followed", async () => {
  const root = await both();
  const outside = await temp();
  await put(outside, "T-3.json", task("T-3", { title: SECRET }));
  await put(outside, "folder/T-4.json", task("T-4"));
  await put(root, `${OLD}/tasks/T-1.json`, `{ ${SECRET}`);
  await put(root, `${OLD}/tasks/T-2.json`, task("T-2"));
  await put(root, `${NEW}/tasks/T-2.json`, `{ ${SECRET}`);
  await symlink(join(outside, "T-3.json"), join(root, OLD, "tasks/T-3.json"));
  await symlink(join(outside, "folder"), join(root, OLD, "completed"));

  const error = await refusal(root);
  expect(error.input.onlyInOld).toEqual([]);
  expect(error.input.different).toEqual([
    "completed (a link)",
    "tasks/T-1.json (can't be read, no .opum/tasks/ version)",
    "tasks/T-2.json (can't be read)",
    "tasks/T-3.json (a link, no .opum/tasks/ version)",
  ]);
  expect(JSON.stringify(error)).not.toContain(SECRET);
  expect(JSON.stringify(error)).not.toContain("T-4");
  const read = await cli(root, "task", "list");
  expect(read.stderr).toContain("not looked into: completed (a link)");
});

test("--json reads carry bothFolders after data, and a failed one keeps stderr to one object", async () => {
  const root = await both();
  await put(root, `${OLD}/tasks/T-1.json`, task("T-1"));
  const read = await cli(root, "task", "list", "--json");
  const envelope = JSON.parse(read.stdout);
  expect(envelope.bothFolders).toEqual({
    count: 1,
    onlyInOld: ["tasks/T-1.json"],
  });
  expect(Object.keys(envelope).indexOf("contractVersion")).toBe(1);
  expect(Object.keys(envelope).at(-1)).toBe("principal");
  expect(Object.keys(envelope).indexOf("bothFolders")).toBeGreaterThan(
    Object.keys(envelope).indexOf("data"),
  );

  const failed = await cli(root, "task", "view", "T-9", "--json");
  expect(failed.exitCode).toBe(3);
  expect(JSON.parse(failed.stderr).error_type).toBe("not_found");
  const text = await cli(root, "task", "view", "T-9");
  expect(text.stderr).toContain(
    "1 record is only in .quest/ and is not used: tasks/T-1.json.",
  );

  // A broken record makes the list incomplete; the warning still follows.
  await put(root, `${NEW}/tasks/T-2.json`, "{broken");
  const partial = await cli(root, "task", "list");
  expect(partial.exitCode).toBe(6);
  expect(partial.stderr).toContain("1 record is only in .quest/");
  const json = await cli(root, "task", "list", "--json");
  expect(JSON.parse(json.stderr).error_type).toBe("validation");
  expect(JSON.parse(json.stdout).bothFolders.count).toBe(1);
});

test("text output is never read as JSON or given bothFolders", async () => {
  for (const title of ["{wip} login", '{"a":1}']) {
    const root = await both();
    await put(root, `${NEW}/tasks/T-1.json`, task("T-1", { title }));
    for (const argv of [
      ["task", "list", "--fields", "title"],
      ["task", "view", "T-1", "--fields", "title"],
    ]) {
      const result = await cli(root, ...argv);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split("\n")[0]).toBe(title);
      expect(result.stdout).not.toContain("bothFolders");
      expect(result.stderr).toContain("warning: both .quest/");
    }
  }
});

test("a record only in the old folder that can't be read or followed is said to have no new version", async () => {
  const root = await both();
  const outside = await temp();
  await put(outside, "T-3.json", task("T-3"));
  await put(root, `${OLD}/tasks/T-1.json`, "<<<<<<< ours");
  await mkdir(join(root, OLD, "tasks"), { recursive: true });
  await symlink(join(outside, "T-3.json"), join(root, OLD, "tasks/T-3.json"));
  await put(root, `${OLD}/completed/T-4.json`, task("T-4"));
  await put(root, `${OLD}/planning.json`, "{broken");
  await chmod(join(root, OLD, "completed"), 0o000);
  try {
    const error = await refusal(root);
    expect(error.input.different).toEqual([
      "completed (could not be listed)",
      "planning.json (can't be read, no .opum/tasks/ version)",
      "tasks/T-1.json (can't be read, no .opum/tasks/ version)",
      "tasks/T-3.json (a link, no .opum/tasks/ version)",
    ]);
    expect(error.message).not.toContain("different in both");
    expect(error.message).not.toContain("no record was found");
    expect(error.message).toContain(
      "not looked into (1): completed (could not be listed); remove nothing",
    );
    expect(error.hint).not.toContain("keep the .opum/tasks/ version unless");
    expect(error.hint).toContain("is the only one: remove nothing");
    expect(error.hint).toStartWith("first make what was not looked into");

    const read = await cli(root, "task", "list", "--json");
    expect(JSON.parse(read.stdout).bothFolders.unlisted).toEqual([
      "completed",
      "planning.json",
    ]);
  } finally {
    await chmod(join(root, OLD, "completed"), 0o700);
  }
});

test("bothFolders has unlisted only when something was not looked into", async () => {
  const root = await both();
  await put(root, `${OLD}/tasks/T-1.json`, task("T-1"));
  const read = await cli(root, "task", "list", "--json");
  expect(Object.keys(JSON.parse(read.stdout).bothFolders)).toEqual([
    "count",
    "onlyInOld",
  ]);
  await symlink(join(root, NEW), join(root, OLD, "drafts"), "junction");
  const linked = await cli(root, "task", "list", "--json");
  expect(JSON.parse(linked.stdout).bothFolders.unlisted).toEqual(["drafts"]);
});

test("with no planning.json in the new folder, the hint says to copy the whole file", async () => {
  const root = await both();
  await put(root, `${OLD}/planning.json`, {
    milestones: [milestone("M-1")],
    decisions: [],
  });
  const whole = (await refusal(root)).hint;
  expect(whole).toContain("copy the whole file .quest/planning.json");
  expect(whole).not.toContain("add its entry");

  await put(root, `${NEW}/planning.json`, { milestones: [], decisions: [] });
  const entry = (await refusal(root)).hint;
  expect(entry).toContain("add its entry to the same list");
  expect(entry).not.toContain("copy the whole file");
});

test("a broken old planning.json with no new one is unlisted, and the warning claims no completeness", async () => {
  const root = await both();
  await put(root, `${OLD}/planning.json`, "{broken");
  const read = await cli(root, "task", "list", "--json");
  expect(JSON.parse(read.stdout).bothFolders.unlisted).toEqual([
    "planning.json",
  ]);
  expect(read.stderr).toContain("not looked into: planning.json");
  expect(read.stderr).not.toContain("is only in .quest/");
});

test("claims or relationships in .quest/ are said not to have been compared", async () => {
  const sentence = "Claims and relationships in .quest/ were not compared.";
  for (const file of ["claims/T-1.jsonl", "relationships/r.json"]) {
    const root = await both();
    expect((await refusal(root)).message).not.toContain(sentence);
    await put(root, `${OLD}/${file}`, SECRET);
    const error = await refusal(root);
    expect(error.message).toEndWith(sentence);
    expect(JSON.stringify(error)).not.toContain(SECRET);
    const read = await cli(root, "task", "list");
    expect(read.stderr).toContain("no record is only in .quest/;");
    expect(read.stderr.trimEnd()).toEndWith(sentence);
  }
});

test("a read with 5,000 records in each folder, none in common, takes under 3 s", async () => {
  const root = await both();
  await mkdir(join(root, OLD, "tasks"), { recursive: true });
  await mkdir(join(root, NEW, "tasks"), { recursive: true });
  for (let start = 1; start <= 5000; start += 250)
    await Promise.all(
      Array.from({ length: 250 }, (_, offset) => start + offset).flatMap(
        (n) => [
          put(root, `${OLD}/tasks/T-${n}.json`, task(`T-${n}`)),
          put(root, `${NEW}/tasks/T-${n + 5000}.json`, task(`T-${n + 5000}`)),
        ],
      ),
    );
  const started = performance.now();
  const read = await cli(root, "task", "list", "--json");
  const elapsed = performance.now() - started;
  expect(JSON.parse(read.stdout).bothFolders.count).toBe(5000);
  expect(elapsed).toBeLessThan(3000);
});

test("one folder says nothing new; one folder under two names is as before", async () => {
  const one = await temp();
  await put(one, `${NEW}/tasks/T-1.json`, task("T-1"));
  const read = await cli(one, "task", "list", "--json");
  expect(read.stderr).toBe("");
  expect(JSON.parse(read.stdout)).not.toHaveProperty("bothFolders");

  const linked = await temp();
  await put(linked, `${NEW}/tasks/T-1.json`, task("T-1"));
  await symlink(join(linked, NEW), join(linked, OLD), "junction");
  const same = await cli(linked, "task", "list", "--json");
  expect(same.stdout).toBe(read.stdout);
  expect(same.stderr).toBe(`${BOTH_PRESENT_READ_NOTICE}\n`);
  const error = await refusal(linked);
  expect(error.message).toBe(BOTH_PRESENT_WRITE_MESSAGE);
  expect(error.message).toContain("remove the link by hand, never the folder");
  expect(error.input).toBeUndefined();

  const refusedMigrate = await cli(linked, "migrate", "--json");
  expect(refusedMigrate.exitCode).toBe(5);
  expect(JSON.parse(refusedMigrate.stderr).message).toContain(
    "remove the link by hand, never the folder",
  );

  // What the text says holds: remove the link, never what it leads to.
  await rm(join(linked, OLD));
  expect((await cli(linked, "task", "create", "y", ...ACTOR)).exitCode).toBe(0);

  const reverse = await temp();
  await put(reverse, `${OLD}/workspace.toml`, TOML);
  await put(reverse, `${OLD}/tasks/T-1.json`, task("T-1"));
  await mkdir(join(reverse, ".opum"));
  await symlink(join(reverse, OLD), join(reverse, NEW), "junction");
  expect((await refusal(reverse)).message).toBe(BOTH_PRESENT_WRITE_MESSAGE);
  // The read notice and `migrate` say the same as the refused write.
  const sentence = BOTH_PRESENT_WRITE_MESSAGE.slice(
    BOTH_PRESENT_WRITE_MESSAGE.indexOf("They are one folder"),
  );
  const notice = (await cli(reverse, "task", "list")).stderr;
  expect(notice).toContain(sentence);
  const migrate = await cli(reverse, "migrate", "--json");
  expect(migrate.exitCode).toBe(5);
  expect(JSON.parse(migrate.stderr).message).toContain(sentence);
  expect(`${notice}${migrate.stderr}`).not.toContain("Reconcile");
  await rm(join(reverse, NEW));
  expect((await cli(reverse, "migrate")).exitCode).toBe(0);
  expect((await cli(reverse, "task", "view", "T-1")).exitCode).toBe(0);
  expect((await cli(reverse, "task", "create", "y", ...ACTOR)).exitCode).toBe(
    0,
  );

  const empty = await both();
  await put(empty, `${OLD}/tasks/T-1.json`, task("T-1"));
  await put(empty, `${NEW}/tasks/T-1.json`, task("T-1"));
  expect((await cli(empty, "task", "list")).stderr).toContain(
    "no record is only in .quest/; contents and links were not compared",
  );
});

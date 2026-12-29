import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

import { runQuest } from "../src/cli/main.ts";

setDefaultTimeout(60_000);

/** CI sets OTSK723_REQUIRE_CASE_TESTS where the disk ignores case, so a case
 * test cannot skip there without a failure. */
const IGNORES_CASE = (() => {
  const folder = mkdtempSync(join(tmpdir(), "otsk723r-probe-"));
  try {
    writeFileSync(join(folder, "A"), "a");
    return existsSync(join(folder, "a"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
})();

/**
 * OTSK-723: a repository that 1.0.0 damaged is recognised. The damaged states
 * are built directly, so they exist on every disk, and every way back is run
 * from the program's own output, never from a copy of it.
 */

const roots: string[] = [];
const previousStore = process.env.OPUM_TASKS_TASK_STORE;
const previousPath = process.env.PATH;
const previousDirectory = process.cwd();
afterEach(() => {
  process.chdir(previousDirectory);
  if (previousStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = previousStore;
  if (previousPath === undefined) delete process.env.PATH;
  else process.env.PATH = previousPath;
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

test("the disk probe: this run has the disk CI asked for", () => {
  if (process.env.OTSK723_REQUIRE_CASE_TESTS) expect(IGNORES_CASE).toBe(true);
});

function temporary(): string {
  // Native: git names long paths where Windows' temporary folder is short.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "otsk723r-")));
  roots.push(root);
  return root;
}

function git(root: string, args: readonly string[]): string {
  const result = spawnSync(
    "git",
    [
      "-C",
      root,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=t",
      ...args,
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

const commit = (root: string) =>
  git(root, ["commit", "-q", "--allow-empty", "-m", "c"]);

interface Repo {
  readonly top: string;
  /** The workspace: the top, or a folder below it. */
  readonly root: string;
}

async function cli(repo: Repo, args: readonly string[], start = repo.root) {
  process.env.OPUM_TASKS_TASK_STORE = repo.root;
  process.chdir(start);
  try {
    return await runQuest([...args, "--json"], false, false);
  } finally {
    process.chdir(previousDirectory);
  }
}

async function ok(repo: Repo, args: readonly string[]): Promise<void> {
  const result = await cli(repo, args);
  expect(result.exitCode, result.stderr).toBe(0);
}

const ACTOR = ["--actor", "t", "--actor-kind", "human"];

/** The files of a `.quest` folder the program itself wrote, made once so that
 * every repository holds the same bytes and trees can be compared. */
let written: [string, Buffer][] | undefined;

async function legacyFiles(): Promise<[string, Buffer][]> {
  if (written) return written;
  const root = temporary();
  git(root, ["init", "-q", "-b", "work"]);
  const repo = { top: root, root };
  process.chdir(root);
  const made = await runQuest(
    ["init", "--name", "w", "--task-id-prefix", "T", "--json"],
    false,
    false,
  );
  process.chdir(previousDirectory);
  expect(made.exitCode, made.stderr).toBe(0);
  for (const title of ["one", "two"])
    await ok(repo, ["task", "create", title, ...ACTOR]);
  const data = join(root, ".opum/tasks");
  written = readdirSync(data, { recursive: true, encoding: "utf8" })
    .filter((path) => statSync(join(data, path)).isFile())
    .map((path) => [path, readFileSync(join(data, path))]);
  return written;
}

/** A committed `.quest` repository with two tasks. */
async function legacy(below = "", ignore?: string): Promise<Repo> {
  const top = temporary();
  const root = join(top, below);
  mkdirSync(root, { recursive: true });
  git(top, ["init", "-q", "-b", "work"]);
  git(top, ["config", "core.autocrlf", "false"]);
  const repo = { top, root };
  for (const [path, bytes] of await legacyFiles()) {
    mkdirSync(dirname(join(root, ".quest", path)), { recursive: true });
    writeFileSync(join(root, ".quest", path), bytes);
  }
  if (ignore !== undefined) writeFileSync(join(top, ".gitignore"), ignore);
  git(top, ["add", "-A"]);
  commit(top);
  return repo;
}

/** Migrated by a healthy run and not yet committed. */
async function migrated(below = ""): Promise<Repo> {
  const repo = await legacy(below);
  await ok(repo, ["migrate"]);
  return repo;
}

interface Issue {
  readonly code: string;
  readonly taskId?: string;
  readonly path?: string;
  readonly hint: string;
  readonly commands?: readonly string[];
  readonly ignoredBy?: { readonly line: number; readonly pattern: string };
}

async function doctor(
  repo: Repo,
  start = repo.root,
): Promise<{
  healthy: boolean;
  issues: Issue[];
  recordsInGit: { checked: boolean; reason?: string; hint?: string };
}> {
  const result = await cli(repo, ["doctor"], start);
  expect(result.exitCode, result.stderr).toBe(0);
  return JSON.parse(result.stdout).data;
}

/** Healthy, and both commands say whether the records were checked. */
async function quiet(
  repo: Repo,
  start = repo.root,
  unchecked?: "not-a-git-repository" | "no-commit" | "shallow-clone",
): Promise<void> {
  const recordsInGit = unchecked
    ? { checked: false, reason: unchecked, hint: expect.any(String) }
    : { checked: true };
  expect(await doctor(repo, start)).toEqual({
    healthy: true,
    issues: [],
    recordsInGit,
  });
  const again = await cli(repo, ["migrate"], start);
  expect(again.exitCode, again.stderr).toBe(0);
  const { data } = JSON.parse(again.stdout);
  expect(data.outcome).toBe("already-migrated");
  expect(data.recordsInGit).toEqual(recordsInGit);
}

/** A repository that began with 1.0: Git never held `.quest/`. */
async function born(): Promise<Repo> {
  const top = temporary();
  git(top, ["init", "-q", "-b", "work"]);
  git(top, ["config", "core.autocrlf", "false"]);
  for (const [path, bytes] of await legacyFiles()) {
    mkdirSync(dirname(join(top, ".opum/tasks", path)), { recursive: true });
    writeFileSync(join(top, ".opum/tasks", path), bytes);
  }
  git(top, ["add", "-A"]);
  commit(top);
  return { top, root: top };
}

function cloned(repo: Repo, depth: number): Repo {
  const top = temporary();
  git(repo.top, [
    "clone",
    "-q",
    "--depth",
    String(depth),
    `file://${repo.top}`,
    top,
  ]);
  return { top, root: top };
}

const commandsOf = (message: string): string[] =>
  message.includes("Run: ")
    ? message.slice(message.lastIndexOf("Run: ") + 5).split("\n")
    : [];

function run(start: string, commands: readonly string[]): void {
  expect(commands.length).toBeGreaterThan(0);
  for (const command of commands) {
    const result = spawnSync(command, {
      cwd: start,
      shell: true,
      encoding: "utf8",
    });
    expect(result.status, `${command}\n${result.stderr}`).toBe(0);
  }
}

const at = (repo: Repo, path: string) => join(repo.root, path);

type Kind = "folder" | "file";
type Stage = "staged" | "staged-wrong" | "committed" | "committed-wrong";

const FOLDER = ".opum/tasks/tasks";

/** What 1.0.0 left behind: the disk spells a name differently, and Git lacks
 * the records or holds them under that spelling. */
function damage(repo: Repo, kind: Kind, stage: Stage): void {
  const [from, to] =
    kind === "folder"
      ? [FOLDER, ".opum/tasks/Tasks"]
      : [`${FOLDER}/T-1.json`, `${FOLDER}/t-1.json`];
  git(repo.root, ["rm", "-r", "-q", "--cached", "--", from]);
  renameSync(at(repo, from), at(repo, to));
  if (stage.endsWith("wrong")) git(repo.root, ["add", "--", to]);
  if (stage.startsWith("committed")) commit(repo.top);
}

/** The tree of the migration commit of a repository with no fault. */
async function healthyTree(below = ""): Promise<string> {
  const repo = await migrated(below);
  commit(repo.top);
  return git(repo.top, ["rev-parse", "HEAD^{tree}"]).trim();
}

/** Committed: the healthy tree, a clean status, a full clone, and quiet. */
async function healed(
  repo: Repo,
  tree: string,
  below = "",
  start = repo.root,
): Promise<void> {
  commit(repo.top);
  expect(git(repo.top, ["rev-parse", "HEAD^{tree}"]).trim()).toBe(tree);
  expect(git(repo.top, ["status", "--porcelain"])).toBe("");
  await quiet(repo, start);
  const clone = temporary();
  git(repo.top, ["clone", "-q", repo.top, clone]);
  for (const id of ["T-1", "T-2"])
    expect(
      existsSync(join(clone, below, FOLDER, `${id}.json`)),
      `${id} in the clone`,
    ).toBe(true);
  await quiet({ top: clone, root: join(clone, below) });
}

const CODES: Record<Stage, string> = {
  staged: "task_record_not_in_git",
  "staged-wrong": "task_record_misspelled",
  committed: "task_record_not_in_git",
  "committed-wrong": "task_record_misspelled",
};

for (const kind of ["folder", "file"] as const)
  for (const stage of [
    "staged",
    "staged-wrong",
    "committed",
    "committed-wrong",
  ] as const)
    test(`${kind}, ${stage}: doctor names the records and its commands give the healthy tree`, async () => {
      const tree = await healthyTree();
      const repo = await migrated();
      damage(repo, kind, stage);
      const report = await doctor(repo);
      expect(report.healthy).toBe(false);
      expect(report.issues.map((i) => [i.code, i.taskId])).toEqual(
        (kind === "folder" ? ["T-1", "T-2"] : ["T-1"]).map((id) => [
          CODES[stage],
          id,
        ]),
      );
      const [first] = report.issues;
      expect(commandsOf(first?.hint ?? "")).toEqual([
        ...(first?.commands ?? []),
      ]);
      // `git add` is printed only where a record is missing from Git.
      expect(first?.commands?.[0]?.startsWith("git add -A")).toBe(
        !stage.endsWith("wrong"),
      );

      const again = await cli(repo, ["migrate"]);
      expect(again.exitCode, again.stdout).toBe(6);
      const { message } = JSON.parse(again.stderr);
      expect(message).toContain("T-1");
      expect(commandsOf(message)).toEqual([...(first?.commands ?? [])]);

      run(repo.root, commandsOf(message));
      await healed(repo, tree);
    });

for (const from of ["the workspace", "the top"])
  test(`a workspace below the top, started from ${from}`, async () => {
    const tree = await healthyTree("app");
    const repo = await migrated("app");
    const start = from === "the top" ? repo.top : repo.root;
    damage(repo, "folder", "committed");
    const report = await doctor(repo, start);
    expect(report.issues.map((i) => i.taskId)).toEqual(["T-1", "T-2"]);
    run(start, report.issues[0]?.commands ?? []);
    await healed(repo, tree, "app", start);
  });

test("a .gitignore line is named first, and the commands work without it", async () => {
  const tree = await healthyTree();
  const repo = await migrated();
  damage(repo, "folder", "staged");
  writeFileSync(at(repo, ".gitignore"), "# mine\n.opum/tasks/Tasks\n");
  const report = await doctor(repo);
  const [first] = report.issues;
  expect(first?.ignoredBy).toMatchObject({
    file: ".gitignore",
    line: 2,
    pattern: ".opum/tasks/Tasks",
  });
  expect(first?.hint).toStartWith("First remove line 2 of .gitignore");
  rmSync(at(repo, ".gitignore"));
  run(repo.root, first?.commands ?? []);
  await healed(repo, tree);
});

test("the hint says what git add adds and how to see it first", async () => {
  const repo = await migrated();
  damage(repo, "folder", "staged");
  writeFileSync(at(repo, ".opum/tasks/Tasks/T-3.json"), "{}\n");
  writeFileSync(at(repo, ".opum/tasks/Tasks/T-2.json"), "\n", { flag: "a" });
  const report = await cli(repo, ["migrate"]);
  const { message } = JSON.parse(report.stderr);
  expect(message).toContain("2 task records");
  expect(message).toContain(
    "adds everything in .opum/tasks: new, changed and deleted",
  );
  expect(message).toContain(
    "`git status --porcelain --untracked-files=all -- .opum/tasks`",
  );
  expect(message).not.toContain("T-3");
});

test("only misspelled names: no git add, so a private file stays out", async () => {
  const tree = await healthyTree();
  const repo = await migrated();
  damage(repo, "folder", "staged-wrong");
  mkdirSync(at(repo, ".opum/tasks/cache"));
  writeFileSync(at(repo, ".opum/tasks/cache/a"), "private\n");
  const [first] = (await doctor(repo)).issues;
  run(repo.root, first?.commands ?? []);
  expect(git(repo.top, ["ls-files", "--", ".opum/tasks/cache"])).toBe("");
  rmSync(at(repo, ".opum/tasks/cache"), { recursive: true });
  await healed(repo, tree);
});

/** A tracker removed for good, and later a new one with one task. */
test("an old tracker removed and a new one started later: no issue", async () => {
  const repo = await legacy();
  git(repo.top, ["rm", "-r", "-q", ".quest"]);
  commit(repo.top);
  for (const [path, bytes] of await legacyFiles()) {
    if (path.endsWith("T-2.json")) continue;
    mkdirSync(dirname(at(repo, `.opum/tasks/${path}`)), { recursive: true });
    writeFileSync(at(repo, `.opum/tasks/${path}`), bytes);
  }
  git(repo.top, ["add", "-A"]);
  commit(repo.top);
  await quiet(repo);
});

test("a promoted or deleted draft is not lost; a draft not in Git is reported", async () => {
  // The draft was in `.quest/` before the move.
  const repo = await migrated();
  await ok(repo, ["draft", "create", "idea", ...ACTOR]);
  renameSync(at(repo, ".opum/tasks"), at(repo, ".quest"));
  git(repo.top, ["reset", "-q"]);
  git(repo.top, ["add", "-A"]);
  commit(repo.top);
  await ok(repo, ["migrate"]);
  const [first = ""] = readdirSync(at(repo, ".opum/tasks/drafts"));
  await ok(repo, ["draft", "promote", first.slice(0, -5), ...ACTOR]);
  git(repo.top, ["add", "-A"]);
  commit(repo.top);
  await quiet(repo);

  await ok(repo, ["draft", "create", "other", ...ACTOR]);
  git(repo.top, ["add", "-A"]);
  commit(repo.top);
  const drafts = readdirSync(at(repo, ".opum/tasks/drafts"));
  const name = drafts.find((file) => file.endsWith(".json")) ?? "";
  git(repo.top, ["rm", "-q", "--cached", `.opum/tasks/drafts/${name}`]);
  commit(repo.top);
  // Removed from Git on purpose, so quiet even though it is on the disk.
  await quiet(repo);
});

test("a draft on this disk that the move left out of Git is reported", async () => {
  const repo = await migrated();
  await ok(repo, ["draft", "create", "idea", ...ACTOR]);
  renameSync(at(repo, ".opum/tasks"), at(repo, ".quest"));
  git(repo.top, ["reset", "-q"]);
  git(repo.top, ["add", "-A"]);
  commit(repo.top);
  await ok(repo, ["migrate"]);
  const [name = ""] = readdirSync(at(repo, ".opum/tasks/drafts"));
  git(repo.top, ["rm", "-q", "--cached", `.opum/tasks/drafts/${name}`]);
  expect((await doctor(repo)).issues.map((i) => i.code)).toEqual([
    "task_record_not_in_git",
  ]);
});

test("a record removed and staged, not yet committed: no issue", async () => {
  const repo = await migrated();
  commit(repo.top);
  git(repo.top, ["rm", "-q", `${FOLDER}/T-1.json`]);
  await quiet(repo);
});

for (const place of [`${FOLDER}/T-1.json`, ".opum/tasks/completed/t-1.json"])
  test(`a staged removal with the record still at ${place}: not in Git, with git add`, async () => {
    const repo = await migrated();
    commit(repo.top);
    git(repo.top, ["rm", "-q", "--cached", `${FOLDER}/T-1.json`]);
    mkdirSync(dirname(at(repo, place)), { recursive: true });
    renameSync(at(repo, `${FOLDER}/T-1.json`), at(repo, place));
    const report = await doctor(repo);
    expect(report.issues.map((i) => [i.code, i.taskId])).toEqual([
      ["task_record_not_in_git", "T-1"],
    ]);
    expect(report.issues[0]?.commands?.[0]).toStartWith("git add -A");
  });

test("an old branch brings a deleted task back and .quest goes again: no issue", async () => {
  const repo = await migrated();
  commit(repo.top);
  git(repo.top, ["rm", "-q", `${FOLDER}/T-1.json`]);
  commit(repo.top);
  mkdirSync(at(repo, ".quest/tasks"), { recursive: true });
  writeFileSync(at(repo, ".quest/tasks/T-1.json"), "{}\n");
  git(repo.top, ["add", ".quest"]);
  commit(repo.top);
  git(repo.top, ["rm", "-r", "-q", ".quest"]);
  commit(repo.top);
  await quiet(repo);
});

/** No command, and both paths named, by `doctor` and by `migrate`. */
async function namedOnly(repo: Repo, paths: readonly string[]) {
  const report = await doctor(repo);
  expect(report.healthy).toBe(false);
  expect(report.recordsInGit).toEqual({ checked: true });
  const again = await cli(repo, ["migrate"]);
  expect(again.exitCode, again.stdout).toBe(6);
  const { message } = JSON.parse(again.stderr);
  for (const text of [message, ...report.issues.map((i) => i.hint)]) {
    for (const path of paths) expect(text).toContain(path);
    expect(text).toContain("DIFFERENT tasks with the same id");
    expect(text).not.toContain("git mv");
    // Adding comes after the wrong name is out of Git.
    expect(text.indexOf(" add -A ")).toBeGreaterThan(
      text.indexOf(" rm -r --cached "),
    );
    expect(commandsOf(text)).toEqual([]);
  }
  for (const issue of report.issues) expect(issue.commands ?? []).toEqual([]);
  return report;
}

/** Puts `Tasks/<id>.json` beside `tasks/<id>.json` in the index alone, which
 * every disk allows. A record kept in `tasks/` gets another task's content. */
async function spelledTwice(
  keep: readonly string[],
  below = "",
): Promise<Repo> {
  // The move itself holds `Tasks/`; the lower-case name comes a commit later.
  const repo = await migrated(below);
  const ids = ["T-1", "T-2"];
  const blobs = ids.map((id) =>
    git(repo.root, ["rev-parse", `:./${FOLDER}/${id}.json`]).trim(),
  );
  const put = (blob: string | undefined, path: string) =>
    git(repo.top, [
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blob},${posix.join(below, path)}`,
    ]);
  git(repo.root, ["rm", "-r", "-q", "--cached", FOLDER]);
  for (const [n, id] of ids.entries())
    put(blobs[n], `.opum/tasks/Tasks/${id}.json`);
  commit(repo.top);
  for (const id of keep) put(blobs[1], `${FOLDER}/${id}.json`);
  commit(repo.top);
  return repo;
}

for (const [name, keep] of [
  ["one name overlapping with others", ["T-1"]],
  ["all names overlapping", ["T-1", "T-2"]],
] as const)
  test(`two spellings in Git, ${name}: the two folders, no command`, async () => {
    const report = await namedOnly(await spelledTwice(keep), [
      ".opum/tasks/Tasks and .opum/tasks/tasks",
    ]);
    // The top-most difference alone: nothing below the two folders.
    expect(report.issues.map((i) => [i.code, i.taskId, i.path])).toEqual([
      ["task_record_spelled_twice", undefined, ".opum/tasks/Tasks"],
    ]);
    expect(report.issues[0]?.hint).not.toContain("T-1.json");
  });

/** Adds `path` to the index alone, with the content of an entry it holds. */
function stage(repo: Repo, path: string, from = `${FOLDER}/T-1.json`): void {
  const blob = git(repo.top, ["rev-parse", `:${from}`]).trim();
  git(repo.top, [
    "update-index",
    "--add",
    "--cacheinfo",
    `100644,${blob},${path}`,
  ]);
}

for (const [name, path, pair, shown] of [
  [
    ".Opum beside .opum, different ids",
    ".Opum/tasks/tasks/N-1.json",
    ".Opum and .opum",
    ".Opum",
  ],
  [
    ".Opum holds planning.json alone",
    ".Opum/tasks/planning.json",
    ".Opum and .opum",
    ".Opum",
  ],
  [
    "planning.json spelled twice",
    ".opum/tasks/Planning.json",
    ".opum/tasks/Planning.json and .opum/tasks/planning.json",
    ".opum/tasks/Planning.json",
  ],
] as const)
  test(`${name}: named, no task id, no command`, async () => {
    const repo = await migrated();
    stage(repo, path);
    stage(repo, ".opum/tasks/planning.json");
    commit(repo.top);
    const report = await namedOnly(repo, [pair]);
    expect(report.issues.map((i) => [i.code, i.taskId, i.path])).toEqual([
      ["task_record_spelled_twice", undefined, shown],
    ]);
  });

test("a completed T-1 under .Opum, an active T-1 under .opum: named", async () => {
  const repo = await migrated();
  stage(repo, ".Opum/tasks/completed/T-1.json");
  git(repo.top, ["rm", "-q", "--cached", `${FOLDER}/T-2.json`]);
  commit(repo.top);
  const report = await namedOnly(repo, [".Opum and .opum"]);
  expect(report.issues.map((i) => i.path)).toEqual([".Opum"]);
});

test("the same id in two folders: the good one does not hide the other", async () => {
  const repo = await migrated();
  stage(repo, ".opum/tasks/completed/T-1.json");
  for (const id of ["T-1", "T-2"])
    stage(repo, `.opum/tasks/Tasks/${id}.json`, `${FOLDER}/${id}.json`);
  git(repo.top, ["rm", "-r", "-q", "--cached", FOLDER]);
  commit(repo.top);
  const report = await doctor(repo);
  expect(report.issues.map((i) => [i.code, i.taskId, i.path])).toEqual(
    ["T-1", "T-2"].map((id) => [
      "task_record_misspelled",
      id,
      `.opum/tasks/Tasks/${id}.json`,
    ]),
  );
  expect((await cli(repo, ["migrate"])).exitCode).toBe(6);
});

/** The command the hint names between backticks, with `value` filled in. */
function named(hint: string, verb: string, value: string): string {
  const found = [...hint.matchAll(/`(git [^`]*)`/gu)]
    .map((match) => match[1] ?? "")
    .find((command) => command.includes(` ${verb} `));
  expect(found, `${verb} in ${hint}`).toBeDefined();
  return (found ?? "").replace(/<(name|file)>/u, value);
}

function output(start: string, command: string): string {
  const result = spawnSync(command, {
    cwd: start,
    shell: true,
    encoding: "utf8",
  });
  expect(result.status, `${command}\n${result.stderr}`).toBe(0);
  return result.stdout;
}

/** Every record is in the index, healthy, and in a clone of the commit. */
async function bothKept(
  repo: Repo,
  ids: readonly string[],
  below = "",
  start = repo.root,
): Promise<void> {
  const paths = ids.map((id) => `${FOLDER}/${id}.json`);
  expect(git(repo.root, ["ls-files", "--", FOLDER]).trim().split("\n")).toEqual(
    paths,
  );
  await quiet(repo, start);
  commit(repo.top);
  await quiet(repo, start);
  const clone = temporary();
  git(repo.top, ["clone", "-q", repo.top, clone]);
  for (const path of paths)
    expect(existsSync(join(clone, below, path)), path).toBe(true);
}

/** `doctor`'s codes and task ids. */
const found = async (repo: Repo, start = repo.root) =>
  (await doctor(repo, start)).issues.map((i) => [i.code, i.taskId]);

// Where this disk ignores case, both names are one shared folder, under either.
for (const [from, disk] of [
  ["the workspace", "tasks"],
  ["the top", "tasks"],
  ["the workspace", "Tasks"],
  ["the top", "Tasks"],
] as const)
  test.skipIf(disk === "Tasks" && !IGNORES_CASE)(
    `two names: the hint's commands show both and keep both, started from ${from}, folder spelled ${disk}`,
    async () => {
      const repo = await spelledTwice(["T-1"], "app");
      if (disk === "Tasks")
        renameSync(at(repo, FOLDER), at(repo, ".opum/tasks/Tasks"));
      const start = from === "the top" ? repo.top : repo.root;
      const hint = (await doctor(repo, start)).issues[0]?.hint ?? "";
      expect(hint).toContain("Tasks reads");
      expect(hint).toContain("without `--cached`");
      const shown = [".opum/tasks/Tasks", FOLDER].map((name) => {
        const listed = output(start, named(hint, "ls-files", name));
        const file = `${name}/T-1.json`;
        expect(listed.split("\n")).toContain(file);
        return output(start, named(hint, "show", file));
      });
      expect(shown[0]).toContain("T-1");
      expect(shown[1]).toContain("T-2");
      output(start, named(hint, "rm", ".opum/tasks/Tasks"));
      expect(git(repo.root, ["ls-files", "--", ".opum"])).not.toContain(
        "Tasks",
      );
      expect(existsSync(at(repo, `${FOLDER}/T-1.json`))).toBe(true);
      expect(await found(repo, start)).toEqual([
        ["task_record_not_in_git", "T-2"],
      ]);
      output(start, named(hint, "add", ""));
      await bothKept(repo, ["T-1", "T-2"], "app", start);
    },
  );

test.skipIf(!IGNORES_CASE)(
  "git rm without --cached deletes the file both names share [not run unless this disk ignores case]",
  async () => {
    const repo = await spelledTwice(["T-1"]);
    git(repo.top, ["rm", "-r", "-q", "--", ".opum/tasks/Tasks"]);
    expect(git(repo.top, ["ls-files", "--", ".opum"])).toContain(
      `${FOLDER}/T-1.json\n`,
    );
    expect(existsSync(at(repo, `${FOLDER}/T-1.json`))).toBe(false);
  },
);

for (const leftOut of [true, false])
  test(`moved, reverted, moved again ${leftOut ? "without" : "with"} T-1`, async () => {
    const repo = await migrated();
    commit(repo.top);
    git(repo.top, ["revert", "--no-edit", "HEAD"]);
    const path = at(repo, ".quest/tasks/T-1.json");
    writeFileSync(path, readFileSync(path, "utf8").replace('"one"', '"later"'));
    git(repo.top, ["add", ".quest"]);
    commit(repo.top);
    await ok(repo, ["migrate"]);
    if (leftOut) git(repo.top, ["rm", "-q", "-f", `${FOLDER}/T-1.json`]);
    commit(repo.top);
    if (!leftOut) return quiet(repo);
    const report = await doctor(repo);
    expect(report.issues.map((i) => [i.code, i.taskId])).toEqual([
      ["task_record_lost_in_migration", "T-1"],
    ]);
    // The latest version Git held, not the one before the first move.
    const hint = report.issues[0]?.hint ?? "";
    const show = hint.slice(hint.indexOf("first one: ") + 11);
    expect(output(repo.root, show)).toContain('"later"');
  });

test("more than five pairs in Git: five named, then the number", async () => {
  const repo = await migrated();
  const blob = git(repo.top, ["rev-parse", `:${FOLDER}/T-1.json`]).trim();
  for (let n = 3; n <= 8; n += 1)
    for (const name of [`T-${n}`, `t-${n}`])
      git(repo.top, [
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${blob},${FOLDER}/${name}.json`,
      ]);
  const report = await namedOnly(repo, [
    `${FOLDER}/T-7.json`,
    `${FOLDER}/t-7.json`,
  ]);
  expect(report.issues).toHaveLength(6);
  expect(report.issues[0]?.hint).toContain("and 1 more");
  expect(report.issues[0]?.hint).not.toContain("T-8.json");
});

test.skipIf(IGNORES_CASE)(
  "a target folder of its own on the disk: both named, no command [not run unless this disk distinguishes case]",
  async () => {
    const repo = await migrated();
    damage(repo, "folder", "committed-wrong");
    // Not in Git: only the disk holds the second folder.
    mkdirSync(at(repo, FOLDER));
    const other = readFileSync(at(repo, ".opum/tasks/Tasks/T-1.json"), "utf8");
    writeFileSync(
      at(repo, `${FOLDER}/T-3.json`),
      other.replaceAll("T-1", "T-3"),
    );
    const report = await namedOnly(repo, [".opum/tasks/Tasks", FOLDER]);
    const hint = report.issues[0]?.hint ?? "";
    for (const id of ["T-1", "T-2"])
      renameSync(
        at(repo, `.opum/tasks/Tasks/${id}.json`),
        at(repo, `${FOLDER}/${id}.json`),
      );
    output(repo.root, named(hint, "rm", ".opum/tasks/Tasks"));
    expect(await found(repo)).toEqual(
      ["T-1", "T-2"].map((id) => ["task_record_not_in_git", id]),
    );
    output(repo.root, named(hint, "add", ""));
    await ok(repo, ["task", "view", "T-3"]);
    await bothKept(repo, ["T-1", "T-2", "T-3"]);
  },
);

test("`.quest/` brought back and cleaned up later: the move still counts", async () => {
  const repo = await migrated();
  git(repo.top, ["rm", "-q", "-f", `${FOLDER}/T-1.json`]);
  commit(repo.top);
  mkdirSync(at(repo, ".quest/tasks"), { recursive: true });
  writeFileSync(at(repo, ".quest/tasks/T-2.json"), "{}\n");
  git(repo.top, ["add", ".quest"]);
  commit(repo.top);
  git(repo.top, ["rm", "-r", "-q", ".quest"]);
  commit(repo.top);
  const report = await doctor(repo);
  expect(report.issues.map((i) => [i.code, i.taskId])).toEqual([
    ["task_record_lost_in_migration", "T-1"],
  ]);
  // The version the hint offers is one that Git can show.
  const hint = report.issues[0]?.hint ?? "";
  run(repo.root, [hint.slice(hint.indexOf("first one: ") + 11)]);
});

test("Git spells the old folder .Quest: compared all the same", async () => {
  const repo = await legacy();
  git(repo.top, ["rm", "-r", "-q", "--cached", ".quest"]);
  renameSync(at(repo, ".quest"), at(repo, ".away"));
  renameSync(at(repo, ".away"), at(repo, ".Quest"));
  git(repo.top, ["add", "-A"]);
  commit(repo.top);
  git(repo.top, ["rm", "-r", "-q", "--cached", ".Quest"]);
  mkdirSync(at(repo, ".opum"));
  renameSync(at(repo, ".Quest"), at(repo, ".opum/tasks"));
  git(repo.top, ["add", "-A"]);
  git(repo.top, ["rm", "-q", "--cached", `${FOLDER}/T-1.json`]);
  commit(repo.top);
  expect((await doctor(repo)).issues.map((i) => i.taskId)).toEqual(["T-1"]);
});

test.skipIf(!IGNORES_CASE)(
  ".Opum made by 1.0.0: recognised, and the commands give .opum [not run unless this disk ignores case]",
  async () => {
    const tree = await healthyTree();
    const repo = await legacy();
    mkdirSync(at(repo, ".Opum"));
    git(repo.top, ["mv", ".quest", ".Opum/tasks"]);
    commit(repo.top);
    const report = await doctor(repo);
    expect(report.issues.map((i) => [i.code, i.taskId])).toEqual([
      ["task_record_misspelled", "T-1"],
      ["task_record_misspelled", "T-2"],
    ]);
    run(repo.root, report.issues[0]?.commands ?? []);
    await healed(repo, tree);
  },
);

test("an ignore rule outside the workspace is named in full, without remove", async () => {
  const outside = temporary();
  writeFileSync(join(outside, "excludes"), "Tasks\n");
  for (const setup of ["global", "info", "above"] as const) {
    // At the top, `.git/info/exclude` is below the workspace folder.
    const repo = await migrated(setup === "info" ? "" : "app");
    damage(repo, "folder", "staged");
    const file = {
      global: join(outside, "excludes"),
      info: join(repo.top, ".git/info/exclude"),
      above: join(repo.top, ".gitignore"),
    }[setup];
    if (setup === "global")
      git(repo.top, ["config", "core.excludesFile", file]);
    else writeFileSync(file, "Tasks\n", { flag: "a" });
    const hint = (await doctor(repo)).issues[0]?.hint ?? "";
    expect(hint, setup).toContain(file.replaceAll("\\", "/"));
    expect(hint, setup).not.toContain("remove");
  }
});

test("records gone from this disk too: it can't tell where they are", async () => {
  // A completed and an archived record count like an active one.
  const repo = await legacy();
  const places = { "T-1": "completed", "T-2": "archive/tasks" };
  for (const [id, folder] of Object.entries(places)) {
    mkdirSync(at(repo, `.quest/${folder}`), { recursive: true });
    git(repo.top, [
      "mv",
      `.quest/tasks/${id}.json`,
      `.quest/${folder}/${id}.json`,
    ]);
  }
  commit(repo.top);
  await ok(repo, ["migrate"]);
  for (const [id, folder] of Object.entries(places))
    git(repo.top, ["rm", "-q", "-f", `.opum/tasks/${folder}/${id}.json`]);
  commit(repo.top);
  const report = await doctor(repo);
  expect(report.healthy).toBe(false);
  expect(report.issues.map((i) => [i.code, i.taskId])).toEqual([
    ["task_record_lost_in_migration", "T-2"],
    ["task_record_lost_in_migration", "T-1"],
  ]);
  expect(report.issues[0]?.hint).toContain("can't tell where they are");
  expect((await cli(repo, ["migrate"])).exitCode).toBe(6);
});

test("healthy, new, completed and archived tasks: no issue", async () => {
  const repo = await migrated();
  await quiet(repo);
  commit(repo.top);
  await quiet(repo);
  await ok(repo, ["task", "create", "three", ...ACTOR]);
  await quiet(repo);
  await ok(repo, ["task", "start", "T-1", ...ACTOR]);
  await ok(repo, ["task", "edit", "T-1", "--status", "Done", ...ACTOR]);
  await ok(repo, ["task", "complete", "T-1", ...ACTOR]);
  await ok(repo, ["task", "archive", "T-2", ...ACTOR]);
  await quiet(repo);
  git(repo.top, ["add", "-A"]);
  commit(repo.top);
  await quiet(repo);
});

test("removed on purpose in a later commit, also after a repair: no issue", async () => {
  const repo = await migrated();
  commit(repo.top);
  git(repo.top, ["rm", "-q", `${FOLDER}/T-1.json`]);
  commit(repo.top);
  await quiet(repo);

  const restored = await migrated();
  git(restored.top, ["rm", "-q", "--cached", `${FOLDER}/T-1.json`]);
  commit(restored.top);
  git(restored.top, ["add", "-A"]);
  commit(restored.top);
  git(restored.top, ["rm", "-q", `${FOLDER}/T-1.json`]);
  commit(restored.top);
  await quiet(restored);
});

test("a tracker that is private on purpose: no issue", async () => {
  // Ignored from the start: Git never held it.
  const never = await legacy("", ".quest/\n.opum/tasks/\n");
  renameSync(at(never, ".quest"), at(never, "away"));
  mkdirSync(at(never, ".opum"));
  renameSync(at(never, "away"), at(never, ".opum/tasks"));
  const born = temporary();
  git(born, ["init", "-q", "-b", "work"]);
  writeFileSync(join(born, ".gitignore"), ".opum/\n");
  git(born, ["add", "-A"]);
  commit(born);
  mkdirSync(join(born, ".opum"));
  renameSync(at(never, ".opum/tasks"), join(born, ".opum/tasks"));
  await quiet({ top: born, root: born });

  // Taken out of Git in a commit of its own, then moved.
  const later = await legacy();
  git(later.top, ["rm", "-r", "-q", "--cached", ".quest"]);
  writeFileSync(at(later, ".gitignore"), ".quest/\n.opum/\n");
  git(later.top, ["add", "-A"]);
  commit(later.top);
  mkdirSync(at(later, ".opum"));
  renameSync(at(later, ".quest"), at(later, ".opum/tasks"));
  await quiet(later);
});

test("no Git, and a repository without a commit: no issue, not checked", async () => {
  const plain = await migrated();
  rmSync(join(plain.top, ".git"), { recursive: true });
  await quiet(plain, plain.root, "not-a-git-repository");
  git(plain.top, ["init", "-q", "-b", "work"]);
  await quiet(plain, plain.root, "no-commit");
});

/** The migration on a branch of its own, brought to `work` afterwards. */
async function onBranch(
  damaged: boolean,
  how: "merge" | "squash",
): Promise<Repo> {
  const repo = await legacy();
  git(repo.top, ["checkout", "-q", "-b", "move"]);
  await ok(repo, ["migrate"]);
  if (damaged) damage(repo, "file", "committed");
  else commit(repo.top);
  git(repo.top, ["checkout", "-q", "-f", "work"]);
  if (how === "squash") {
    git(repo.top, ["merge", "-q", "--squash", "move"]);
    commit(repo.top);
  } else {
    writeFileSync(at(repo, "other"), "x\n");
    git(repo.top, ["add", "other"]);
    commit(repo.top);
    git(repo.top, ["merge", "-q", "--no-ff", "-m", "m", "move"]);
  }
  return repo;
}

for (const how of ["merge", "squash"] as const)
  test(`a ${how}: a healthy migration is quiet, a damaged one is found`, async () => {
    await quiet(await onBranch(false, how));
    const report = await doctor(await onBranch(true, how));
    expect(report.issues.map((i) => i.taskId)).toEqual(["T-1"]);
  });

/** `doctor` as text. */
async function said(repo: Repo): Promise<string> {
  process.env.OPUM_TASKS_TASK_STORE = repo.root;
  process.chdir(repo.root);
  const result = await runQuest(["doctor", "--plain"], false, false);
  process.chdir(previousDirectory);
  return result.stdout;
}

test("a shallow clone of a healthy repository: not checked, not damaged", async () => {
  const repo = await born();
  commit(repo.top);
  await quiet(repo);
  const shallow = cloned(repo, 1);
  await quiet(shallow, shallow.root, "shallow-clone");
  const text = await said(shallow);
  expect(text).toStartWith("healthy: true\nissues:\n  (empty)\n");
  expect(text.split("\n").filter((line) => line.includes("shallow"))).toEqual([
    expect.stringMatching(
      /^Records in Git: not checked\. This clone is shallow.*`git fetch --unshallow`.*doctor` again\.$/u,
    ),
  ]);
  expect(await said(repo)).toBe("healthy: true\nissues:\n  (empty)\n");
});

test("a shallow clone of a damaged repository: --unshallow gives the answer", async () => {
  const repo = await migrated();
  damage(repo, "folder", "committed");
  commit(repo.top);
  const shallow = cloned(repo, 1);
  await quiet(shallow, shallow.root, "shallow-clone");
  git(shallow.top, ["fetch", "-q", "--unshallow"]);
  const report = await doctor(shallow);
  expect(report.healthy).toBe(false);
  expect(report.issues.map((i) => [i.code, i.taskId])).toEqual([
    ["task_record_lost_in_migration", "T-1"],
    ["task_record_lost_in_migration", "T-2"],
  ]);
  expect((await cli(shallow, ["migrate"])).exitCode).toBe(6);
});

test("a shallow clone deep enough to show the loss reports it", async () => {
  const repo = await legacy();
  commit(repo.top);
  await ok(repo, ["migrate"]);
  damage(repo, "folder", "committed");
  commit(repo.top);
  // The move is the oldest commit here, so what came before it is missing.
  const short = cloned(repo, 2);
  await quiet(short, short.root, "shallow-clone");
  const deep = cloned(repo, 3);
  expect(git(deep.top, ["rev-parse", "--is-shallow-repository"])).toBe(
    "true\n",
  );
  const report = await doctor(deep);
  expect(report).toMatchObject({
    healthy: false,
    recordsInGit: { checked: true },
  });
  expect(report.issues.map((i) => i.taskId)).toEqual(["T-1", "T-2"]);
  expect((await cli(deep, ["migrate"])).exitCode).toBe(6);
});

test("the four pathspec variables of Git change no answer", async () => {
  const unrecorded = await migrated();
  damage(unrecorded, "folder", "committed");
  const gone = await migrated();
  git(gone.top, ["rm", "-q", "-f", `${FOLDER}/T-1.json`]);
  commit(gone.top);
  const healthy = await migrated();
  commit(healthy.top);
  const expected = [await doctor(unrecorded), await doctor(gone)];
  expect(expected.map((report) => report.healthy)).toEqual([false, false]);
  for (const name of ["LITERAL", "GLOB", "NOGLOB", "ICASE"]) {
    const variable = `GIT_${name}_PATHSPECS`;
    process.env[variable] = "1";
    try {
      // Only the program runs with the variable set, not the test's own Git.
      const reports = [await doctor(unrecorded), await doctor(gone)];
      expect(reports, variable).toEqual(expected);
      await quiet(healthy);
    } finally {
      delete process.env[variable];
    }
  }
});

const CALLS = [
  ["ls-files", "committed"],
  ["rev-parse -q", "committed"],
  ["cat-file", "committed"],
  ["rev-list", "committed"],
  // Asked only where the history names no move.
  ["rev-parse --is-shallow-repository", "born"],
  ["ls-tree", "committed"],
  ["check-ignore", "damaged"],
  ["config --bool --default", "damaged"],
] as const;

for (const [call, state] of CALLS)
  for (const [how, body] of [
    ["killed", "kill -9 $$"],
    ["empty", "cat >/dev/null 2>&1 </dev/null; exit 0"],
  ] as const) {
    // These two answer nothing with exit 0 when nothing matches.
    if (how === "empty" && call === "check-ignore") continue;
    test.skipIf(process.platform === "win32")(
      `git ${call} ${how}: could not check, never all good [not run on Windows: a shell script stands in for git]`,
      async () => {
        const repo = state === "born" ? await born() : await migrated();
        if (state === "damaged") damage(repo, "folder", "committed");
        else if (state === "committed") commit(repo.top);
        const stub = temporary();
        const real = spawnSync("sh", ["-c", "command -v git"], {
          encoding: "utf8",
        }).stdout.trim();
        writeFileSync(
          join(stub, "git"),
          `#!/bin/sh\ncase " $* " in\n  *" ${call} "*) ${body} ;;\nesac\nexec ${JSON.stringify(real)} "$@"\n`,
          { mode: 0o755 },
        );
        process.env.PATH = `${stub}:${previousPath ?? ""}`;
        const report = await doctor(repo);
        expect(report.healthy).toBe(false);
        expect(report.issues.map((i) => i.code)).toEqual([
          "git_records_unreadable",
        ]);
        // The hint names the call that gave no answer, not a later one.
        expect(report.issues[0]?.hint).toContain(`git ${call.split(" ")[0]}`);
        if (how === "killed")
          expect(report.issues[0]?.hint).toContain("SIGKILL");
        const again = await cli(repo, ["migrate"]);
        expect(again.exitCode, again.stdout).toBe(6);
      },
    );
  }

test("the texts no longer advise .gitignore for a task record", async () => {
  const half = await legacy();
  await ok(half, ["migrate"]);
  // Half recorded: the index lists the old folder again.
  git(half.top, ["reset", "-q"]);
  writeFileSync(at(half, ".opum/tasks/extra"), "x\n");
  const message = JSON.parse((await cli(half, ["migrate"])).stderr).message;
  expect(message).toContain("a task record must be in Git");
  expect(message).not.toContain("Add to .gitignore");

  const ignored = await legacy();
  mkdirSync(at(ignored, ".quest/cache"));
  writeFileSync(at(ignored, ".quest/cache/a"), "x\n");
  writeFileSync(at(ignored, ".gitignore"), ".quest/cache/\n");
  git(ignored.top, ["add", ".gitignore"]);
  commit(ignored.top);
  const result = await cli(ignored, ["migrate"]);
  const said = JSON.parse(result.stdout).data.message;
  expect(said).toContain("does not ignore them");
  expect(said).not.toContain("Add them to .gitignore");
  expect(readdirSync(at(ignored, ".opum/tasks"))).toContain("cache");
  expect(readFileSync(at(ignored, ".gitignore"), "utf8")).toBe(
    ".quest/cache/\n",
  );
});

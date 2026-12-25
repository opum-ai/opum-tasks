import { afterEach, expect, test } from "bun:test";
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
import { dirname, join } from "node:path";

import { runQuest } from "../src/cli/main.ts";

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

function temporary(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "otsk723r-")));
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
      expect(first?.commands?.[0]).toBe("git add -A -- .opum/tasks");

      const again = await cli(repo, ["migrate"]);
      expect(again.exitCode, again.stdout).toBe(6);
      const { message } = JSON.parse(again.stderr);
      expect(message).toContain("T-1");
      expect(commandsOf(message)).toEqual([...(first?.commands ?? [])]);

      run(repo.root, commandsOf(message));
      await healed(repo, tree);
    }, 30_000);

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
  }, 30_000);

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
}, 30_000);

test("a new task in the damaged folder is named as added too, and an edit is no difference", async () => {
  const repo = await migrated();
  damage(repo, "folder", "staged");
  writeFileSync(at(repo, ".opum/tasks/Tasks/T-3.json"), "{}\n");
  writeFileSync(at(repo, ".opum/tasks/Tasks/T-2.json"), "\n", { flag: "a" });
  const report = await cli(repo, ["migrate"]);
  const { message } = JSON.parse(report.stderr);
  expect(message).toContain("2 task records");
  expect(message).toContain("also adds: .opum/tasks/Tasks/T-3.json");
}, 30_000);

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
}, 30_000);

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
}, 30_000);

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
}, 30_000);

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
}, 30_000);

test("no Git, and a repository without a commit: no issue, not checked", async () => {
  const plain = await migrated();
  rmSync(join(plain.top, ".git"), { recursive: true });
  await quiet(plain, plain.root, "not-a-git-repository");
  git(plain.top, ["init", "-q", "-b", "work"]);
  await quiet(plain, plain.root, "no-commit");
}, 30_000);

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
  }, 30_000);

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
}, 30_000);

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
}, 30_000);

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
}, 30_000);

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
}, 60_000);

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
      30_000,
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
}, 30_000);

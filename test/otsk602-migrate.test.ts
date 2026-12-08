import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  migrateDataDirectory,
  rewriteManagedBlock,
  rewriteSchemaPaths,
} from "../src/application/migration/data-directory-migrate.ts";
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-602 / DEC-317 Q3: `opum tasks migrate`. One test per clause of the
 * contract, so removing a clause from the implementation turns exactly its test
 * red. Never run on this repository itself: every fixture is a temp directory.
 */

const roots: string[] = [];
const previousStore = process.env.OPUM_TASKS_TASK_STORE;
afterEach(async () => {
  if (previousStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = previousStore;
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const BLOCK_TEXT =
  "hand-written .quest/ mention\n<!-- quest:agent-instructions:begin -->\nDrive state through `quest`, never by editing `.quest/` by hand.\n<!-- quest:agent-instructions:end -->\nanother .quest/ mention outside the block\n";
const TASK =
  '{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"mentions .quest/ in a title"}\n';

function git(root: string, args: readonly string[]) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** A committed git worktree holding a legacy `.quest/` and instruction files. */
async function legacyRepo(options: { skill?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk602-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "work"]);
  await mkdir(join(root, ".quest", "tasks"), { recursive: true });
  await writeFile(
    join(root, ".quest", "workspace.toml"),
    "schemaVersion = 1\n",
  );
  await writeFile(join(root, ".quest", "tasks", "T-1.json"), TASK);
  await writeFile(join(root, "CLAUDE.md"), BLOCK_TEXT);
  await writeFile(join(root, "README.md"), "see .quest/ for records\n");
  if (options.skill) {
    await mkdir(join(root, ".claude", "skills", "quest"), { recursive: true });
    await writeFile(
      join(root, ".claude", "skills", "quest", "SKILL.md"),
      "s\n",
    );
  }
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  return root;
}

async function migrate(root: string, ...extra: string[]) {
  process.env.OPUM_TASKS_TASK_STORE = root;
  return runQuest(["migrate", ...extra, "--json"], false, false);
}

async function snapshot(root: string): Promise<string> {
  const lines: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of (
      await readdir(directory, { withFileTypes: true })
    ).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        lines.push(`${path}/`);
        await visit(path);
      } else lines.push(`${path} ${await readFile(path, "utf8")}`);
    }
  };
  await visit(root);
  return lines.join("\n");
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

test("idempotent: on a migrated workspace it exits 0, says so, and writes nothing", async () => {
  const root = await legacyRepo();
  expect((await migrate(root)).exitCode).toBe(0);
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "m",
  ]);
  const before = await snapshot(root);
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  const data = JSON.parse(again.stdout).data;
  expect(data.outcome).toBe("already-migrated");
  expect(data.message).toContain("Already migrated");
  expect(data.message).toContain("Nothing was written");
  expect(await snapshot(root)).toBe(before);
  expect(git(root, ["status", "--porcelain"])).toBe("");
});

test("--dry-run prints the full plan and writes nothing", async () => {
  const root = await legacyRepo();
  const before = await snapshot(root);
  const result = await migrate(root, "--dry-run");
  expect(result.exitCode).toBe(0);
  const data = JSON.parse(result.stdout).data;
  expect(data.dryRun).toBe(true);
  expect(data.moves).toEqual([{ from: ".quest/", to: ".opum/tasks/" }]);
  expect(data.rewrites).toEqual([
    { path: ".opum/tasks/tasks/T-1.json", kind: "schema-path" },
    { path: "CLAUDE.md", kind: "instruction-block" },
  ]);
  expect(await snapshot(root)).toBe(before);
  expect(git(root, ["status", "--porcelain"])).toBe("");
});

test("a real run moves the directory and rewrites ONLY $schema paths and the managed block", async () => {
  const root = await legacyRepo();
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  expect(await exists(join(root, ".quest"))).toBe(false);
  const task = await readFile(join(root, ".opum/tasks/tasks/T-1.json"), "utf8");
  // The $schema value moved; the same text in a title did not.
  expect(task).toContain('"$schema":"../../.opum/tasks/schemas/task.json"');
  expect(task).toContain("mentions .quest/ in a title");
  const claude = await readFile(join(root, "CLAUDE.md"), "utf8");
  expect(claude).toContain("never by editing `.opum/tasks/` by hand.");
  expect(claude).toContain("hand-written .quest/ mention");
  expect(claude).toContain("another .quest/ mention outside the block");
  // Other references are not migrate's job.
  expect(await readFile(join(root, "README.md"), "utf8")).toBe(
    "see .quest/ for records\n",
  );
});

test("no backup copy: nothing but the moved directory and the rewritten files changes", async () => {
  const root = await legacyRepo();
  await migrate(root);
  const top = (await readdir(root)).sort();
  expect(top).toEqual([".git", ".opum", "CLAUDE.md", "README.md"]);
  expect(await readdir(join(root, ".opum"))).toEqual(["tasks"]);
});

test("in a git worktree it stages the move as a rename and never commits", async () => {
  const root = await legacyRepo();
  const head = git(root, ["rev-parse", "HEAD"]);
  const result = await migrate(root);
  expect(JSON.parse(result.stdout).data.staged).toBe(true);
  expect(git(root, ["rev-parse", "HEAD"])).toBe(head);
  const status = git(root, ["status", "--porcelain"]);
  expect(status).toContain(
    "R  .quest/workspace.toml -> .opum/tasks/workspace.toml",
  );
  expect(status).toMatch(/^M {2}CLAUDE\.md$/mu);
  // Everything is staged: no unstaged or untracked residue.
  expect(
    status.split("\n").filter((line) => /^( \S|\?\?)/u.test(line)),
  ).toEqual([]);
});

test("a dirty tree under the touched paths refuses with exit 5 and writes nothing", async () => {
  for (const dirty of [
    ".quest/tasks/T-1.json",
    "CLAUDE.md",
    ".quest/untracked.json",
  ]) {
    const root = await legacyRepo();
    await writeFile(join(root, dirty), "changed\n", { flag: "a" });
    const before = await snapshot(root);
    const result = await migrate(root);
    expect(result.exitCode, dirty).toBe(5);
    expect(JSON.parse(result.stderr).error_type).toBe("conflict");
    expect(JSON.parse(result.stderr).message).toContain(dirty);
    expect(await snapshot(root)).toBe(before);
  }
});

test("a dirty file OUTSIDE the touched paths does not block migrate", async () => {
  const root = await legacyRepo();
  await writeFile(join(root, "README.md"), "edited\n");
  expect((await migrate(root)).exitCode).toBe(0);
});

test("both directories present: exit 5, names both paths, nothing merged or written", async () => {
  const root = await legacyRepo();
  await mkdir(join(root, ".opum", "tasks"), { recursive: true });
  const before = await snapshot(root);
  const result = await migrate(root);
  expect(result.exitCode).toBe(5);
  const error = JSON.parse(result.stderr);
  expect(error.error_type).toBe("conflict");
  expect(error.message).toContain(".quest/");
  expect(error.message).toContain(".opum/tasks/");
  expect(result.stderr).not.toContain("Warning:");
  expect(await snapshot(root)).toBe(before);
});

test("a leftover pre-rename skill is printed, with and without --dry-run, and never deleted", async () => {
  for (const extra of [[], ["--dry-run"]]) {
    const root = await legacyRepo({ skill: true });
    const result = await migrate(root, ...extra);
    expect(JSON.parse(result.stdout).data.leftovers).toEqual([
      ".claude/skills/quest/SKILL.md",
    ]);
    expect(await exists(join(root, ".claude/skills/quest/SKILL.md"))).toBe(
      true,
    );
  }
  process.env.OPUM_TASKS_TASK_STORE = await legacyRepo({ skill: true });
  const plain = await runQuest(
    ["migrate", "--dry-run", "--plain"],
    false,
    false,
  );
  expect(plain.stdout).toContain("Leftover: .claude/skills/quest/SKILL.md");
});

test("exit codes come from the existing table: usage is 2, refusals are 5, success is 0", async () => {
  const root = await legacyRepo();
  process.env.OPUM_TASKS_TASK_STORE = root;
  expect(
    (await runQuest(["migrate", "--bogus", "--json"], false, false)).exitCode,
  ).toBe(2);
  expect(
    (await runQuest(["migrate", "extra", "--json"], false, false)).exitCode,
  ).toBe(2);
  expect((await migrate(root, "--dry-run")).exitCode).toBe(0);
});

test("outside a git worktree the move is a plain rename and nothing is staged", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk602-nogit-")));
  roots.push(root);
  await mkdir(join(root, ".quest", "tasks"), { recursive: true });
  await writeFile(join(root, ".quest", "tasks", "T-1.json"), TASK);
  const report = await migrateDataDirectory(root, { dryRun: false });
  expect(report.staged).toBe(false);
  expect(await exists(join(root, ".quest"))).toBe(false);
  expect(
    await readFile(join(root, ".opum/tasks/tasks/T-1.json"), "utf8"),
  ).toContain(".opum/tasks/schemas");
});

test("the rewrite functions touch only $schema values and the managed block", () => {
  expect(
    rewriteSchemaPaths('{"$schema":"../.quest/x.json","t":".quest/y"}'),
  ).toBe('{"$schema":"../.opum/tasks/x.json","t":".quest/y"}');
  expect(
    rewriteSchemaPaths(
      "# yaml-language-server: $schema=../.quest/s.json\nbody .quest/",
    ),
  ).toBe("# yaml-language-server: $schema=../.opum/tasks/s.json\nbody .quest/");
  expect(rewriteManagedBlock(BLOCK_TEXT)).toContain("`.opum/tasks/` by hand");
  expect(rewriteManagedBlock("no markers .quest/")).toBe("no markers .quest/");
});

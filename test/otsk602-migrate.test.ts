import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  applyQuestAgentInstructions,
  checkQuestAgentInstructions,
  questSkillContent,
  questSkillDoc,
  questSkillMarker,
} from "../src/application/agents/agent-instructions.ts";
import {
  migrateDataDirectory,
  rewriteManagedBlock,
  rewriteSchemaPathValue,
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
/** A `$schema` value with Windows separators, JSON-escaped as a JSON string
 * holds them: the path maths must see the decoded value, not the escapes. */
const WINDOWS_SCHEMA =
  '{"$schema":"..\\\\..\\\\.quest\\\\schemas\\\\task.json","id":"W-1"}\n';
/** Bytes that are not UTF-8 at all, carrying a `$schema` a decoder would
 * happily rewrite and re-encode into something else. */
const NOT_UTF8 = Buffer.from(
  '{"$schema":"../../.quest/schemas/task.json","t":"caf\xe9"}\n',
  "latin1",
);
const TASK =
  '{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"mentions .quest/ in a title"}\n';
/** The body a pre-rename skill fixture carries: the generated marker makes it
 * Quest's own file, which is what migrate reports (DEC-329 (a1)). */
const GENERATED_SKILL = `${questSkillMarker}\n`;
/** The file that TASK's `$schema` points at moves with the directory, so after
 * the move the value is the MINIMAL relative path to the same file: from
 * `.opum/tasks/tasks/` the sibling `schemas/` is one level up. (The leader's
 * worked example wrote `../../../.opum/tasks/schemas/task.json`, which resolves
 * to the same file but is not what `path.relative` returns; the invariant is
 * the resolved file, and it is asserted directly below.) */
const TASK_SCHEMA_AFTER = '"$schema":"../schemas/task.json"';
/** A synthetic workspace for the pure rewrite functions. */
const SYNTHETIC = {
  root: "/repo",
  from: "/repo/.quest/tasks",
  to: "/repo/.opum/tasks/tasks",
} as const;

function git(root: string, args: readonly string[]) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** A committed git worktree holding a legacy `.quest/` and instruction files. */
async function legacyRepo(
  options: {
    skill?: boolean;
    /** The codex/antigravity pre-rename skill path, beside {@link skill}. */
    codexSkill?: boolean;
    /** The skill body to write instead of {@link GENERATED_SKILL}; a body
     * without the marker is a hand-written file migrate must not report. */
    skillBody?: string;
    /** Extra instruction files, each carrying the same managed block. */
    instructions?: boolean;
    /** The managed block to install in CLAUDE.md instead of {@link BLOCK_TEXT}. */
    block?: string;
    /** Extra files under `.quest/tasks/`, written byte for byte. */
    extra?: readonly { readonly name: string; readonly bytes: Buffer }[];
    /** A `.gitignore` body committed with the fixture. */
    gitignore?: string;
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk602-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "work"]);
  await mkdir(join(root, ".quest", "tasks"), { recursive: true });
  await writeFile(
    join(root, ".quest", "workspace.toml"),
    "schemaVersion = 1\n",
  );
  await writeFile(join(root, ".quest", "tasks", "T-1.json"), TASK);
  for (const file of options.extra ?? [])
    await writeFile(join(root, ".quest", "tasks", file.name), file.bytes);
  await writeFile(join(root, "CLAUDE.md"), options.block ?? BLOCK_TEXT);
  if (options.instructions)
    for (const name of ["AGENTS.md", "GEMINI.md"])
      await writeFile(join(root, name), `${name} header\n${BLOCK_TEXT}`);
  await writeFile(join(root, "README.md"), "see .quest/ for records\n");
  if (options.gitignore !== undefined)
    await writeFile(join(root, ".gitignore"), options.gitignore);
  if (options.skill) {
    await mkdir(join(root, ".claude", "skills", "quest"), { recursive: true });
    await writeFile(
      join(root, ".claude", "skills", "quest", "SKILL.md"),
      options.skillBody ?? GENERATED_SKILL,
    );
  }
  if (options.codexSkill) {
    await mkdir(join(root, ".agents", "skills", "quest"), { recursive: true });
    await writeFile(
      join(root, ".agents", "skills", "quest", "SKILL.md"),
      options.skillBody ?? GENERATED_SKILL,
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
  // DEC-329 rule 1: a dry run reports `planned`, never `migrated`.
  expect(data.outcome).toBe("planned");
  expect(data.dirty).toEqual([]);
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
  expect(task).toContain(TASK_SCHEMA_AFTER);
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

test("DEC-329: a dry run on a dirty tree prints the plan, names the dirty entries and exits 5", async () => {
  const root = await legacyRepo();
  await writeFile(join(root, ".quest/tasks/T-1.json"), "changed\n", {
    flag: "a",
  });
  const before = await snapshot(root);
  const result = await migrate(root, "--dry-run");
  // The refusal survives the preview: the plan prints, and the exit code says
  // a real run would write nothing.
  expect(result.exitCode).toBe(5);
  const data = JSON.parse(result.stdout).data;
  expect(data.outcome).toBe("planned");
  expect(data.dryRun).toBe(true);
  expect(data.dirty).toEqual([".quest/tasks/T-1.json"]);
  expect(data.moves).toEqual([{ from: ".quest/", to: ".opum/tasks/" }]);
  expect(data.rewrites).toHaveLength(2);
  expect(data.message).toContain("exits 5");
  expect(await snapshot(root)).toBe(before);

  // The plain form lists the dirty entry too, and carries the same exit code.
  process.env.OPUM_TASKS_TASK_STORE = root;
  const plain = await runQuest(
    ["migrate", "--dry-run", "--plain"],
    false,
    false,
  );
  expect(plain.exitCode).toBe(5);
  expect(plain.stdout).toContain(".quest/tasks/T-1.json");
  expect(plain.stdout).toContain("planned");
  expect(await snapshot(root)).toBe(before);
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

test("both legacy skill paths are reported with the manual remedy on a real run, and neither file is rewritten or removed", async () => {
  const root = await legacyRepo({ skill: true, codexSkill: true });
  const real = await migrate(root);
  expect(real.exitCode).toBe(0);
  const data = JSON.parse(real.stdout).data;
  expect(data.leftovers).toEqual([
    ".claude/skills/quest/SKILL.md",
    ".agents/skills/quest/SKILL.md",
  ]);
  // Read for rewrite? No: the rewrite set is the moved `$schema` files and the
  // managed blocks, and it names neither skill path.
  const rewritten = data.rewrites.map(
    (rewrite: { path: string }) => rewrite.path,
  );
  expect(rewritten).not.toContain(".claude/skills/quest/SKILL.md");
  expect(rewritten).not.toContain(".agents/skills/quest/SKILL.md");
  // Removed? No: both are still on disk, byte for byte.
  expect(
    await readFile(join(root, ".claude/skills/quest/SKILL.md"), "utf8"),
  ).toBe(GENERATED_SKILL);
  expect(
    await readFile(join(root, ".agents/skills/quest/SKILL.md"), "utf8"),
  ).toBe(GENERATED_SKILL);

  // A REAL run in the human form prints the line and its manual remedy.
  const plainRoot = await legacyRepo({ skill: true, codexSkill: true });
  process.env.OPUM_TASKS_TASK_STORE = plainRoot;
  const plain = await runQuest(["migrate"], false, false);
  expect(plain.exitCode).toBe(0);
  expect(plain.stdout).toContain(
    "Leftover: .claude/skills/quest/SKILL.md is from the pre-rename release and is not removed by migrate.",
  );
  expect(plain.stdout).toContain(
    "Regenerate the skill, then delete .claude/skills/quest/ by hand.",
  );
  expect(plain.stdout).toContain(
    "Regenerate the skill, then delete .agents/skills/quest/ by hand.",
  );
  expect(
    await readFile(join(plainRoot, ".claude/skills/quest/SKILL.md"), "utf8"),
  ).toBe(GENERATED_SKILL);
});

test("DEC-329 (a1): a marker-less file at a pre-rename skill path is the user's own and is not reported", async () => {
  const root = await legacyRepo({
    skill: true,
    codexSkill: true,
    skillBody: "my own skill\n",
  });
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.leftovers).toEqual([]);
  // Not ours means not named, not rewritten and not removed.
  expect(
    await readFile(join(root, ".claude/skills/quest/SKILL.md"), "utf8"),
  ).toBe("my own skill\n");
  expect(
    await readFile(join(root, ".agents/skills/quest/SKILL.md"), "utf8"),
  ).toBe("my own skill\n");

  // The same absence in the human form, on a dry run so the fixture stays put.
  process.env.OPUM_TASKS_TASK_STORE = root;
  const plain = await runQuest(
    ["migrate", "--dry-run", "--plain"],
    false,
    false,
  );
  expect(plain.exitCode).toBe(0);
  expect(plain.stdout).not.toContain("Leftover:");
});

test("DEC-329 (a1): the marker is pinned to the provenance line both generator variants write", () => {
  // Pinned as a literal, not through the constant the fixtures use: rewording
  // the provenance sentence in agent-instructions.ts must redden here rather
  // than leave every test green while migrate silently stops reporting every
  // historical leftover (OTSK-612).
  const HISTORICAL = "This skill is a pointer, not a manual";
  expect(questSkillMarker).toBe(HISTORICAL);
  expect(questSkillContent).toContain(HISTORICAL);
  expect(questSkillDoc("plugin")).toContain(HISTORICAL);
});

test("with no legacy skill path, migrate reports no leftover and prints no line, in either mode", async () => {
  const root = await legacyRepo();
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.leftovers).toEqual([]);
  const plainRoot = await legacyRepo();
  process.env.OPUM_TASKS_TASK_STORE = plainRoot;
  const plain = await runQuest(["migrate"], false, false);
  expect(plain.exitCode).toBe(0);
  expect(plain.stdout).not.toContain("Leftover:");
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
  ).toContain(TASK_SCHEMA_AFTER);
});

test("every instruction file migrate rewrites is covered, not just CLAUDE.md", async () => {
  const root = await legacyRepo({ instructions: true });
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
    const text = await readFile(join(root, name), "utf8");
    expect(text, name).toContain("never by editing `.opum/tasks/` by hand.");
    expect(text, name).toContain("another .quest/ mention outside the block");
  }
  expect(
    JSON.parse(result.stdout).data.rewrites.filter(
      (r: { kind: string }) => r.kind === "instruction-block",
    ),
  ).toHaveLength(3);
});

test("the generated block names no data directory, so migrate leaves it byte-identical and the currency check stays current", async () => {
  // The measurement the managed-block decision rests on: the block the exporter
  // generates carries no `.quest` or `.opum` path, so migration cannot put it
  // out of step with its own generator.
  const block = applyQuestAgentInstructions("hand notes\n", "claude");
  expect(block).not.toContain(".quest/");
  const root = await legacyRepo({ block });
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  const after = await readFile(join(root, "CLAUDE.md"), "utf8");
  expect(after).toBe(block);
  expect(checkQuestAgentInstructions(after, "claude").state).toBe("current");
  expect(JSON.parse(result.stdout).data.rewrites).toEqual([
    { path: ".opum/tasks/tasks/T-1.json", kind: "schema-path" },
  ]);
});

test("a symlinked .quest is refused with exit 5 and nothing is written", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk602-link-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "work"]);
  const held = join(root, "held");
  await mkdir(join(held, "tasks"), { recursive: true });
  await writeFile(join(held, "tasks", "T-1.json"), TASK);
  await symlink(held, join(root, ".quest"));
  const result = await migrate(root);
  expect(result.exitCode).toBe(5);
  const error = JSON.parse(result.stderr);
  expect(error.error_type).toBe("conflict");
  expect(error.message).toContain("symbolic link");
  // The link is untouched, its target still holds the records, and no new
  // directory appeared.
  expect(await readFile(join(held, "tasks", "T-1.json"), "utf8")).toBe(TASK);
  expect((await readdir(root)).sort()).toEqual([".git", ".quest", "held"]);
});

test("a file that is not UTF-8 is moved unchanged instead of being decoded and re-encoded", async () => {
  const root = await legacyRepo({
    extra: [{ name: "L-1.json", bytes: NOT_UTF8 }],
  });
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  const moved = await readFile(join(root, ".opum/tasks/tasks/L-1.json"));
  expect(moved.equals(NOT_UTF8)).toBe(true);
});

test("a write that fails midway is rolled back, so a re-run after the fix completes and never reports a half-migrated workspace", async () => {
  const root = await legacyRepo();
  const before = await snapshot(root);
  await chmod(join(root, "CLAUDE.md"), 0o444);
  const failed = await migrate(root);
  expect(failed.exitCode).not.toBe(0);
  // Nothing moved, the schema rewrite that had already landed was put back, and
  // the tree is not left dirty by migrate's own partial work.
  expect(await snapshot(root)).toBe(before);
  expect(git(root, ["status", "--porcelain"])).toBe("");
  await chmod(join(root, "CLAUDE.md"), 0o644);
  expect((await migrate(root)).exitCode).toBe(0);
  expect(await exists(join(root, ".quest"))).toBe(false);
  expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toContain(
    "never by editing `.opum/tasks/` by hand.",
  );
});

test("a gitignored .quest still moves: plain rename, and the new directory is staged", async () => {
  const root = await legacyRepo({ gitignore: ".quest/\n" });
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.staged).toBe(true);
  expect(await exists(join(root, ".quest"))).toBe(false);
  expect(
    await readFile(join(root, ".opum/tasks/tasks/T-1.json"), "utf8"),
  ).toContain(TASK_SCHEMA_AFTER);
  expect(git(root, ["status", "--porcelain"])).toContain(
    "A  .opum/tasks/tasks/T-1.json",
  );
});

test("a move that fails after the rewrites is undone, so the workspace is byte-identical and a re-run completes", async () => {
  const root = await legacyRepo();
  // A read-only `.opum` makes both the `git mv` and the plain-rename fallback
  // fail, which is the window the rewrites used to survive into.
  await mkdir(join(root, ".opum"));
  await chmod(join(root, ".opum"), 0o555);
  const before = await snapshot(root);
  const failed = await migrate(root);
  expect(failed.exitCode).not.toBe(0);
  // The RENAME is what failed, not a write: the message names it, so this test
  // cannot pass vacuously by breaking the writes instead.
  expect(JSON.parse(failed.stderr).error_type).toBe("denied");
  expect(JSON.parse(failed.stderr).message).toContain("rename");
  expect(await snapshot(root)).toBe(before);
  expect(git(root, ["status", "--porcelain"])).toBe("");
  expect(await exists(join(root, ".quest"))).toBe(true);
  await chmod(join(root, ".opum"), 0o755);
  expect((await migrate(root)).exitCode).toBe(0);
  expect(await exists(join(root, ".quest"))).toBe(false);
  expect(
    await readFile(join(root, ".opum/tasks/tasks/T-1.json"), "utf8"),
  ).toContain(TASK_SCHEMA_AFTER);
});

test("a staging failure after a successful move says so, keeps the move, and exits 6", async () => {
  // `.opum/` ignored makes `git add` refuse the moved paths. The move itself
  // still succeeds, so the honest answer is "moved and rewritten, staging
  // failed" with the git command, not a rollback of correct work.
  const root = await legacyRepo({ gitignore: ".opum/\n" });
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.error_type).toBe("drift");
  expect(error.message).toContain("staging them failed");
  expect(error.message).toContain("git add -A --");
  expect(await exists(join(root, ".quest"))).toBe(false);
  expect(
    await readFile(join(root, ".opum/tasks/tasks/T-1.json"), "utf8"),
  ).toContain(TASK_SCHEMA_AFTER);
});

test("the rewrite functions touch only $schema values and the managed block", () => {
  // `../../` from `.quest/tasks/` reaches the workspace root, so this names
  // `.quest/x.json`; the moved file reaches the same file one level up.
  expect(
    rewriteSchemaPaths(
      '{"$schema":"../../.quest/x.json","t":".quest/y"}',
      SYNTHETIC,
    ),
  ).toBe('{"$schema":"../x.json","t":".quest/y"}');
  expect(
    rewriteSchemaPaths(
      "# yaml-language-server: $schema=../../.quest/s.json\nbody .quest/",
      SYNTHETIC,
    ),
  ).toBe("# yaml-language-server: $schema=../s.json\nbody .quest/");
  expect(rewriteManagedBlock(BLOCK_TEXT)).toContain("`.opum/tasks/` by hand");
  expect(rewriteManagedBlock("no markers .quest/")).toBe("no markers .quest/");
});

test("a rewritten value resolves to the file the old value resolved to, never to a shifted one", () => {
  // The leader's worked case: `.quest/tasks/T-1.json` naming
  // `../../.quest/schemas/task.json` resolves to <root>/.quest/schemas/task.json;
  // after the move the same file is <root>/.opum/tasks/schemas/task.json, and
  // the value written into `.opum/tasks/tasks/` must resolve there.
  const before = posix.resolve(
    SYNTHETIC.from,
    "../../.quest/schemas/task.json",
  );
  expect(before).toBe("/repo/.quest/schemas/task.json");
  const next = rewriteSchemaPathValue(
    "../../.quest/schemas/task.json",
    SYNTHETIC,
  );
  expect(next).toBe("../schemas/task.json");
  expect(posix.resolve(SYNTHETIC.to, next)).toBe(
    "/repo/.opum/tasks/schemas/task.json",
  );
  // A relative value that never mentioned .quest/ still shifts by one level.
  expect(rewriteSchemaPathValue("../../schemas/task.json", SYNTHETIC)).toBe(
    "../../../schemas/task.json",
  );
  // A URL is not a path and is left alone, even when it says .quest/.
  expect(
    rewriteSchemaPathValue(
      "https://example.test/.quest/schema.json",
      SYNTHETIC,
    ),
  ).toBe("https://example.test/.quest/schema.json");
  // An absolute path under the legacy directory maps directly and stays
  // absolute; one outside it is untouched.
  expect(
    rewriteSchemaPathValue("/repo/.quest/schemas/task.json", SYNTHETIC),
  ).toBe("/repo/.opum/tasks/schemas/task.json");
  expect(rewriteSchemaPathValue("/opt/schemas/task.json", SYNTHETIC)).toBe(
    "/opt/schemas/task.json",
  );
});

test("a $schema value with Windows separators is recomputed and keeps its own separator", () => {
  expect(rewriteSchemaPaths(WINDOWS_SCHEMA, SYNTHETIC)).toBe(
    `${String.raw`{"$schema":"..\\schemas\\task.json","id":"W-1"}`}\n`,
  );
  expect(
    rewriteSchemaPaths(
      String.raw`# yaml-language-server: $schema=..\.quest\s.json`,
      SYNTHETIC,
    ),
  ).toBe(String.raw`# yaml-language-server: $schema=..\.quest\s.json`);
  // `../.quest/s.json` really names `.quest/.quest/s.json`, so it is left as it
  // is: the resolved file did not move. Substitution would have "fixed" it into
  // a path that no longer resolves.
  expect(
    rewriteSchemaPaths(
      String.raw`# yaml-language-server: $schema=..\..\.quest\s.json`,
      SYNTHETIC,
    ),
  ).toBe(String.raw`# yaml-language-server: $schema=..\s.json`);
});

test("every managed block in a file is rewritten, not only the first", () => {
  const twice = `${BLOCK_TEXT}${BLOCK_TEXT}`;
  expect(
    rewriteManagedBlock(twice).split("`.opum/tasks/` by hand"),
  ).toHaveLength(3);
});

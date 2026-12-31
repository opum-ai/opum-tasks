import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import {
  applyQuestAgentInstructions,
  checkQuestAgentInstructions,
  questSkillContent,
  questSkillDoc,
  questSkillMarker,
} from "../src/application/agents/agent-instructions.ts";
import {
  gitFailureReason,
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

// An older test here took longer than Bun's 5 seconds on a loaded computer.
setDefaultTimeout(60_000);

const roots: string[] = [];
const previousStore = process.env.OPUM_TASKS_TASK_STORE;
const previousPath = process.env.PATH;
afterEach(async () => {
  if (previousStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = previousStore;
  if (previousPath === undefined) delete process.env.PATH;
  else process.env.PATH = previousPath;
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
/** A page under `.quest/` with its own `$schema` line, moved and rewritten. */
const PAGE = '{"$schema":"../../.quest/schemas/page.json","id":"P-1"}\n';
/** A user-owned page outside the moving folder, carrying a `$schema` line of
 * its own; migrate does not rewrite pages outside the data directory. */
const USER_PAGE =
  "# yaml-language-server: $schema=../.quest/schemas/page.json\nuser page\n";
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
    /** Place the workspace this far below the repository top. */
    workspace?: string;
    /** Put the workspace directory itself under a name with a space. */
    spaceInRoot?: boolean;
    /** Name the workspace directory itself. */
    rootName?: string;
  } = {},
) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "otsk602-")));
  roots.push(base);
  let repoRoot = base;
  let root = base;
  if (options.workspace !== undefined) {
    root = join(base, options.workspace);
  } else if (options.rootName !== undefined || options.spaceInRoot) {
    root = join(base, options.rootName ?? "work space");
    repoRoot = root;
  }
  if (root !== base) await mkdir(root, { recursive: true });
  const canonicalRoot = await realpath(root);
  git(repoRoot, ["init", "-q", "-b", "work"]);
  await mkdir(join(canonicalRoot, ".quest", "tasks"), { recursive: true });
  await writeFile(
    join(canonicalRoot, ".quest", "workspace.toml"),
    "schemaVersion = 1\n",
  );
  await writeFile(join(canonicalRoot, ".quest", "tasks", "T-1.json"), TASK);
  for (const file of options.extra ?? [])
    await writeFile(
      join(canonicalRoot, ".quest", "tasks", file.name),
      file.bytes,
    );
  await writeFile(
    join(canonicalRoot, "CLAUDE.md"),
    options.block ?? BLOCK_TEXT,
  );
  if (options.instructions)
    for (const name of ["AGENTS.md", "GEMINI.md"])
      await writeFile(
        join(canonicalRoot, name),
        `${name} header\n${BLOCK_TEXT}`,
      );
  await writeFile(
    join(canonicalRoot, "README.md"),
    "see .quest/ for records\n",
  );
  if (options.gitignore !== undefined)
    await writeFile(join(canonicalRoot, ".gitignore"), options.gitignore);
  if (options.skill) {
    await mkdir(join(canonicalRoot, ".claude", "skills", "quest"), {
      recursive: true,
    });
    await writeFile(
      join(canonicalRoot, ".claude", "skills", "quest", "SKILL.md"),
      options.skillBody ?? GENERATED_SKILL,
    );
  }
  if (options.codexSkill) {
    await mkdir(join(canonicalRoot, ".agents", "skills", "quest"), {
      recursive: true,
    });
    await writeFile(
      join(canonicalRoot, ".agents", "skills", "quest", "SKILL.md"),
      options.skillBody ?? GENERATED_SKILL,
    );
  }
  git(canonicalRoot, ["add", "-A"]);
  git(canonicalRoot, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  return canonicalRoot;
}

async function migrate(root: string, ...extra: string[]) {
  process.env.OPUM_TASKS_TASK_STORE = root;
  return runQuest(["migrate", ...extra, "--json"], false, false);
}

/** The state a kill between the folder move on disk and the index update
 * leaves: the old directory is gone, the new one is in its place, and the
 * index still lists every file under the old path. */
async function halfMoved(root: string): Promise<void> {
  await mkdir(join(root, ".opum"), { recursive: true });
  await rename(join(root, ".quest"), join(root, ".opum", "tasks"));
}

const REWRITABLE = /\.(json|toml|md|ya?ml)$/u;

async function walkFiles(directory: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...(await walkFiles(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** The rewrites `migrate` writes on disk BEFORE it moves the folder, applied
 * without moving anything: the exact state a kill leaves once the folder has
 * been moved as well. */
async function applyMigrateRewrites(root: string): Promise<void> {
  const legacy = join(root, ".quest");
  for (const file of await walkFiles(legacy)) {
    if (!REWRITABLE.test(file)) continue;
    const before = await readFile(file, "utf8");
    const migrated = join(".opum/tasks", relative(legacy, file));
    const after = rewriteSchemaPaths(before, {
      root,
      from: dirname(file),
      to: dirname(join(root, migrated)),
    });
    if (after !== before) await writeFile(file, after, "utf8");
  }
  for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
    const file = join(root, name);
    if (!(await exists(file))) continue;
    const before = await readFile(file, "utf8");
    const after = rewriteManagedBlock(before);
    if (after !== before) await writeFile(file, after, "utf8");
  }
}

/** The whole half-done state built as migrate leaves it: rewrites on disk, the
 * folder moved, and the git index still at the old paths. */
async function halfDoneAsMigrateLeavesIt(root: string): Promise<void> {
  await applyMigrateRewrites(root);
  await halfMoved(root);
}

async function commitFiles(
  root: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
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
    "fixture",
  ]);
}

/** The command text the message names after `Run: `, taken from the message
 * itself rather than rebuilt by the test. */
function printedCommand(message: string): string {
  const marker = "Run: ";
  const at = message.lastIndexOf(marker);
  if (at === -1) throw new Error(`message names no command: ${message}`);
  return message.slice(at + marker.length).trim();
}

/** Run the command the message printed through a shell, the way the user
 * would, from the workspace root or from `cwd`. */
function runPrintedCommand(root: string, message: string, cwd = root): void {
  const command = printedCommand(message);
  const result = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
  });
  if (result.status !== 0)
    throw new Error(
      `printed command failed (${result.status}): ${command}\n${result.stderr}`,
    );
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

test("a staged move is not a half-recorded move: a repeat exits 0 already-migrated", async () => {
  const root = await legacyRepo();
  expect((await migrate(root)).exitCode).toBe(0);
  // The move is staged and uncommitted; the index no longer lists .quest/.
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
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
    expect(JSON.parse(result.stderr).message).toContain("git restore");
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
  const again = await migrateDataDirectory(root, { dryRun: false });
  expect(again.outcome).toBe("already-migrated");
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
  const task = join(root, ".quest/tasks/T-1.json");
  const taskBefore = await readFile(task);
  // A read-only workspace root lets the rewrite inside .quest/tasks/ land and
  // makes the second rewrite, CLAUDE.md in the root, fail when its temporary
  // file is created.
  await chmod(root, 0o555);
  const failed = await migrate(root);
  expect(failed.exitCode).not.toBe(0);
  await chmod(root, 0o755);
  // Nothing moved, the schema rewrite that had already landed was put back, and
  // the tree is not left dirty by migrate's own partial work.
  expect(await snapshot(root)).toBe(before);
  expect((await readFile(task)).equals(taskBefore)).toBe(true);
  expect(git(root, ["status", "--porcelain"])).toBe("");
  expect((await migrate(root)).exitCode).toBe(0);
  expect(await exists(join(root, ".quest"))).toBe(false);
  expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toContain(
    "never by editing `.opum/tasks/` by hand.",
  );
});

test("a read-only file is rewritten through a rename and keeps its permissions", async () => {
  const root = await legacyRepo();
  const claude = join(root, "CLAUDE.md");
  const task = join(root, ".quest/tasks/T-1.json");
  await chmod(claude, 0o444);
  await chmod(task, 0o600);
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect((await stat(claude)).mode & 0o777).toBe(0o444);
  expect(await readFile(claude, "utf8")).toContain(
    "never by editing `.opum/tasks/` by hand.",
  );
  const moved = join(root, ".opum/tasks/tasks/T-1.json");
  expect((await stat(moved)).mode & 0o777).toBe(0o600);
  expect(await readFile(moved, "utf8")).toContain(TASK_SCHEMA_AFTER);
});

test("when a step back fails, the message names the file and says its old text is in Git", async () => {
  const root = await legacyRepo();
  await mkdir(join(root, ".opum"));
  await chmod(join(root, ".opum"), 0o555);
  let failure: unknown;
  try {
    await migrateDataDirectory(root, {
      dryRun: false,
      onStep: (step) => {
        if (step === "rewritten") chmodSync(root, 0o555);
      },
    });
  } catch (error) {
    failure = error;
  }
  await chmod(root, 0o755);
  await chmod(join(root, ".opum"), 0o755);
  expect(failure).toBeInstanceOf(Error);
  const message = failure instanceof Error ? failure.message : "";
  expect(message).toContain("CLAUDE.md");
  expect(message).not.toContain("T-1.json");
  expect(message).toContain("The old text of CLAUDE.md is in Git.");
  expect(message).toContain("run migrate again");
  expect(message).toContain("restore");
});

test("a put-back failure from below the project folder ends with the restore command and its -C", async () => {
  const root = await legacyRepo();
  const below = join(root, "nested");
  await mkdir(below);
  await mkdir(join(root, ".opum"));
  await chmod(join(root, ".opum"), 0o555);
  let failure: unknown;
  try {
    await migrateDataDirectory(root, {
      dryRun: false,
      cwd: below,
      onStep: (step) => {
        if (step === "rewritten") chmodSync(root, 0o555);
      },
    });
  } catch (error) {
    failure = error;
  }
  await chmod(root, 0o755);
  await chmod(join(root, ".opum"), 0o755);
  expect(failure).toBeInstanceOf(Error);
  const message = failure instanceof Error ? failure.message : "";
  const command = printedCommand(message);
  expect(message.endsWith(command)).toBe(true);
  expect(command.startsWith("git -C ")).toBe(true);
});

test("a put-back failure beside a file changed meanwhile names both and ends with the restore command", async () => {
  const root = await legacyRepo();
  await mkdir(join(root, ".opum"));
  await chmod(join(root, ".opum"), 0o555);
  let failure: unknown;
  try {
    await migrateDataDirectory(root, {
      dryRun: false,
      onStep: (step) => {
        if (step === "rewritten") {
          chmodSync(root, 0o555);
          writeFileSync(join(root, ".quest/tasks/T-1.json"), "foreign edit\n");
        }
      },
    });
  } catch (error) {
    failure = error;
  }
  await chmod(root, 0o755);
  await chmod(join(root, ".opum"), 0o755);
  expect(failure).toBeInstanceOf(Error);
  const message = failure instanceof Error ? failure.message : "";
  expect(message).toContain("CLAUDE.md");
  expect(message).toContain("T-1.json");
  expect(message).toContain("changed by somebody else");
  const command = printedCommand(message);
  expect(command).toMatch(/(?:^| )restore -- /);
  expect(command).toContain("CLAUDE.md");
  expect(command).not.toContain("changed by somebody else");
  expect(message.endsWith(`Run: ${command}`)).toBe(true);
  const runAt = message.indexOf("Run: ");
  expect(message.indexOf("changed by somebody else")).toBeLessThan(runAt);
});

test("a put-back failure in a project folder named a b leaves out the restore command", async () => {
  const root = await legacyRepo({ rootName: "a b" });
  const below = join(root, "nested");
  await mkdir(below);
  await mkdir(join(root, ".opum"));
  await chmod(join(root, ".opum"), 0o555);
  let failure: unknown;
  try {
    await migrateDataDirectory(root, {
      dryRun: false,
      cwd: below,
      onStep: (step) => {
        if (step === "rewritten") chmodSync(root, 0o555);
      },
    });
  } catch (error) {
    failure = error;
  }
  await chmod(root, 0o755);
  await chmod(join(root, ".opum"), 0o755);
  expect(failure).toBeInstanceOf(Error);
  const message = failure instanceof Error ? failure.message : "";
  expect(message).toContain("CLAUDE.md");
  expect(message).not.toContain("Run: ");
  expect(message).toContain("then run migrate again.");
});

test("a failed move steps back a file that became read-only and keeps its original permissions", async () => {
  const root = await legacyRepo();
  const claude = join(root, "CLAUDE.md");
  const modeBefore = (await stat(claude)).mode & 0o777;
  await mkdir(join(root, ".opum"));
  await chmod(join(root, ".opum"), 0o555);
  const before = await snapshot(root);
  let failure: unknown;
  try {
    await migrateDataDirectory(root, {
      dryRun: false,
      onStep: (step) => {
        if (step === "rewritten") chmodSync(claude, 0o444);
      },
    });
  } catch (error) {
    failure = error;
  }
  await chmod(join(root, ".opum"), 0o755);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).not.toContain("could not be put back");
  expect(await snapshot(root)).toBe(before);
  expect((await stat(claude)).mode & 0o777).toBe(modeBefore);
});

test("a gitignored .quest still moves: what was never in the index is not added to it", async () => {
  const root = await legacyRepo({ gitignore: ".quest/\n" });
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  expect(await exists(join(root, ".quest"))).toBe(false);
  expect(
    await readFile(join(root, ".opum/tasks/tasks/T-1.json"), "utf8"),
  ).toContain(TASK_SCHEMA_AFTER);
  expect(git(root, ["status", "--porcelain"])).toContain("M  CLAUDE.md");
  expect(git(root, ["ls-files", "--", ".opum"])).toBe("");
  // The ignored old folder was never in the index, so the repeat is not a
  // half-recorded move.
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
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

test("a new folder git ignores is refused before anything is written, and named with its rule", async () => {
  const root = await legacyRepo({ gitignore: ".opum/\n" });
  const before = await snapshot(root);
  for (const extra of [[], ["--dry-run"]]) {
    const result = await migrate(root, ...extra);
    expect(result.exitCode).toBe(6);
    const error = JSON.parse(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toContain(".gitignore:1:.opum/");
    expect(error.message).toContain("Nothing was written");
    expect(error.message).not.toContain("git add");
    expect(await snapshot(root)).toBe(before);
  }
  await commitFiles(root, { ".gitignore": "" });
  expect((await migrate(root)).exitCode).toBe(0);
});

test("after a kill, a new folder git ignores is named with its rule, and no command", async () => {
  const root = await legacyRepo({ gitignore: ".opum/\n" });
  await halfDoneAsMigrateLeavesIt(root);
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const message = JSON.parse(result.stderr).message;
  expect(message).toContain(".gitignore:1:.opum/");
  expect(message).not.toContain("git add");
  await writeFile(join(root, ".gitignore"), "");
  const next = await migrate(root);
  expect(next.exitCode).toBe(6);
  runPrintedCommand(root, JSON.parse(next.stderr).message);
  expect((await migrate(root)).exitCode).toBe(0);
});

test("half-recorded move: exit 6, nothing written, names the count and the command, which completes the move", async () => {
  const root = await legacyRepo();
  await halfMoved(root);
  const before = await snapshot(root);
  const statusBefore = git(root, ["status", "--porcelain"]);
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  expect(result.stdout).toBe("");
  const error = JSON.parse(result.stderr);
  expect(error.error_type).toBe("drift");
  expect(error.message).toContain("lists 2 paths");
  expect(error.message).toContain("add -A -- .quest .opum/tasks");
  expect(error.message).toContain("Nothing was written");
  expect(await snapshot(root)).toBe(before);
  expect(git(root, ["status", "--porcelain"])).toBe(statusBefore);
  runPrintedCommand(root, error.message);
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
});

test("half-recorded move obeys --dry-run and --json: exit 6, error envelope, nothing written", async () => {
  const root = await legacyRepo();
  await halfMoved(root);
  const before = await snapshot(root);
  const dry = await migrate(root, "--dry-run");
  expect(dry.exitCode).toBe(6);
  expect(dry.stdout).toBe("");
  const error = JSON.parse(dry.stderr);
  expect(error.error_type).toBe("drift");
  expect(error.message).toContain("add -A -- .quest .opum/tasks");
  process.env.OPUM_TASKS_TASK_STORE = root;
  const plain = await runQuest(
    ["migrate", "--dry-run", "--plain"],
    false,
    false,
  );
  expect(plain.exitCode).toBe(6);
  expect(plain.stderr).toContain("add -A -- .quest .opum/tasks");
  expect(await snapshot(root)).toBe(before);
});

test("half-recorded move names the rewrites outside the folder, and only those, so its command completes the move", async () => {
  const root = await legacyRepo({ instructions: true });
  await commitFiles(root, {
    ".quest/pages/P-1.json": PAGE,
    "docs/page.md": USER_PAGE,
    "notes.txt": "unrelated notes\n",
  });
  await halfDoneAsMigrateLeavesIt(root);
  // Two changes that are not migrate's: an unrelated file and a user-edited page.
  await writeFile(join(root, "notes.txt"), "unrelated notes, edited by user\n");
  await writeFile(join(root, "docs/page.md"), `${USER_PAGE}edited by user\n`);
  const before = await snapshot(root);
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.error_type).toBe("drift");
  const command = printedCommand(error.message);
  expect(command).toContain(".quest");
  expect(command).toContain(".opum/tasks");
  expect(command).toContain("AGENTS.md");
  expect(command).toContain("CLAUDE.md");
  expect(command).toContain("GEMINI.md");
  expect(command).not.toContain("notes.txt");
  expect(command).not.toContain("docs/page.md");
  expect(error.message).not.toContain("git status");
  expect(await snapshot(root)).toBe(before);
  runPrintedCommand(root, error.message);
  expect(git(root, ["diff", "--name-only"]).trim().split("\n").sort()).toEqual([
    "docs/page.md",
    "notes.txt",
  ]);
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
});

test("an outside file whose disk text holds more than migrate's rewrite is not named, and the message points at git status", async () => {
  const root = await legacyRepo();
  await applyMigrateRewrites(root);
  await writeFile(
    join(root, "CLAUDE.md"),
    `${await readFile(join(root, "CLAUDE.md"), "utf8")}user addition\n`,
  );
  await halfMoved(root);
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.error_type).toBe("drift");
  const command = printedCommand(error.message);
  expect(command).toContain(".quest");
  expect(command).toContain(".opum/tasks");
  expect(command).not.toContain("CLAUDE.md");
  expect(error.message).toContain("These files hold other changes too");
  expect(error.message).toContain("git status");
  expect(error.message).toContain("CLAUDE.md");
  runPrintedCommand(root, error.message);
  expect(git(root, ["diff", "--name-only"]).trim()).toBe("CLAUDE.md");
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
});

test("once the index no longer lists the old folder, whatever else is unstaged is already migrated", async () => {
  const root = await legacyRepo();
  expect((await migrate(root)).exitCode).toBe(0);
  await writeFile(
    join(root, "CLAUDE.md"),
    `${await readFile(join(root, "CLAUDE.md"), "utf8")}user edit\n`,
  );
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.outcome).toBe("already-migrated");
});

test("core.autocrlf=true: CRLF on disk and LF in the index still make the rewrite certain", async () => {
  const root = await legacyRepo();
  git(root, ["config", "core.autocrlf", "true"]);
  const crlf = BLOCK_TEXT.replaceAll("\n", "\r\n");
  await writeFile(join(root, "CLAUDE.md"), crlf);
  expect(git(root, ["show", ":CLAUDE.md"]).includes("\r")).toBe(false);
  expect((await readFile(join(root, "CLAUDE.md"), "utf8")).includes("\r")).toBe(
    true,
  );
  await halfDoneAsMigrateLeavesIt(root);
  expect((await readFile(join(root, "CLAUDE.md"), "utf8")).includes("\r")).toBe(
    true,
  );
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  const command = printedCommand(error.message);
  expect(command).toContain("CLAUDE.md");
  runPrintedCommand(root, error.message);
  expect(git(root, ["diff", "--name-only"])).toBe("");
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
});

test("git's reason loses its own full stop, because every message goes on after it", () => {
  const failed = { code: 128, stdout: "", stderr: "", error: null };
  const reason = (part: object) => gitFailureReason({ ...failed, ...part });
  expect(reason({ stderr: "fatal: no such file. v1.2.\n" })).toBe(
    "fatal: no such file. v1.2",
  );
  expect(reason({ error: "install git globally." })).toBe(
    "install git globally",
  );
  expect(reason({})).toBe("git exited with status 128");
});

test("the old folder is present and git cannot be read: exit 6 and nothing moved", async () => {
  const missing = await legacyRepo();
  const missingBefore = await snapshot(missing);
  process.env.PATH = join(missing, "no-git-bin");
  try {
    const result = await migrate(missing);
    expect(result.exitCode).toBe(6);
    const error = JSON.parse(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toContain("Could not ask git");
    expect(error.message).toContain("Nothing was written");
    expect(await snapshot(missing)).toBe(missingBefore);
    expect(await exists(join(missing, ".quest"))).toBe(true);
    expect(await exists(join(missing, ".opum"))).toBe(false);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }

  const damaged = await legacyRepo();
  const damagedBefore = await snapshot(damaged);
  await writeFile(join(damaged, ".git", "index"), "not an index\n");
  const damagedResult = await migrate(damaged);
  expect(damagedResult.exitCode).toBe(6);
  const damagedError = JSON.parse(damagedResult.stderr);
  expect(damagedError.error_type).toBe("drift");
  expect(damagedError.message).toContain("Could not ask git");
  expect(damagedError.message).toContain("Nothing was written");
  expect(await snapshot(damaged)).toBe(damagedBefore);
  expect(await exists(join(damaged, ".quest"))).toBe(true);
  expect(await exists(join(damaged, ".opum"))).toBe(false);
});

test("a git too old for the index step keeps the move and names a command that completes it", async () => {
  const root = await legacyRepo({ instructions: true });
  const stubDir = await mkdtemp(join(tmpdir(), "otsk602-gitstub-"));
  roots.push(stubDir);
  const realGit = spawnSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).stdout.trim();
  await writeFile(
    join(stubDir, "git"),
    `#!/bin/sh\ncase " $* " in\n  *"--pathspec-from-file"*) echo "unknown option" >&2; exit 129 ;;\nesac\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${stubDir}:${previousPath ?? ""}`;
  try {
    const result = await migrate(root);
    expect(result.exitCode).toBe(6);
    const error = JSON.parse(result.stderr);
    expect(error.message).toContain("unknown option");
    runPrintedCommand(root, error.message);
    expect(git(root, ["ls-files", "--", ".quest"])).toBe("");
    expect(git(root, ["diff", "--name-only"])).toBe("");
    const again = await migrate(root);
    expect(again.exitCode).toBe(0);
    expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test("outside a git repository a repeat migrate stays exit 0 even when git is not installed", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk602-nogit-")));
  roots.push(root);
  await mkdir(join(root, ".opum", "tasks"), { recursive: true });
  await writeFile(
    join(root, ".opum", "tasks", "workspace.toml"),
    "schemaVersion = 1\n",
  );
  process.env.PATH = join(root, "no-git-bin");
  try {
    const result = await migrate(root);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).data.outcome).toBe("already-migrated");
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test("an old folder that was never tracked is not a half-recorded move", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk602-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "work"]);
  await writeFile(join(root, "README.md"), "x\n");
  git(root, ["add", "README.md"]);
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
  await mkdir(join(root, ".quest", "tasks"), { recursive: true });
  await writeFile(join(root, ".quest", "tasks", "T-1.json"), TASK);
  await mkdir(join(root, ".opum"), { recursive: true });
  await rename(join(root, ".quest"), join(root, ".opum", "tasks"));
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.outcome).toBe("already-migrated");
});

test("git cannot be read: a damaged index exits 6, names why, and writes nothing", async () => {
  const root = await legacyRepo();
  await halfMoved(root);
  const before = await snapshot(root);
  await writeFile(join(root, ".git", "index"), "not an index\n");
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  expect(result.stdout).toBe("");
  const error = JSON.parse(result.stderr);
  expect(error.error_type).toBe("drift");
  expect(error.message).toContain("Could not ask git");
  expect(error.message).toContain(join(root, ".git"));
  expect(error.message).toContain("Nothing was written");
  expect(await snapshot(root)).toBe(before);
});

test("git cannot be read: git not installed in a repository exits 6, names why, and writes nothing", async () => {
  const root = await legacyRepo();
  await halfMoved(root);
  const before = await snapshot(root);
  process.env.PATH = join(root, "no-git-bin");
  try {
    const result = await migrate(root);
    expect(result.exitCode).toBe(6);
    expect(result.stdout).toBe("");
    const error = JSON.parse(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toContain("Could not ask git");
    expect(error.message).toContain(join(root, ".git"));
    expect(error.message).toContain("Nothing was written");
    expect(await snapshot(root)).toBe(before);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test("a left index.lock is named, and removing it then running the named command finishes the move", async () => {
  const root = await legacyRepo();
  await halfMoved(root);
  const lock = join(root, ".git", "index.lock");
  await writeFile(lock, "");
  const before = await snapshot(root);
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.error_type).toBe("drift");
  expect(error.message).toContain(lock);
  expect(error.message).toContain("no git process is running");
  expect(error.message).toContain("add -A -- .quest .opum/tasks");
  expect(await snapshot(root)).toBe(before);
  expect(await exists(lock)).toBe(true);
  await rm(lock);
  runPrintedCommand(root, error.message);
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
});

test("a lock that defeats the index step still names the old folder and the lock, and following the message completes the move", async () => {
  const root = await legacyRepo();
  const lock = join(root, ".git", "index.lock");
  await writeFile(lock, "");
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.error_type).toBe("drift");
  expect(error.message).toContain("staging them failed");
  expect(error.message).toMatch(/[^.]\. A git index lock is present/u);
  expect(error.message).toContain(lock);
  expect(error.message).toContain("no git process is running");
  const command = printedCommand(error.message);
  expect(command).toContain(".quest");
  expect(command).toContain(".opum/tasks");
  expect(git(root, ["ls-files", "--", ".quest"])).toContain(
    ".quest/tasks/T-1.json",
  );
  await rm(lock);
  runPrintedCommand(root, error.message);
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
});

test("the staging command names the old folder only when the index lists it", async () => {
  const root = await legacyRepo({ gitignore: ".quest/\n" });
  const lock = join(root, ".git", "index.lock");
  await writeFile(lock, "");
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.message).toContain("staging them failed");
  const command = printedCommand(error.message);
  expect(command).toContain("CLAUDE.md");
  expect(command).not.toContain(".quest");
  expect(command).not.toContain(".opum");
});

test("a root with a space is quoted in the named command and the printed command completes the move", async () => {
  const root = await legacyRepo({ spaceInRoot: true });
  const lock = join(root, ".git", "index.lock");
  await writeFile(lock, "");
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  const command = printedCommand(error.message);
  expect(command).toContain(`git -C "${root}" add`);
  expect(command).toContain(".quest");
  await rm(lock);
  runPrintedCommand(root, error.message);
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
});

test("a workspace below the repository top names paths relative to that workspace root", async () => {
  const root = await legacyRepo({ workspace: "packages/app" });
  const top = git(root, ["rev-parse", "--show-toplevel"]).trim();
  expect(top).not.toBe(root);
  await halfDoneAsMigrateLeavesIt(root);
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.message).toContain("add -A -- .quest .opum/tasks");
  expect(printedCommand(error.message)).toContain("CLAUDE.md");
  runPrintedCommand(root, error.message);
  const again = await migrate(root);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
});

test("a linked git worktree detects the stale index and its printed command completes the move", async () => {
  const root = await legacyRepo();
  const parent = await realpath(await mkdtemp(join(tmpdir(), "otsk602-wt-")));
  roots.push(parent);
  const linked = join(parent, "linked");
  git(root, ["worktree", "add", "-q", "-b", "linked", linked]);
  expect((await stat(join(linked, ".git"))).isFile()).toBe(true);
  await halfMoved(linked);
  const result = await migrate(linked);
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.message).toContain("add -A -- .quest .opum/tasks");
  runPrintedCommand(linked, error.message);
  const again = await migrate(linked);
  expect(again.exitCode).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("already-migrated");
});

/* OTSK-713: the program is killed at every step it passes, then run again. */

const STEPS = ["rewrite", "rewritten", "renamed", "indexed"] as const;
const MODULE = join(
  import.meta.dir,
  "../src/application/migration/data-directory-migrate.ts",
);

/** A real SIGKILL of a process running the real code, at one step. */
function killAt(root: string, step: (typeof STEPS)[number]): void {
  const script = `import { migrateDataDirectory } from ${JSON.stringify(MODULE)};
await migrateDataDirectory(${JSON.stringify(root)}, { dryRun: false, onStep: (at) => { if (at === ${JSON.stringify(step)}) process.kill(process.pid, "SIGKILL"); } });`;
  const result = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
  });
  expect(result.signal, result.stderr).toBe("SIGKILL");
}

/** Run again, run the printed command when there is one, and run once more. */
async function finish(root: string, cwd = root): Promise<void> {
  const next = await migrate(root);
  if (next.exitCode === 6)
    runPrintedCommand(root, JSON.parse(next.stderr).message, cwd);
  else expect(next.exitCode, next.stderr).toBe(0);
  const last = await migrate(root);
  expect(last.exitCode, last.stderr).toBe(0);
}

const endState = (root: string): string =>
  `${git(root, ["ls-files", "-s"])}--\n${git(root, ["status", "--porcelain"])}`;

/** Every step of one kind of repository ends as an undisturbed run ends. */
async function everyStepEndsAsUndisturbed(
  build: () => Promise<string>,
  commandFrom: (root: string) => string = (root) => root,
): Promise<string> {
  const plain = await build();
  expect((await migrate(plain)).exitCode).toBe(0);
  const expected = endState(plain);
  for (const step of STEPS) {
    const root = await build();
    killAt(root, step);
    await finish(root, commandFrom(root));
    expect(endState(root), step).toBe(expected);
  }
  return expected;
}

/** Two instruction files, so "after the first rewrite" is a half; pages with
 * pattern characters; and two edits that are not migrate's. */
async function busyRepo(
  options: Parameters<typeof legacyRepo>[0] = {},
): Promise<string> {
  const root = await legacyRepo({
    instructions: true,
    extra: [
      { name: "[id].json", bytes: Buffer.from(TASK) },
      { name: "T 2.json", bytes: Buffer.from(TASK) },
    ],
    ...options,
  });
  await commitFiles(root, {
    "docs/[id].md": USER_PAGE,
    "notes.txt": "unrelated notes\n",
  });
  await writeFile(join(root, "docs/[id].md"), "edited by user\n");
  await writeFile(join(root, "notes.txt"), "edited by user\n");
  return root;
}

test("killed at every step: the end state is that of an undisturbed run", async () => {
  const state = await everyStepEndsAsUndisturbed(() => busyRepo());
  expect(state).toContain(" M notes.txt");
  expect(state).toContain(" M docs/[id].md");
}, 60_000);

test("killed at every step below the top, in a root with a space: the command runs from a subfolder", async () => {
  await everyStepEndsAsUndisturbed(
    () => busyRepo({ workspace: "my packages/app" }),
    (root) => join(root, "docs"),
  );
}, 60_000);

test("killed at every step in a linked worktree", async () => {
  await everyStepEndsAsUndisturbed(async () => {
    const root = await busyRepo();
    git(root, ["checkout", "-q", "--", "."]);
    const parent = await realpath(await mkdtemp(join(tmpdir(), "otsk602-wt-")));
    roots.push(parent);
    const linked = join(parent, "linked");
    git(root, ["worktree", "add", "-q", "-b", "linked", linked]);
    await writeFile(join(linked, "notes.txt"), "edited by user\n");
    return linked;
  });
}, 60_000);

test("killed at every step with core.autocrlf=true", async () => {
  await everyStepEndsAsUndisturbed(async () => {
    const root = await busyRepo();
    git(root, ["config", "core.autocrlf", "true"]);
    for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
      const file = join(root, name);
      const text = await readFile(file, "utf8");
      await writeFile(file, text.replaceAll("\n", "\r\n"));
      // As a checkout leaves them: LF in the index, its stat of the CRLF file.
      git(root, ["add", name]);
    }
    expect(git(root, ["show", ":CLAUDE.md"]).includes("\r")).toBe(false);
    return root;
  });
}, 60_000);

test("killed at every step with rules for subfolders of .quest: what was never tracked stays out", async () => {
  const build = async () => {
    const root = await busyRepo({
      gitignore: ".quest/cache/\n*.log\n",
      extra: [{ name: "[id].json", bytes: Buffer.from(TASK) }],
    });
    // One ignored file that is tracked all the same, and two that are not.
    await writeFile(join(root, ".quest/tasks/kept.log"), "kept\n");
    git(root, ["add", "-f", ".quest/tasks/kept.log"]);
    git(root, [
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "-m",
      "log",
      "--",
      ".quest/tasks/kept.log",
    ]);
    await mkdir(join(root, ".quest/cache"), { recursive: true });
    await writeFile(join(root, ".quest/cache/a.tmp"), "junk\n");
    await writeFile(join(root, ".quest/tasks/new.log"), "junk\n");
    return root;
  };
  const state = await everyStepEndsAsUndisturbed(build);
  expect(state).toContain(".opum/tasks/tasks/kept.log");
  expect(state).not.toContain(".opum/tasks/cache/a.tmp");
  const root = await build();
  killAt(root, "renamed");
  const message = JSON.parse((await migrate(root)).stderr).message;
  expect(message).toContain("Left out of the command");
  expect(message).toContain(".opum/tasks/cache");
}, 60_000);

test("3,000 records: the index step and the command after a kill need no long command line", async () => {
  const extra = Array.from({ length: 3000 }, (_, at) => ({
    name: `T-${at + 2}.json`,
    bytes: Buffer.from(TASK),
  }));
  const plain = await legacyRepo({ extra });
  expect((await migrate(plain)).exitCode).toBe(0);
  const root = await legacyRepo({ extra });
  killAt(root, "renamed");
  await finish(root);
  expect(endState(root)).toBe(endState(plain));
}, 120_000);

test("a run killed before the move is finished without calling its rewrites the user's changes", async () => {
  const root = await legacyRepo();
  killAt(root, "rewritten");
  const preview = await migrate(root, "--dry-run");
  expect(preview.exitCode).toBe(0);
  expect(JSON.parse(preview.stdout).data.dirty).toEqual([]);
  const result = await migrate(root);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.rewrites).toHaveLength(2);
});

test("outside git, a value pointing into the data folder is not rewritten a second time", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk602-nogit-")));
  roots.push(root);
  await mkdir(join(root, ".quest", "tasks"), { recursive: true });
  await writeFile(join(root, ".quest", "tasks", "T-1.json"), TASK);
  killAt(root, "rewritten");
  expect((await migrate(root)).exitCode).toBe(0);
  expect(
    await readFile(join(root, ".opum/tasks/tasks/T-1.json"), "utf8"),
  ).toContain(TASK_SCHEMA_AFTER);
});

test("a moved file edited since stays in the command and is named; an unmerged page is named and left alone", async () => {
  const root = await legacyRepo({ instructions: true });
  killAt(root, "renamed");
  await writeFile(
    join(root, ".opum/tasks/tasks/T-1.json"),
    "edited after the kill\n",
  );
  const blob = git(root, ["rev-parse", "HEAD:CLAUDE.md"]).trim();
  const stages = [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\tCLAUDE.md`);
  const merged = spawnSync(
    "git",
    ["-C", root, "update-index", "--index-info"],
    {
      input: `0 ${"0".repeat(40)}\tCLAUDE.md\n${stages.join("\n")}\n`,
      encoding: "utf8",
    },
  );
  expect(merged.status, merged.stderr).toBe(0);
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  const message = JSON.parse(result.stderr).message;
  expect(message).toContain("edited since");
  expect(message).toContain(".opum/tasks/tasks/T-1.json");
  expect(message).toContain("unmerged");
  expect(printedCommand(message)).not.toContain("CLAUDE.md");
  runPrintedCommand(root, message);
  expect(git(root, ["ls-files", "-u", "--", "CLAUDE.md"])).toContain(blob);
  expect(git(root, ["diff", "--name-only", "--", ".opum"])).toBe("");
  expect((await migrate(root)).exitCode).toBe(0);
});

test("at the top of the workspace the command has no -C", async () => {
  const root = await legacyRepo();
  await halfMoved(root);
  const from = process.cwd();
  process.chdir(root);
  try {
    const result = await migrate(root);
    expect(printedCommand(JSON.parse(result.stderr).message)).toStartWith(
      "git add -A",
    );
  } finally {
    process.chdir(from);
  }
});

test("a repository git refuses to read is named with git's reason, not as no repository", async () => {
  const root = await legacyRepo();
  delete process.env.OPUM_TASKS_TASK_STORE;
  const set = {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const before = Object.keys(set).map((key) => [key, process.env[key]]);
  const from = process.cwd();
  Object.assign(process.env, set);
  process.chdir(root);
  try {
    const result = await runQuest(["migrate", "--json"], false, false);
    expect(result.exitCode).toBe(6);
    const message = JSON.parse(result.stderr).message;
    expect(message).toContain("dubious ownership");
    expect(message).not.toContain("git init");
  } finally {
    process.chdir(from);
    for (const [key, value] of before)
      if (value === undefined) delete process.env[key as string];
      else process.env[key as string] = value;
  }
});

/* OTSK-713 repair 3: what the index step cannot record, and what is claimed. */

async function refusal(root: string, ...extra: string[]): Promise<string> {
  const before = await snapshot(root);
  const index = git(root, ["ls-files", "-s", "-v"]);
  const result = await migrate(root, ...extra);
  expect(result.exitCode, result.stderr).toBe(6);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain("Nothing was written");
  expect(await snapshot(root)).toBe(before);
  expect(git(root, ["ls-files", "-s", "-v"])).toBe(index);
  return message;
}

/** `git add` exits 0 and records nothing: only a look at the index can tell. */
test("an index step that exits 0 without recording the move is a failure, never migrated", async () => {
  const root = await legacyRepo();
  const stubDir = await mkdtemp(join(tmpdir(), "otsk602-gitstub-"));
  roots.push(stubDir);
  const realGit = spawnSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).stdout.trim();
  await writeFile(
    join(stubDir, "git"),
    `#!/bin/sh\ncase " $* " in\n  *"--pathspec-from-file"*) cat >/dev/null; exit 0 ;;\nesac\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${stubDir}:${previousPath ?? ""}`;
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  expect(result.stdout).toBe("");
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain(
    "still lists 2 of the old paths and lacks 2 of the new ones",
  );
  runPrintedCommand(root, message);
  expect((await migrate(root)).exitCode).toBe(0);
  expect(git(root, ["ls-files", "--", ".quest"])).toBe("");
});

test("assume-unchanged and skip-worktree entries are refused with a command that clears them", async () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const root = await legacyRepo();
    git(root, ["update-index", flag, ".quest/workspace.toml"]);
    await writeFile(join(root, ".quest/workspace.toml"), "private = 1\n", {
      flag: "a",
    });
    await refusal(root, "--dry-run");
    const message = await refusal(root);
    expect(message).toContain(".quest/workspace.toml");
    expect(message).toContain(flag.replace("--", "--no-"));
    runPrintedCommand(root, message);
    // The edit is no longer hidden, so it is the user's to commit.
    expect((await migrate(root)).exitCode, flag).toBe(5);
    git(root, ["checkout", "--", ".quest"]);
    expect((await migrate(root)).exitCode, flag).toBe(0);
  }
});

test("many flagged entries are named five and a number, and one command clears all", async () => {
  const extra = Array.from({ length: 7 }, (_, at) => ({
    name: `T ${at + 2}.json`,
    bytes: Buffer.from(TASK),
  }));
  const root = await legacyRepo({ extra });
  for (const file of extra)
    git(root, [
      "update-index",
      "--assume-unchanged",
      `.quest/tasks/${file.name}`,
    ]);
  const message = await refusal(root);
  expect(message).toContain("and 2 more");
  runPrintedCommand(root, message);
  expect((await migrate(root)).exitCode).toBe(0);
});

test("after a kill, a flagged entry is named before any git add command", async () => {
  const root = await legacyRepo();
  git(root, ["update-index", "--assume-unchanged", ".quest/workspace.toml"]);
  await halfMoved(root);
  const message = await refusal(root);
  expect(message).not.toContain("add -A");
  runPrintedCommand(root, message);
  await finish(root);
});

test("a sparse checkout without the new folder is refused; with it, migrate runs", async () => {
  for (const workspace of [undefined, "packages/app"]) {
    const root = await legacyRepo(workspace === undefined ? {} : { workspace });
    const prefix = workspace === undefined ? "" : `${workspace}/`;
    // git reads these relative to the folder it runs in: the workspace.
    git(root, ["sparse-checkout", "set", "--cone", ".quest"]);
    const message = await refusal(root);
    expect(message).toContain("sparse");
    expect(message).toContain(`sparse-checkout add ${prefix}.quest`);
    runPrintedCommand(root, message);
    expect((await migrate(root)).exitCode).toBe(0);
    expect(git(root, ["ls-files", "--", ".quest"])).toBe("");
    expect(git(root, ["ls-files", "--", ".opum"])).toContain("T-1.json");
  }
});

test("a submodule inside the old folder is refused, and git mv ends it", async () => {
  const other = await legacyRepo();
  const root = await legacyRepo();
  git(root, [
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "-q",
    other,
    ".quest/sub",
  ]);
  await commitFiles(root, {});
  const message = await refusal(root);
  expect(message).toContain("submodule");
  expect(message).toContain(".quest/sub");
  runPrintedCommand(root, message);
  await commitFiles(root, {});
  expect((await migrate(root)).exitCode).toBe(0);
  git(join(root, "sub"), ["status", "--porcelain"]);
});

test("an ignored or untracked old folder is moved, and nothing claims it is staged", async () => {
  for (const block of [BLOCK_TEXT, "no managed block\n"]) {
    const root = await legacyRepo({ gitignore: ".quest/\n", block });
    const preview = JSON.parse((await migrate(root, "--dry-run")).stdout).data;
    expect(preview.staged).toBe(false);
    expect(preview.message).toContain("git does not track");
    const data = JSON.parse((await migrate(root)).stdout).data;
    expect(data.staged).toBe(false);
    expect(data.message).toContain("git does not track the moved folder");
    expect(data.message).not.toContain("staged with git");
    // The rule named `.quest/`, so the folder is no longer ignored.
    expect(data.message).toContain("does not ignore them");
    expect(data.message).toContain(".opum/tasks");
    expect(data.message).toContain(".gitignore");
  }
});

test("folders no longer ignored are named once, five and a number; still-ignored ones are not", async () => {
  const folders = Array.from({ length: 7 }, (_, at) => `c${at}`);
  const root = await legacyRepo({
    gitignore: `${folders.map((f) => `.quest/${f}/`).join("\n")}\n*.log\n`,
  });
  for (const folder of folders) {
    await mkdir(join(root, ".quest", folder));
    await writeFile(join(root, ".quest", folder, "a.tmp"), "x\n");
    await writeFile(join(root, ".quest", folder, "b.tmp"), "x\n");
  }
  await writeFile(join(root, ".quest/tasks/still.log"), "x\n");
  const data = JSON.parse((await migrate(root)).stdout).data;
  expect(data.staged).toBe(true);
  expect(data.message).toContain(
    ".opum/tasks/c0, .opum/tasks/c1, .opum/tasks/c2, .opum/tasks/c3, .opum/tasks/c4, and 2 more",
  );
  expect(data.message).not.toContain("still.log");
});

test("the printed command quotes with double quotes and survives a POSIX shell", async () => {
  const odd = 'c $HOME `x` "q" \\b, d';
  const root = await legacyRepo({ gitignore: ".quest/c*/\n" });
  await mkdir(join(root, ".quest", odd));
  await writeFile(join(root, ".quest", odd, "a.tmp"), "x\n");
  await halfMoved(root);
  const message = JSON.parse((await migrate(root)).stderr).message;
  expect(printedCommand(message)).toContain('":(exclude)');
  expect(printedCommand(message)).not.toContain("'");
  runPrintedCommand(root, message);
  expect(git(root, ["ls-files", "--", ".opum"])).not.toContain("a.tmp");
  expect((await migrate(root)).exitCode).toBe(0);
});

test("more than 64 MB of indexed text is still recognised as migrate's own rewrite", async () => {
  const big = `{"$schema":"../../.quest/schemas/task.json","t":"${"a".repeat(65 * 1024 * 1024)}"}\n`;
  const root = await legacyRepo({
    extra: [{ name: "B-1.json", bytes: Buffer.from(big) }],
  });
  killAt(root, "rewritten");
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
}, 120_000);

/* OTSK-713 repair 4: hidden edits in the instruction files. */

const PRIVATE = "private notes\n";

test("a flagged instruction file is refused before any write, and its private text is never staged", async () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    for (const gitignore of [undefined, ".quest/\n"]) {
      const root = await legacyRepo(
        gitignore === undefined ? {} : { gitignore },
      );
      git(root, ["update-index", flag, "CLAUDE.md"]);
      await writeFile(join(root, "CLAUDE.md"), PRIVATE, { flag: "a" });
      await refusal(root, "--dry-run");
      const message = await refusal(root);
      expect(message).toContain("CLAUDE.md");
      expect(message).toContain(flag.replace("--", "--no-"));
      runPrintedCommand(root, message);
      expect((await migrate(root)).exitCode, flag).toBe(5);
      git(root, ["checkout", "--", "CLAUDE.md"]);
      const result = await migrate(root);
      expect(result.exitCode, result.stderr).toBe(0);
      const staged = git(root, ["show", ":CLAUDE.md"]);
      expect(staged).toContain(".opum/tasks/");
      expect(staged).not.toContain(PRIVATE);
      expect((await migrate(root)).exitCode).toBe(0);
    }
  }
});

test("after a kill, a flagged instruction file is named before any git add command", async () => {
  const root = await legacyRepo();
  await halfDoneAsMigrateLeavesIt(root);
  git(root, ["update-index", "--assume-unchanged", "CLAUDE.md"]);
  const message = await refusal(root);
  expect(message).toContain("CLAUDE.md");
  expect(message).not.toContain("add -A");
  runPrintedCommand(root, message);
  await finish(root);
  expect(git(root, ["show", ":CLAUDE.md"])).toContain(".opum/tasks/");
});

test("an index step that leaves an instruction file out is a failure, and nothing says staged", async () => {
  const root = await legacyRepo({ gitignore: ".quest/\n" });
  const stubDir = await mkdtemp(join(tmpdir(), "otsk602-gitstub-"));
  roots.push(stubDir);
  const realGit = spawnSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).stdout.trim();
  await writeFile(
    join(stubDir, "git"),
    `#!/bin/sh\ncase " $* " in\n  *"--pathspec-from-file"*) cat >/dev/null; exit 0 ;;\nesac\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${stubDir}:${previousPath ?? ""}`;
  const result = await migrate(root);
  expect(result.exitCode).toBe(6);
  expect(result.stdout).toBe("");
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain("does not hold what migrate wrote in CLAUDE.md");
  expect(message).not.toContain("are staged");
  runPrintedCommand(root, message);
  expect((await migrate(root)).exitCode).toBe(0);
  expect(git(root, ["show", ":CLAUDE.md"])).toContain(".opum/tasks/");
});

test("an instruction file committed with CRLF under core.autocrlf counts as staged", async () => {
  const root = await legacyRepo({
    gitignore: ".quest/\n",
    block: BLOCK_TEXT.replaceAll("\n", "\r\n"),
  });
  git(root, ["config", "core.autocrlf", "true"]);
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).data.message).toContain("are staged");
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

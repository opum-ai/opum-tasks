import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { migrateDataDirectory } from "../src/application/migration/data-directory-migrate.ts";
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-769: `migrate` refuses a symbolic link below `.quest/` whose target
 * would point into nothing after the move, before it writes anything and in a
 * dry run too; a relative link whose target stays inside the folder, an
 * absolute link whose target lies outside it, and a link that points to
 * nothing today keep working. The `$schema=` rule in a .toml, .yaml or .yml
 * file runs only on comment lines. Every fixture is a real git repository in
 * a temporary directory.
 */

setDefaultTimeout(60_000);

const roots: string[] = [];
const previousStore = process.env.OPUM_TASKS_TASK_STORE;
const previousDirectory = process.cwd();
afterEach(async () => {
  process.chdir(previousDirectory);
  if (previousStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = previousStore;
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

function git(root: string, args: readonly string[]) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** A committed git worktree holding the given files and symbolic links. */
async function repo(
  files: Record<string, string>,
  links: Record<string, string> = {},
): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk769-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "work"]);
  git(root, ["config", "core.autocrlf", "false"]);
  const all = {
    ".quest/workspace.toml": "schemaVersion = 1\n",
    ...files,
  };
  for (const [name, content] of Object.entries(all)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  for (const [name, target] of Object.entries(links)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await symlink(target, join(root, name));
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

/** Exit code 5, the message, and the workspace exactly as it was. */
async function expectRefusal(
  root: string,
  result: { exitCode: number; stdout: string; stderr: string },
  named: string,
): Promise<void> {
  expect(result.exitCode, result.stderr).toBe(5);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain(named);
  expect(message).toContain("Nothing was written.");
  expect(await exists(join(root, ".quest"))).toBe(true);
  expect(await exists(join(root, ".opum"))).toBe(false);
  expect(git(root, ["status", "--porcelain"])).toBe("");
}

const NOTES = { "notes/T-9.json": '{"id":"T-9","title":"out here"}\n' };
const OUT_LINK = { ".quest/tasks/T-9.json": "../../notes/T-9.json" };

/** The ids `task list` names in the workspace: every test that compares before
 * and after the move uses the CLI's own records, so the read is the real one. */
async function taskIds(root: string): Promise<string[]> {
  process.env.OPUM_TASKS_TASK_STORE = root;
  const result = await runQuest(["task", "list", "--json"], false, false);
  expect(result.exitCode, result.stderr).toBe(0);
  return (JSON.parse(result.stdout).data as { id: string }[])
    .map((task) => task.id)
    .sort();
}

/** A committed git worktree holding `count` real records made by the CLI
 * itself, under `.quest/`. `init` writes into the current folder rather than
 * into the store variable, so the records are made inside the fixture. */
async function recordRepo(count = 2): Promise<{ root: string; ids: string[] }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk769-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "work"]);
  git(root, ["config", "core.autocrlf", "false"]);
  const ids: string[] = [];
  process.chdir(root);
  try {
    process.env.OPUM_TASKS_TASK_STORE = root;
    const made = await runQuest(
      ["init", "--name", "w", "--task-id-prefix", "T", "--json"],
      false,
      false,
    );
    expect(made.exitCode, made.stderr).toBe(0);
    for (const title of ["alpha", "beta", "gamma"].slice(0, count)) {
      const created = await runQuest(
        [
          "task",
          "create",
          title,
          "--actor",
          "t",
          "--actor-kind",
          "human",
          "--json",
        ],
        false,
        false,
      );
      expect(created.exitCode, created.stderr).toBe(0);
      ids.push(JSON.parse(created.stdout).data.id);
    }
  } finally {
    process.chdir(previousDirectory);
  }
  await rename(join(root, ".opum/tasks"), join(root, ".quest"));
  // The rename leaves an empty `.opum` behind; a refusal must be the only
  // thing that creates it, or the refusal checks below cannot see it.
  await rm(join(root, ".opum"), { recursive: true, force: true });
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "records",
  ]);
  return { root, ids };
}

/** Moves `ids[at]`'s record file to `place` under `.quest/` and puts a link to
 * it at the record's old name, then commits. */
async function relink(
  root: string,
  ids: string[],
  at: number,
  place: string,
  target: string,
): Promise<void> {
  const id = ids[at];
  if (id === undefined) throw new Error("no record to relink");
  const destination = join(root, ".quest", place);
  await mkdir(dirname(destination), { recursive: true });
  await rename(join(root, ".quest/tasks", `${id}.json`), destination);
  await symlink(target, join(root, ".quest/tasks", `${id}.json`));
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "links",
  ]);
}

test("L1: a real run refuses a link out of .quest, names it, and writes nothing", async () => {
  const root = await repo(NOTES, OUT_LINK);
  const result = await migrate(root);
  await expectRefusal(root, result, ".quest/tasks/T-9.json");
  expect(JSON.parse(result.stderr).message).toContain(
    "A symbolic link inside .quest/ would point to nothing after the move: .quest/tasks/T-9.json. Nothing was written. Replace the link with a copy of what it points to, commit, then run migrate again.",
  );
  // The link still points at the record.
  expect(await realpath(join(root, ".quest/tasks/T-9.json"))).toBe(
    await realpath(join(root, "notes/T-9.json")),
  );
});

test("L2: the refusal survives a dry run, naming the link and writing nothing", async () => {
  const root = await repo(NOTES, OUT_LINK);
  const result = await migrate(root, "--dry-run");
  await expectRefusal(root, result, ".quest/tasks/T-9.json");
});

test("L3: a link whose target is inside .quest keeps working after migrate", async () => {
  const root = await repo(
    { ".quest/schemas/task.json": '{"type":"object"}\n' },
    { ".quest/notes/T-8.json": "../schemas/task.json" },
  );
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).data.outcome).toBe("migrated");
  const moved = join(root, ".opum/tasks/notes/T-8.json");
  expect((await lstat(moved)).isSymbolicLink()).toBe(true);
  expect(await realpath(moved)).toBe(
    await realpath(join(root, ".opum/tasks/schemas/task.json")),
  );
});

test("L4: an absolute link is not refused and keeps its target", async () => {
  const root = await repo(NOTES);
  const target = await realpath(join(root, "notes/T-9.json"));
  await mkdir(join(root, ".quest/tasks"), { recursive: true });
  await symlink(target, join(root, ".quest/tasks/T-9.json"));
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "link",
  ]);
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  const moved = join(root, ".opum/tasks/tasks/T-9.json");
  expect((await lstat(moved)).isSymbolicLink()).toBe(true);
  expect(await realpath(moved)).toBe(target);
});

test("L5: a link that leaves .quest and comes back by name is refused, and task list is unchanged", async () => {
  const { root, ids } = await recordRepo();
  await relink(root, ids, 1, "notes/n.json", "../../.quest/notes/n.json");
  const before = await taskIds(root);
  expect(before).toEqual([...ids].sort());
  const result = await migrate(root);
  await expectRefusal(root, result, `.quest/tasks/${ids[1]}.json`);
  expect(await taskIds(root)).toEqual(before);
});

test("L6: an absolute link into .quest is refused, and task list is unchanged", async () => {
  const { root, ids } = await recordRepo();
  const id = ids[1];
  if (id === undefined) throw new Error("no record to relink");
  const place = join(root, ".quest/notes/n.json");
  await mkdir(dirname(place), { recursive: true });
  await rename(join(root, ".quest/tasks", `${id}.json`), place);
  await symlink(place, join(root, ".quest/tasks", `${id}.json`));
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "links",
  ]);
  const before = await taskIds(root);
  expect(before).toEqual([...ids].sort());
  const result = await migrate(root);
  await expectRefusal(root, result, `.quest/tasks/${id}.json`);
  expect(await taskIds(root)).toEqual(before);
});

test("L7: a target whose first folder name begins with two dots moves with the link", async () => {
  const { root, ids } = await recordRepo();
  const id = ids[1];
  if (id === undefined) throw new Error("no record to relink");
  await relink(root, ids, 1, `..notes/${id}.json`, `../..notes/${id}.json`);
  const before = await taskIds(root);
  expect(before).toEqual([...ids].sort());
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).data.outcome).toBe("migrated");
  const link = join(root, ".opum/tasks/tasks", `${id}.json`);
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await realpath(link)).toBe(
    await realpath(join(root, ".opum/tasks/..notes", `${id}.json`)),
  );
  expect(await taskIds(root)).toEqual(before);
});

test("L8: a link that already points to nothing is not refused because of it, even when its spelled target lies outside .quest", async () => {
  const { root, ids } = await recordRepo();
  const id = ids[1];
  if (id === undefined) throw new Error("no record to relink");
  await rm(join(root, ".quest/tasks", `${id}.json`));
  await symlink(`../../gone.json`, join(root, ".quest/tasks", `${id}.json`));
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "links",
  ]);
  const before = await taskIds(root);
  expect(before).toEqual([ids[0] ?? ""]);
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).data.outcome).toBe("migrated");
  expect(await taskIds(root)).toEqual(before);
});

test("L9: several breaking links are all named, with the plural message", async () => {
  const { root, ids } = await recordRepo(3);
  await relink(root, ids, 1, "notes/n1.json", "../../.quest/notes/n1.json");
  await relink(root, ids, 2, "notes/n2.json", "../../.quest/notes/n2.json");
  const before = await taskIds(root);
  expect(before).toEqual([...ids].sort());
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(5);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain(
    "2 symbolic links inside .quest/ would point to nothing after the move:",
  );
  expect(message).toContain(
    "Replace each link with a copy of what it points to, commit, then run migrate again.",
  );
  expect(message).toContain(`.quest/tasks/${ids[1]}.json`);
  expect(message).toContain(`.quest/tasks/${ids[2]}.json`);
  expect(await exists(join(root, ".quest"))).toBe(true);
  expect(await exists(join(root, ".opum"))).toBe(false);
  expect(await taskIds(root)).toEqual(before);
});

test("L10: an absolute link whose full path goes through a folder link inside .quest to a place outside is refused", async () => {
  const root = await repo(NOTES);
  const outside = await realpath(join(root, "notes"));
  // A folder link inside .quest to a place outside, and a record link whose
  // absolute target spells a path through it: the spelled path lies inside
  // .quest, but the file it reaches lies outside.
  await symlink(outside, join(root, ".quest/d"));
  await mkdir(join(root, ".quest/tasks"), { recursive: true });
  await symlink(
    join(root, ".quest/d/T-9.json"),
    join(root, ".quest/tasks/T-9.json"),
  );
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "links",
  ]);
  const result = await migrate(root);
  await expectRefusal(root, result, ".quest/tasks/T-9.json");
});

test("L11: an absolute link to an outside link that leads back into .quest is refused", async () => {
  const root = await repo({
    ".quest/notes/n.json": '{"id":"T-9","title":"in here"}\n',
  });
  // An outside folder link back into .quest, and a record link whose absolute
  // target spells a path through it: the spelled path lies outside .quest,
  // but the file it reaches lies inside.
  await symlink(".quest/notes", join(root, "back"));
  await mkdir(join(root, ".quest/tasks"), { recursive: true });
  await symlink(join(root, "back/n.json"), join(root, ".quest/tasks/T-9.json"));
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "links",
  ]);
  const result = await migrate(root);
  await expectRefusal(root, result, ".quest/tasks/T-9.json");
});

// On Windows, ".." is taken out of a path before a folder link is followed, so this situation can't exist there.
test.skipIf(process.platform === "win32")(
  "L12: a link whose spelled path stays inside but resolves elsewhere through a folder link is refused",
  async () => {
    const { root, ids } = await recordRepo(3);
    const id = ids[2];
    if (id === undefined) throw new Error("no record to relink");
    // `.quest/d -> .`: `..` after the folder link leads elsewhere than the
    // spelled path says, so the same target resolves differently after the
    // move and the record would be missing from task list.
    await symlink(".", join(root, ".quest/d"));
    await relink(root, ids, 2, `../n/${id}.json`, `../d/../n/${id}.json`);
    const before = await taskIds(root);
    expect(before).toEqual([...ids].sort());
    const dry = await migrate(root, "--dry-run");
    await expectRefusal(root, dry, `.quest/tasks/${id}.json`);
    const real = await migrate(root);
    await expectRefusal(root, real, `.quest/tasks/${id}.json`);
    expect(await taskIds(root)).toEqual(before);
  },
);

/* The `$schema=` rule on comment lines only, in .toml, .yaml and .yml. */

test("C1: a quoted $schema= in workspace.toml is the file's own text; a comment line is rewritten", async () => {
  const root = await repo({
    ".quest/workspace.toml":
      'name = "My $schema=../../x project"\n# $schema=../.quest/schemas/w.json\n',
  });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  const data = JSON.parse(result.stdout).data;
  expect(data.rewrites.map((r: { path: string }) => r.path).sort()).toEqual([
    ".opum/tasks/workspace.toml",
  ]);
  expect(await readFile(join(root, ".opum/tasks/workspace.toml"), "utf8")).toBe(
    'name = "My $schema=../../x project"\n# $schema=schemas/w.json\n',
  );
});

test("C2: a non-comment $schema= in a .yaml file stays; a comment line in a .yml file is rewritten; .md stays as today", async () => {
  const root = await repo({
    ".quest/notes/q.yaml":
      "key: see $schema=../../.quest/schemas/q.json here\n",
    ".quest/notes/r.yml": "# $schema=../../.quest/schemas/r.json\n",
    ".quest/notes/c.md": "see $schema=../../.quest/schemas/m.json\n",
  });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  const data = JSON.parse(result.stdout).data;
  expect(data.rewrites.map((r: { path: string }) => r.path).sort()).toEqual([
    ".opum/tasks/notes/c.md",
    ".opum/tasks/notes/r.yml",
  ]);
  expect(await readFile(join(root, ".opum/tasks/notes/q.yaml"), "utf8")).toBe(
    "key: see $schema=../../.quest/schemas/q.json here\n",
  );
  expect(await readFile(join(root, ".opum/tasks/notes/r.yml"), "utf8")).toBe(
    "# $schema=../schemas/r.json\n",
  );
  expect(await readFile(join(root, ".opum/tasks/notes/c.md"), "utf8")).toBe(
    "see $schema=../schemas/m.json\n",
  );
});

/* The better words of the OTSK-763 review. */

test("W1: the unreadable-JSON refusal says what is not allowed", async () => {
  const root = await repo({
    ".quest/tasks/T-1.json": `{"id":"T-1","$schema":"../../.quest/schemas/task.json",`,
  });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(5);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain(
    "not valid JSON (comments and trailing commas are not allowed)",
  );
  expect(message).toContain(
    "Repair the file, commit it, then run migrate again.",
  );
  expect(await exists(join(root, ".quest"))).toBe(true);
  expect(await exists(join(root, ".opum"))).toBe(false);
});

test("W2: the dirty refusal covers what an interrupted run changed", async () => {
  const root = await repo({
    ".quest/tasks/T-1.json": '{"id":"T-1","title":"ordinary"}\n',
  });
  await writeFile(join(root, ".quest/tasks/T-1.json"), "cut off\n");
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(5);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain(
    "(a file that an interrupted run cut off or changed is restored with `git restore` instead)",
  );
  expect(await exists(join(root, ".quest"))).toBe(true);
  expect(await exists(join(root, ".opum"))).toBe(false);
});

test("W3: a moved file edited since points at the old text in Git", async () => {
  const root = await repo({
    ".quest/tasks/T-1.json": `{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"ordinary"}\n`,
  });
  // What an interrupted run left: the folder moved on disk, the index not.
  await mkdir(join(root, ".opum"));
  await rename(join(root, ".quest"), join(root, ".opum/tasks"));
  await writeFile(
    join(root, ".opum/tasks/tasks/T-1.json"),
    `{"$schema":"../schemas/task.json","id":"T-1","title":"edited"}\n`,
  );
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(6);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain("edited since");
  expect(message).toContain(
    "Compare them with `git show :./<old path>` first.",
  );
});

test("W4: the named old-text command works from a workspace below the repository top", async () => {
  const top = await realpath(await mkdtemp(join(tmpdir(), "otsk769-")));
  roots.push(top);
  git(top, ["init", "-q", "-b", "work"]);
  git(top, ["config", "core.autocrlf", "false"]);
  const root = join(top, "ws");
  await mkdir(join(root, ".quest/tasks"), { recursive: true });
  await writeFile(
    join(root, ".quest/tasks/T-1.json"),
    `{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"ordinary"}\n`,
  );
  git(top, ["add", "-A"]);
  git(top, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  // What an interrupted run left: the folder moved on disk, the index not.
  await mkdir(join(root, ".opum"));
  await rename(join(root, ".quest"), join(root, ".opum/tasks"));
  await writeFile(
    join(root, ".opum/tasks/tasks/T-1.json"),
    `{"$schema":"../schemas/task.json","id":"T-1","title":"edited"}\n`,
  );
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(6);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain("edited since");
  expect(message).toContain(
    "Compare them with `git show :./<old path>` first.",
  );
  // The command the message names, run from the workspace folder below the
  // repository top, prints the old text; the bare form finds nothing there.
  const withDot = spawnSync(
    "git",
    ["-C", root, "show", ":./.quest/tasks/T-1.json"],
    { encoding: "utf8" },
  );
  expect(withDot.status, withDot.stderr).toBe(0);
  expect(withDot.stdout).toContain('"title":"ordinary"');
  const bare = spawnSync(
    "git",
    ["-C", root, "show", ":.quest/tasks/T-1.json"],
    { encoding: "utf8" },
  );
  expect(bare.status).not.toBe(0);
});

/* Instruction files that are symbolic links. */

const MANAGED =
  "notes\n<!-- quest:agent-instructions:begin -->\nsee .quest/ files\n<!-- quest:agent-instructions:end -->\nmore\n";
const MANAGED_AFTER =
  "notes\n<!-- quest:agent-instructions:begin -->\nsee .opum/tasks/ files\n<!-- quest:agent-instructions:end -->\nmore\n";

test("I1: an instruction file linked outside the project is refused with a cp remedy and nothing is written", async () => {
  const outside = await realpath(
    await mkdtemp(join(tmpdir(), "otsk769-outside-")),
  );
  roots.push(outside);
  const target = join(outside, "shared.md");
  await writeFile(target, MANAGED);
  const root = await repo({
    ".quest/tasks/T-1.json":
      '{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"ordinary"}\n',
  });
  await symlink(relative(root, target), join(root, "CLAUDE.md"));
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "link",
  ]);
  const dry = await migrate(root, "--dry-run");
  await expectRefusal(root, dry, "CLAUDE.md");
  const { message } = JSON.parse(dry.stderr);
  expect(message).toContain("symbolic link");
  expect(message).toContain("Replace the link with a real file");
  expect(message).toContain("commit the change");
  expect(message).toContain(
    process.platform === "win32" ? "Remove-Item " : "rm ",
  );
  expect(message).toContain(
    process.platform === "win32" ? "Copy-Item " : "cp ",
  );
  expect(message).toContain("run migrate again");
  const real = await migrate(root);
  await expectRefusal(root, real, "CLAUDE.md");
  expect(await readFile(target, "utf8")).toBe(MANAGED);
  expect((await lstat(join(root, "CLAUDE.md"))).isSymbolicLink()).toBe(true);
});

test("I2: CLAUDE.md linked to AGENTS.md changes the real file once and stages it", async () => {
  const root = await repo(
    { "AGENTS.md": MANAGED },
    { "CLAUDE.md": "AGENTS.md" },
  );
  const steps: string[] = [];
  const report = await migrateDataDirectory(root, {
    dryRun: false,
    onStep: (step) => steps.push(step),
  });
  expect(report.outcome).toBe("migrated");
  expect(steps.filter((step) => step === "rewrite")).toHaveLength(1);
  expect(
    report.rewrites.filter((rewrite) => rewrite.kind === "instruction-block"),
  ).toEqual([{ path: "AGENTS.md", kind: "instruction-block" }]);
  expect((await lstat(join(root, "CLAUDE.md"))).isSymbolicLink()).toBe(true);
  expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe(MANAGED_AFTER);
  expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe(MANAGED_AFTER);
  expect(
    git(root, [
      "diff",
      "--cached",
      "--name-only",
      "--",
      "AGENTS.md",
      "CLAUDE.md",
    ])
      .trim()
      .split("\n")
      .filter(Boolean),
  ).toEqual(["AGENTS.md"]);
  expect(git(root, ["show", ":AGENTS.md"])).toBe(MANAGED_AFTER);
  expect(git(root, ["show", ":CLAUDE.md"])).toBe("AGENTS.md");
});

test("I3: an instruction link to another file inside the project names and stages the real file", async () => {
  const root = await repo(
    { "docs/agents.md": MANAGED },
    { "AGENTS.md": "docs/agents.md" },
  );
  const report = await migrateDataDirectory(root, { dryRun: false });
  expect(report.outcome).toBe("migrated");
  expect((await lstat(join(root, "AGENTS.md"))).isSymbolicLink()).toBe(true);
  expect(await readFile(join(root, "docs/agents.md"), "utf8")).toBe(
    MANAGED_AFTER,
  );
  expect(
    report.rewrites.filter((rewrite) => rewrite.kind === "instruction-block"),
  ).toEqual([{ path: "docs/agents.md", kind: "instruction-block" }]);
  expect(
    git(root, [
      "diff",
      "--cached",
      "--name-only",
      "--",
      "AGENTS.md",
      "docs/agents.md",
    ])
      .trim()
      .split("\n")
      .filter(Boolean),
  ).toEqual(["docs/agents.md"]);
  expect(git(root, ["show", ":docs/agents.md"])).toBe(MANAGED_AFTER);
  expect(git(root, ["show", ":AGENTS.md"])).toBe("docs/agents.md");
});

test("I4: an instruction file linked into the data folder that moves is refused until replaced and committed", async () => {
  const root = await repo(
    { ".quest/AGENTS.md": MANAGED },
    { "AGENTS.md": ".quest/AGENTS.md" },
  );
  const dry = await migrate(root, "--dry-run");
  await expectRefusal(root, dry, "AGENTS.md");
  const { message } = JSON.parse(dry.stderr);
  expect(message).toContain("symbolic link");
  expect(message).toContain(".quest/, the folder migrate moves");
  expect(message).toContain("commit the change");
  expect(message).toContain("run migrate again");
  const real = await migrate(root);
  await expectRefusal(root, real, "AGENTS.md");
  expect((await lstat(join(root, "AGENTS.md"))).isSymbolicLink()).toBe(true);
  const command =
    process.platform === "win32"
      ? message.slice(
          message.indexOf("In PowerShell: ") + "In PowerShell: ".length,
        )
      : message.slice(message.indexOf(": rm ") + 2);
  const copied =
    process.platform === "win32"
      ? spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", command],
          { cwd: root, encoding: "utf8" },
        )
      : spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8" });
  expect(copied.status, copied.stderr).toBe(0);
  expect((await lstat(join(root, "AGENTS.md"))).isSymbolicLink()).toBe(false);
  expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe(MANAGED);
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "real file",
  ]);
  const again = await migrate(root);
  expect(again.exitCode, again.stderr).toBe(0);
  expect(JSON.parse(again.stdout).data.outcome).toBe("migrated");
  expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe(MANAGED_AFTER);
  expect(await exists(join(root, ".quest"))).toBe(false);
  expect(await exists(join(root, ".opum/tasks"))).toBe(true);
});

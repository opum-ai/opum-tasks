import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as migration from "../src/application/migration/data-directory-migrate.ts";
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-723: Git spells a path one way, the disk another. `migrate` refuses
 * before it writes anything and prints the `git mv` pairs that put it right.
 * The tests run the commands the program printed, never their own.
 *
 * A test the disk cannot run is skipped and says "not run" in its name. CI
 * sets OTSK723_REQUIRE_CASE_TESTS on the macOS and Windows legs, so there a
 * skipped case test is a failure. Every fixture is a temporary folder.
 */

// Git on a slow Windows runner needs more than the 5 seconds Bun gives.
setDefaultTimeout(60_000);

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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "otsk723-")));
  roots.push(root);
  return root;
}

/** What this disk does with two spellings of one name; undefined if the probe
 * could not tell. */
function probe(first: string, second: string): boolean | undefined {
  const folder = mkdtempSync(join(tmpdir(), "otsk723-probe-"));
  try {
    writeFileSync(join(folder, first), "a");
    writeFileSync(join(folder, second), "b");
    const count = readdirSync(folder).length;
    return count === 1 ? true : count === 2 ? false : undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
const IGNORES_CASE = probe("A", "a");
const IGNORES_FORM = probe("caf\u00e9", "cafe\u0301");
const folded = test.skipIf(IGNORES_CASE !== true);
const exact = test.skipIf(IGNORES_CASE !== false);
const NOT_HERE = "[not run unless this disk ignores case]";

test("the disk probe decided, and this run has the disk CI asked for", () => {
  expect(typeof IGNORES_CASE).toBe("boolean");
  if (!process.env.OTSK723_REQUIRE_CASE_TESTS) return;
  expect(IGNORES_CASE).toBe(true);
  // The macOS disk also ignores Unicode form, so that test cannot skip there.
  if (process.platform === "darwin") expect(IGNORES_FORM).toBe(true);
});

const TASK =
  '{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"t"}\n';
const BLOCK =
  "<!-- quest:agent-instructions:begin -->\nNever edit `.quest/` by hand.\n<!-- quest:agent-instructions:end -->\n";
const FILES: Record<string, string> = {
  ".quest/workspace.toml": "schemaVersion = 1\n",
  ".quest/tasks/T-1.json": TASK,
  ".quest/tasks/T-2.json": TASK,
  "CLAUDE.md": BLOCK,
};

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

const commit = (root: string) => git(root, ["commit", "-q", "-m", "c"]);

function write(folder: string, path: string, text: string): void {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
}

interface Repo {
  readonly top: string;
  /** The workspace: the top, or a folder below it. */
  readonly root: string;
}

function repository(files: Record<string, string> = FILES, below = ""): Repo {
  const top = temporary();
  const root = join(top, below);
  git(top, ["init", "-q", "-b", "work"]);
  git(top, ["config", "core.autocrlf", "false"]);
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  git(top, ["add", "-A"]);
  commit(top);
  return { top, root };
}

/** Every entry but `.git`, with its exact name and its bytes. */
function snapshot(folder: string, path = ""): string[] {
  return readdirSync(join(folder, path), { withFileTypes: true })
    .filter((entry) => entry.name !== ".git")
    .flatMap((entry) => {
      const name = path === "" ? entry.name : `${path}/${entry.name}`;
      if (entry.isSymbolicLink())
        return [`${name}->${readlinkSync(join(folder, name))}`];
      return entry.isDirectory()
        ? [name, ...snapshot(folder, name)]
        : [`${name}=${readFileSync(join(folder, name), "base64")}`];
    })
    .sort();
}

async function migrate(repo: Repo, start: string, ...extra: string[]) {
  process.env.OPUM_TASKS_TASK_STORE = repo.root;
  process.chdir(start);
  try {
    return await runQuest(["migrate", "--json", ...extra], false, false);
  } finally {
    process.chdir(previousDirectory);
  }
}

/** Refused with exit 5, by a dry run and a real run alike, nothing changed. */
async function refused(repo: Repo, start = repo.root): Promise<string> {
  const disk = snapshot(repo.top);
  const index = git(repo.top, ["ls-files", "-s"]);
  const messages: string[] = [];
  for (const extra of [["--dry-run"], []]) {
    const result = await migrate(repo, start, ...extra);
    expect(result.exitCode, result.stderr || result.stdout).toBe(5);
    expect(snapshot(repo.top)).toEqual(disk);
    expect(git(repo.top, ["ls-files", "-s"])).toBe(index);
    messages.push(JSON.parse(result.stderr).message);
  }
  expect(messages[0]).toBe(messages[1] ?? "");
  expect(messages[0]).toContain("Nothing was written");
  return messages[0] ?? "";
}

const commandsOf = (message: string): string[] =>
  message.includes("Run: ")
    ? message.slice(message.lastIndexOf("Run: ") + 5).split("\n")
    : [];

/** The program's own commands, each through the system's shell. */
function run(start: string, commands: readonly string[]): void {
  for (const command of commands) {
    const result = spawnSync(command, {
      cwd: start,
      shell: true,
      encoding: "utf8",
    });
    expect(result.status, `${command}\n${result.stderr}`).toBe(0);
  }
}

/** The tree the same repository gives without any fault. */
async function healthyTree(
  files: Record<string, string> = FILES,
  below = "",
): Promise<string> {
  const repo = repository(files, below);
  const result = await migrate(repo, repo.root);
  expect(result.exitCode, result.stderr).toBe(0);
  return git(repo.top, ["write-tree"]).trim();
}

/** After the fix: migrate ends with 0, the tree is the healthy one, and a
 * fresh clone holds every file of it. */
async function migratesAs(
  repo: Repo,
  tree: string,
  start = repo.root,
): Promise<void> {
  const result = await migrate(repo, start);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(git(repo.top, ["write-tree"]).trim()).toBe(tree);
  commit(repo.top);
  const clone = temporary();
  git(repo.top, ["clone", "-q", repo.top, clone]);
  for (const path of git(repo.top, ["ls-tree", "-r", "-z", "--name-only", tree])
    .split("\0")
    .filter(Boolean))
    expect(existsSync(join(clone, path)), path).toBe(true);
}

const rename = (repo: Repo, from: string, to: string) =>
  renameSync(join(repo.root, from), join(repo.root, to));

/** The whole way for a difference that needs no commit. */
async function repaired(
  repo: Repo,
  tree: string,
  start = repo.root,
): Promise<string> {
  const message = await refused(repo, start);
  run(start, commandsOf(message));
  expect(git(repo.top, ["status", "--porcelain"])).toBe("");
  await migratesAs(repo, tree, start);
  return message;
}

folded(
  `a folder: two commands, then the healthy tree ${NOT_HERE}`,
  async () => {
    const repo = repository();
    rename(repo, ".quest/tasks", ".quest/Tasks");
    const message = await repaired(repo, await healthyTree());
    expect(message).toContain(".quest/tasks (on disk: .quest/Tasks)");
    expect(commandsOf(message)).toEqual([
      "git mv .quest/tasks .quest/tasks-tmp",
      "git mv .quest/tasks-tmp .quest/tasks",
    ]);
  },
);

folded(
  `one file: two commands, then the healthy tree ${NOT_HERE}`,
  async () => {
    const repo = repository();
    rename(repo, ".quest/tasks/T-1.json", ".quest/tasks/t-1.json");
    const message = await repaired(repo, await healthyTree());
    expect(commandsOf(message)).toEqual([
      "git mv .quest/tasks/T-1.json .quest/tasks/T-1.json.tmp",
      "git mv .quest/tasks/T-1.json.tmp .quest/tasks/T-1.json",
    ]);
  },
);

folded(`two folders are both named and repaired ${NOT_HERE}`, async () => {
  const files = { ...FILES, ".quest/docs/a.md": "a\n" };
  const repo = repository(files);
  rename(repo, ".quest/tasks", ".quest/Tasks");
  rename(repo, ".quest/docs", ".quest/DOCS");
  const message = await repaired(repo, await healthyTree(files));
  expect(message).toContain("spell 2 names differently");
  expect(commandsOf(message)).toHaveLength(4);
});

folded(`a name with a space is quoted and repaired ${NOT_HERE}`, async () => {
  const files = { ...FILES, ".quest/docs/My Note.md": "a\n" };
  const repo = repository(files);
  rename(repo, ".quest/docs/My Note.md", ".quest/docs/my note.md");
  const message = await repaired(repo, await healthyTree(files));
  expect(commandsOf(message)[0]).toBe(
    'git mv ".quest/docs/My Note.md" ".quest/docs/My Note.md.tmp"',
  );
});

folded(
  `a name with a single quote is quoted and repaired ${NOT_HERE}`,
  async () => {
    const files = { ...FILES, ".quest/docs/Jeremy's Note.md": "a\n" };
    const repo = repository(files);
    rename(
      repo,
      ".quest/docs/Jeremy's Note.md",
      ".quest/docs/jeremy's note.md",
    );
    const message = await repaired(repo, await healthyTree(files));
    expect(commandsOf(message)[0]).toBe(
      `git mv ".quest/docs/Jeremy's Note.md" ".quest/docs/Jeremy's Note.md.tmp"`,
    );
  },
);

test.skipIf(IGNORES_CASE !== true || process.platform === "win32")(
  "a name with a double quote is quoted and repaired [not run on Windows, which allows no such name, or unless this disk ignores case]",
  async () => {
    const files = { ...FILES, '.quest/docs/Say "hi".md': "a\n" };
    const repo = repository(files);
    rename(repo, '.quest/docs/Say "hi".md', '.quest/docs/say "hi".md');
    const message = await repaired(repo, await healthyTree(files));
    expect(commandsOf(message)[0]).toBe(
      'git mv ".quest/docs/Say \\"hi\\".md" ".quest/docs/Say \\"hi\\".md.tmp"',
    );
  },
);

folded(
  `an uncommitted change in the differently spelled file is kept ${NOT_HERE}`,
  async () => {
    const path = ".quest/tasks/T-1.json";
    const changed = TASK.replace('"title":"t"', '"title":"changed"');
    const repo = repository();
    write(repo.root, path, changed);
    rename(repo, path, ".quest/tasks/t-1.json");
    const status = git(repo.top, ["status", "--porcelain"]);
    expect(status).toBe(` M ${path}\n`);

    run(repo.root, commandsOf(await refused(repo)));
    expect(readdirSync(join(repo.root, ".quest/tasks"))).toContain("T-1.json");
    expect(readFileSync(join(repo.root, path), "utf8")).toBe(changed);
    expect(git(repo.top, ["status", "--porcelain"])).toBe(status);

    // From here on migrate does what it does without the spelling fault: it
    // refuses the uncommitted change, by a dry run and a real run alike.
    const healthy = repository();
    write(healthy.root, path, changed);
    const disk = snapshot(repo.top);
    const index = git(repo.top, ["ls-files", "-s"]);
    for (const extra of [["--dry-run"], []]) {
      const expected = await migrate(healthy, healthy.root, ...extra);
      const result = await migrate(repo, repo.root, ...extra);
      expect(expected.exitCode, expected.stderr).toBe(5);
      expect(result.exitCode, result.stderr).toBe(expected.exitCode);
      expect(result.stdout).toBe(expected.stdout);
      expect(result.stderr).toBe(expected.stderr);
      expect(result.stderr || result.stdout).toContain(
        "uncommitted changes under the paths migrate would touch",
      );
      expect(snapshot(repo.top)).toEqual(disk);
      expect(git(repo.top, ["ls-files", "-s"])).toBe(index);
    }
  },
);

for (const from of ["the workspace", "the top"])
  folded(
    `a workspace below the top, started from ${from} ${NOT_HERE}`,
    async () => {
      const repo = repository(FILES, "app");
      rename(repo, ".quest/tasks", ".quest/Tasks");
      await repaired(
        repo,
        await healthyTree(FILES, "app"),
        from === "the top" ? repo.top : repo.root,
      );
    },
  );

folded(`a temporary name in use is not taken ${NOT_HERE}`, async () => {
  const files = { ...FILES, ".gitignore": "tasks-tmp/\n" };
  const repo = repository(files);
  write(repo.root, ".quest/tasks-tmp/keep", "mine\n");
  rename(repo, ".quest/tasks", ".quest/Tasks");
  const message = await refused(repo);
  expect(commandsOf(message)[0]).toBe("git mv .quest/tasks .quest/tasks-tmp2");
  run(repo.root, commandsOf(message));
  expect(git(repo.top, ["status", "--porcelain"])).toBe("");
  expect(readFileSync(join(repo.root, ".quest/tasks-tmp/keep"), "utf8")).toBe(
    "mine\n",
  );
});

folded(
  `more than five places: five now, the rest after that ${NOT_HERE}`,
  async () => {
    const files = { ...FILES };
    for (let at = 3; at <= 7; at += 1)
      files[`.quest/tasks/T-${at}.json`] = TASK;
    const repo = repository(files);
    for (let at = 1; at <= 7; at += 1)
      rename(repo, `.quest/tasks/T-${at}.json`, `.quest/tasks/t-${at}.json`);
    const first = await refused(repo);
    expect(first).toContain("spell 7 names differently");
    expect(first).toContain("migrate names the next ones after that");
    expect(commandsOf(first)).toHaveLength(10);
    run(repo.root, commandsOf(first));
    const second = await repaired(repo, await healthyTree(files));
    expect(commandsOf(second)).toHaveLength(4);
  },
);

test("two spellings in Git and one on disk: both named, no command", async () => {
  const repo = repository();
  const blob = git(repo.top, ["rev-parse", ":.quest/tasks/T-2.json"]).trim();
  git(repo.top, [
    "update-index",
    "--add",
    "--cacheinfo",
    `100644,${blob},.quest/Tasks/T-3.json`,
  ]);
  const message = await refused(repo);
  expect(message).toContain(".quest/Tasks/T-3.json");
  expect(message).toContain(".quest/tasks/T-1.json");
  expect(message).toContain("git rm --cached");
  expect(commandsOf(message)).toEqual([]);
});

exact(
  "core.ignorecase hides a second file: both named, neither touched [not run unless this disk distinguishes case]",
  async () => {
    const repo = repository();
    git(repo.top, ["config", "core.ignorecase", "true"]);
    write(repo.root, ".quest/tasks/t-1.json", "hidden\n");
    expect(git(repo.top, ["status", "--porcelain"])).toBe("");
    const message = await refused(repo);
    expect(message).toContain(".quest/tasks/t-1.json");
    expect(message).toContain(".quest/tasks/T-1.json");
    expect(message).toContain("core.ignorecase");
  },
);

/** Adds `path` to the index only, with the content of T-2, and commits. */
function alsoTracked(repo: Repo, path: string): void {
  const blob = git(repo.top, ["rev-parse", ":.quest/tasks/T-2.json"]).trim();
  git(repo.top, ["update-index", "--add", "--cacheinfo", "100644", blob, path]);
  commit(repo.top);
}

async function bothNamed(
  repo: Repo,
  first: string,
  second: string,
): Promise<void> {
  const message = await refused(repo);
  expect(message).toContain(first);
  expect(message).toContain(second);
  expect(message).toContain("git rm --cached");
  expect(commandsOf(message)).toEqual([]);
}

folded(
  `two file spellings in Git, neither on disk: both named ${NOT_HERE}`,
  async () => {
    const repo = repository();
    alsoTracked(repo, ".quest/tasks/ab.json");
    alsoTracked(repo, ".quest/tasks/AB.json");
    write(repo.root, ".quest/tasks/Ab.json", TASK);
    expect(git(repo.top, ["status", "--porcelain"])).toBe("");
    await bothNamed(repo, ".quest/tasks/ab.json", ".quest/tasks/AB.json");
  },
);

folded(
  `two folder spellings in Git, neither on disk: both named ${NOT_HERE}`,
  async () => {
    const repo = repository();
    alsoTracked(repo, ".quest/Tasks/T-3.json");
    write(repo.root, ".quest/tasks/T-3.json", TASK);
    rename(repo, ".quest/tasks", ".quest/TASKS");
    expect(git(repo.top, ["status", "--porcelain"])).toBe("");
    await bothNamed(repo, ".quest/Tasks/T-3.json", ".quest/tasks/T-1.json");
  },
);

for (const [kind, path] of [
  ["file", ".quest/tasks/t-1.json"],
  ["folder", ".quest/Tasks/T-3.json"],
] as const)
  for (const ignoreCase of ["true", "false"])
    exact(
      `two ${kind} spellings, both on disk, core.ignorecase ${ignoreCase} [not run unless this disk distinguishes case]`,
      async () => {
        const files = { ...FILES, [path]: TASK };
        const repo = repository(files);
        git(repo.top, ["config", "core.ignorecase", ignoreCase]);
        if (ignoreCase === "true")
          await bothNamed(repo, path, ".quest/tasks/T-1.json");
        else await migratesAs(repo, await healthyTree(files));
      },
    );

/** Git spells the folder above the workspace `App`, the disk `app`. */
function folderAbove(): Repo {
  const { top } = repository(FILES, "App");
  renameSync(join(top, "App"), join(top, "app"));
  expect(git(top, ["status", "--porcelain"])).toBe("");
  return { top, root: join(top, "app") };
}

for (const from of ["the top", "the folder"])
  folded(
    `a folder above .quest spelled differently, started from ${from}: no command ${NOT_HERE}`,
    async () => {
      const repo = folderAbove();
      const message = await refused(
        repo,
        from === "the top" ? repo.top : repo.root,
      );
      expect(message).toContain("App/");
      expect(message).toContain("app/");
      expect(commandsOf(message)).toEqual([]);
      // The user gives the folder Git's spelling; then all is as usual.
      renameSync(repo.root, join(repo.top, "app-tmp"));
      renameSync(join(repo.top, "app-tmp"), join(repo.top, "App"));
      await migratesAs(
        { top: repo.top, root: join(repo.top, "App") },
        await healthyTree(FILES, "App"),
      );
    },
  );

exact(
  "another folder that differs only in case is left alone [not run unless this disk distinguishes case]",
  async () => {
    const files = { ...FILES, "../App/.quest/tasks/T-9.json": TASK };
    const repo = repository(files, "app");
    git(repo.top, ["config", "core.ignorecase", "false"]);
    const result = await migrate(repo, repo.root);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(join(repo.top, "App/.quest/tasks/T-9.json"))).toBe(true);
  },
);

exact(
  ".quest and .Quest on disk, .Quest tracked: refused, no command [not run unless this disk distinguishes case]",
  async () => {
    const repo = capitalIndex();
    write(repo.root, ".quest/workspace.toml", "schemaVersion = 1\n");
    const message = await refused(repo);
    expect(message).toContain(".quest/");
    expect(message).toContain(".Quest/");
    expect(commandsOf(message)).toEqual([]);
  },
);

/** A repository whose Git index spells the data folder `.Quest`. */
function capitalIndex(): Repo {
  return repository(
    Object.fromEntries(
      Object.entries(FILES).map(([path, text]) => [
        path.replace(/^\.quest/u, ".Quest"),
        text,
      ]),
    ),
  );
}

for (const onDisk of [".quest", ".Quest"])
  folded(
    `Git tracks .Quest, the disk says ${onDisk}: renamed to .quest, one commit ${NOT_HERE}`,
    async () => {
      const repo = capitalIndex();
      if (onDisk === ".quest") rename(repo, ".Quest", ".quest");
      const message = await refused(repo);
      expect(commandsOf(message)).toEqual([
        "git mv .Quest .Quest-tmp",
        "git mv .Quest-tmp .quest",
      ]);
      expect(message).toContain(", commit, then run migrate again");
      run(repo.root, commandsOf(message));
      commit(repo.top);
      await migratesAs(repo, await healthyTree());
    },
  );

folded(
  `only the disk says .Quest: migrate works as before ${NOT_HERE}`,
  async () => {
    const repo = repository();
    rename(repo, ".quest", ".Quest");
    await migratesAs(repo, await healthyTree());
  },
);

folded(`an instruction file spelled differently ${NOT_HERE}`, async () => {
  const repo = repository();
  rename(repo, "CLAUDE.md", "claude.md");
  const message = await repaired(repo, await healthyTree());
  expect(commandsOf(message)).toEqual([
    "git mv CLAUDE.md CLAUDE.md.tmp",
    "git mv CLAUDE.md.tmp CLAUDE.md",
  ]);
});

folded(
  `an untracked or ignored instruction file is left as before ${NOT_HERE}`,
  async () => {
    for (const gitignore of ["", "claude.md\n"]) {
      const repo = repository({
        ".quest/workspace.toml": "schemaVersion = 1\n",
        ".gitignore": gitignore,
      });
      write(repo.root, "claude.md", BLOCK);
      const result = await migrate(repo, repo.root);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(readFileSync(join(repo.root, "claude.md"), "utf8")).toContain(
        ".opum/tasks/",
      );
    }
  },
);

test.skipIf(IGNORES_FORM !== true || IGNORES_CASE !== true)(
  "a name that differs only in Unicode form is no difference [not run unless this disk ignores form and case]",
  async () => {
    const files = { ...FILES, ".quest/docs/caf\u00e9.md": "a\n" };
    const repo = repository(files);
    rmSync(join(repo.root, ".quest/docs/caf\u00e9.md"));
    write(repo.root, ".quest/docs/cafe\u0301.md", "a\n");
    expect(git(repo.top, ["status", "--porcelain"])).toBe("");
    const result = await migrate(repo, repo.root);
    expect(result.exitCode, result.stderr).toBe(0);
  },
);

test.skipIf(process.platform === "win32")(
  "after the move, a record the index lacks is named [not run on Windows: a shell script stands in for git]",
  async () => {
    const repo = repository();
    const stub = temporary();
    const real = spawnSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    writeFileSync(
      join(stub, "git"),
      `#!/bin/sh\ncase " $* " in\n  *"--pathspec-from-file"*) cat >/dev/null; exit 0 ;;\nesac\nexec ${JSON.stringify(real)} "$@"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${stub}:${previousPath ?? ""}`;
    const result = await migrate(repo, repo.root);
    expect(result.exitCode).toBe(6);
    expect(JSON.parse(result.stderr).message).toContain(
      "lacks 3 of the new ones: .opum/tasks/tasks/T-1.json, .opum/tasks/tasks/T-2.json, .opum/tasks/workspace.toml",
    );
  },
);

test("without a difference the output is what it was, byte for byte", async () => {
  // One record: the order in which a disk lists two is not fixed.
  const files = Object.fromEntries(
    Object.entries(FILES).filter(([name]) => !name.endsWith("T-2.json")),
  );
  const repo = repository(files);
  const outputs: string[] = [];
  for (const extra of [["--dry-run"], [], []]) {
    const result = await migrate(repo, repo.root, ...extra);
    expect(result.exitCode, result.stderr).toBe(0);
    outputs.push(result.stdout);
  }
  const envelope = (data: string) =>
    `{"schemaVersion":1,"contractVersion":1,"kind":"data-directory.migrated","data":{${data}},"principal":null}\n`;
  const places = '"from":".quest/","to":".opum/tasks/"';
  const plan = `"moves":[{${places}}],"rewrites":[{"path":".opum/tasks/tasks/T-1.json","kind":"schema-path"},{"path":"CLAUDE.md","kind":"instruction-block"}]`;
  expect(outputs).toEqual([
    envelope(
      `"dryRun":true,${places},${plan},"dirty":[],"staged":false,"leftovers":[],"outcome":"planned","message":"Dry run: would move .quest/ to .opum/tasks/ and rewrite 2 file(s), staging with git and never committing. Nothing was written."`,
    ),
    envelope(
      `"dryRun":false,${places},${plan},"dirty":[],"staged":true,"leftovers":[],"outcome":"migrated","message":"Moved .quest/ to .opum/tasks/ and rewrote 2 file(s); staged with git, not committed."`,
    ),
    envelope(
      `"dryRun":false,${places},"moves":[],"rewrites":[],"dirty":[],"staged":false,"leftovers":[],"outcome":"already-migrated","message":"Already migrated: .opum/tasks/ is the data directory and .quest/ is absent. Nothing was written.","recordsInGit":{"checked":true}`,
    ),
  ]);
  process.env.OPUM_TASKS_TASK_STORE = repository(files).root;
  const plain = await runQuest(["migrate", "--plain"], false, false);
  expect(plain.stdout).toBe(
    "dirty:\n  (empty)\ndryRun: false\nfrom: .quest/\nleftovers:\n  (empty)\nmessage: Moved .quest/ to .opum/tasks/ and rewrote 2 file(s); staged with git, not committed.\nmoves:\n  -\n    from: .quest/\n    to: .opum/tasks/\noutcome: migrated\nrewrites:\n  -\n    kind: schema-path\n    path: .opum/tasks/tasks/T-1.json\n  -\n    kind: instruction-block\n    path: CLAUDE.md\nstaged: true\nto: .opum/tasks/\n",
  );
});

for (const name of [
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
])
  test(`${name} in the environment changes nothing`, async () => {
    const tree = await healthyTree();
    const plain = repository();
    const expected = await migrate(plain, plain.root);
    const repo = repository();
    const before = process.env[name];
    process.env[name] = "1";
    let result: typeof expected;
    try {
      result = await migrate(repo, repo.root);
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(expected.stdout);
    expect(git(repo.top, ["write-tree"]).trim()).toBe(tree);
  });

/** Refused over the target folder: both spellings named, no command. */
async function namesBoth(
  repo: Repo,
  found: string,
  wanted: string,
): Promise<void> {
  const message = await refused(repo);
  expect(message).toContain(found);
  expect(message).toContain(`migrate writes ${wanted}`);
  expect(message).toContain("Rename it");
  expect(commandsOf(message)).toEqual([]);
}

/** Adds `path` to the index only. */
function onlyInGit(repo: Repo, path: string): void {
  const blob = git(repo.top, ["rev-parse", ":.quest/tasks/T-2.json"]).trim();
  git(repo.top, ["update-index", "--add", "--cacheinfo", "100644", blob, path]);
}

for (const [found, wanted] of [
  [".Opum", ".opum"],
  [".opum/Tasks", ".opum/tasks"],
] as const) {
  folded(`${found}/ on disk: refused before the move ${NOT_HERE}`, async () => {
    const repo = repository();
    write(repo.root, `${found}/keep`, "mine\n");
    await namesBoth(repo, `${found}/`, `${wanted}/`);
  });

  folded(
    `${found}/ in Git only: refused before the move ${NOT_HERE}`,
    async () => {
      const repo = repository();
      onlyInGit(repo, `${found}/x`);
      commit(repo.top);
      await namesBoth(repo, `${found}/`, `${wanted}/`);
    },
  );
}

folded(
  `.Opum/x in Git, .opum/ on disk: refused before the move ${NOT_HERE}`,
  async () => {
    const repo = repository();
    write(repo.root, ".opum/x", "x\n");
    onlyInGit(repo, ".Opum/x");
    commit(repo.top);
    await namesBoth(repo, ".Opum/", ".opum/");
  },
);

folded(
  `a record Git holds below .opum/tasks/ in another spelling: refused ${NOT_HERE}`,
  async () => {
    const repo = repository();
    onlyInGit(repo, ".opum/tasks/Tasks/T-9.json");
    commit(repo.top);
    await namesBoth(repo, ".opum/tasks/Tasks/", ".opum/tasks/tasks/");
  },
);

folded(
  `the target of a file Git ignores is compared as well ${NOT_HERE}`,
  async () => {
    const files = { ...FILES, ".gitignore": ".quest/drafts/\n" };
    const repo = repository(files);
    write(repo.root, ".quest/drafts/a.md", "a\n");
    onlyInGit(repo, ".opum/tasks/Drafts/x");
    commit(repo.top);
    await namesBoth(repo, ".opum/tasks/Drafts/", ".opum/tasks/drafts/");
  },
);

for (const ignoreCase of ["true", "false"])
  exact(
    `.Opum/ beside the target, core.ignorecase ${ignoreCase} [not run unless this disk distinguishes case]`,
    async () => {
      const files = { ...FILES, ".Opum/x": "x\n" };
      const repo = repository(files);
      git(repo.top, ["config", "core.ignorecase", ignoreCase]);
      if (ignoreCase === "true") await namesBoth(repo, ".Opum/", ".opum/");
      else await migratesAs(repo, await healthyTree(files));
    },
  );

for (const [other, below] of [
  ["App", "app"],
  ["Mono", "mono/app"],
] as const)
  folded(
    `Git also holds ${other}/readme.md above the workspace ${below}: refused ${NOT_HERE}`,
    async () => {
      const repo = repository(FILES, below);
      write(repo.top, `${below.split("/")[0]}/readme.md`, TASK);
      const record = `:${below}/.quest/tasks/T-2.json`;
      const blob = git(repo.top, ["rev-parse", record]).trim();
      git(repo.top, [
        "update-index",
        "--add",
        "--cacheinfo",
        "100644",
        blob,
        `${other}/readme.md`,
      ]);
      commit(repo.top);
      expect(git(repo.top, ["status", "--porcelain"])).toBe("");
      const message = await refused(repo);
      expect(message).toContain(`${other}/`);
      expect(message).toContain("git rm --cached");
      expect(commandsOf(message)).toEqual([]);
    },
  );

folded(
  `core.ignorecase false: a deleted App/AGENTS.md is no reason to refuse ${NOT_HERE}`,
  async () => {
    const repo = repository(FILES, "app");
    git(repo.top, ["config", "core.ignorecase", "false"]);
    const blob = git(repo.top, ["rev-parse", ":app/CLAUDE.md"]).trim();
    git(repo.top, [
      "update-index",
      "--add",
      "--cacheinfo",
      "100644",
      blob,
      "App/AGENTS.md",
    ]);
    commit(repo.top);
    const result = await migrate(repo, repo.root);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(git(repo.top, ["ls-files"])).toContain("app/.opum/tasks/");
  },
);

test.skipIf(IGNORES_CASE !== true || process.platform === "win32")(
  "a dangling link with a differing name: repaired by its commands [not run on Windows, where a link needs a privilege, or unless this disk ignores case]",
  async () => {
    const repo = repository();
    symlinkSync("missing", join(repo.root, ".quest/Link"));
    git(repo.top, ["add", "-A"]);
    commit(repo.top);
    const healthy = await migrate(repo, repo.root, "--dry-run");
    expect(healthy.exitCode, healthy.stderr).toBe(0);
    rename(repo, ".quest/Link", ".quest/link");
    const message = await refused(repo);
    expect(commandsOf(message)).toEqual([
      "git mv .quest/Link .quest/Link.tmp",
      "git mv .quest/Link.tmp .quest/Link",
    ]);
    run(repo.root, commandsOf(message));
    const result = await migrate(repo, repo.root);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(git(repo.top, ["ls-files"])).toContain(".opum/tasks/Link\n");
  },
);

/** Exit code and message of a dry run and a real run, nothing changed. */
async function answers(repo: Repo): Promise<[number, string][]> {
  const disk = snapshot(repo.top);
  const index = git(repo.top, ["ls-files", "-s"]);
  const said: [number, string][] = [];
  for (const extra of [["--dry-run"], []]) {
    const result = await migrate(repo, repo.root, ...extra);
    const body = JSON.parse(result.stderr || result.stdout);
    said.push([result.exitCode, body.message ?? body.data.message]);
    expect(snapshot(repo.top)).toEqual(disk);
    expect(git(repo.top, ["ls-files", "-s"])).toBe(index);
  }
  return said;
}

test(".quest itself as a submodule is refused, and nothing is written", async () => {
  const other = repository({ "workspace.toml": "schemaVersion = 1\n" });
  const repo = repository({ "CLAUDE.md": BLOCK });
  git(repo.top, [
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "-q",
    other.top,
    ".quest",
  ]);
  commit(repo.top);
  expect(git(repo.top, ["status", "--porcelain"])).toBe("");
  const refusal =
    "A submodule is inside .quest/, and moving the folder would break it: .quest. Nothing was written. Move it out of .quest/, commit, then run migrate again. Run: git mv .quest .quest";
  expect(await answers(repo)).toEqual([
    [6, refusal],
    [6, refusal],
  ]);
});

for (const [kind, mode] of [
  ["a link", "120000"],
  ["a file", "100644"],
])
  test(`.quest as ${kind} in the index still counts as the data folder`, async () => {
    const repo = repository({ ".gitignore": ".opum/\n", "CLAUDE.md": BLOCK });
    const blob = git(repo.top, ["rev-parse", ":CLAUDE.md"]).trim();
    git(repo.top, [
      "update-index",
      "--add",
      "--cacheinfo",
      `${mode},${blob},.quest`,
    ]);
    commit(repo.top);
    write(repo.root, ".quest/workspace.toml", "schemaVersion = 1\n");
    const [preview, real] = await answers(repo);
    expect(preview?.[0]).toBe(6);
    expect(preview?.[1]).toStartWith("git ignores .opum/tasks/");
    expect(real?.[0]).toBe(5);
    expect(real?.[1]).toContain("uncommitted changes");
  });

test("5,000 records: the spelling check takes less than two seconds", async () => {
  const files = { ...FILES };
  for (let at = 1; at <= 5000; at += 1)
    files[`.quest/tasks/T-${at}.json`] = TASK;
  const repo = repository(files);
  const entries = git(repo.top, ["ls-files", "-z"])
    .split("\0")
    .filter(Boolean)
    .map((path) => ({ mode: "100644", blob: "", path }));
  const timed = async (): Promise<string> => {
    const from = performance.now();
    const said = await migration
      .assertSameSpelling(repo.root, repo.root, entries)
      .then(
        () => "",
        (error: Error) => error.message,
      );
    expect(performance.now() - from).toBeLessThan(2000);
    return said;
  };
  expect(await timed()).toBe("");
  if (IGNORES_CASE !== true) return;
  // Every file differs: the worst case for the search.
  for (let at = 1; at <= 5000; at += 1)
    rename(repo, `.quest/tasks/T-${at}.json`, `.quest/tasks/t-${at}.json`);
  expect(await timed()).toContain("spell 5000 names differently");
}, 180_000);

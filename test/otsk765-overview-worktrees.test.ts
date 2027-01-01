import { expect, setDefaultTimeout, test } from "bun:test";
import {
  access,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCommand } from "./helpers/spawn.ts";

/** OTSK-765: `overview --worktrees`. */

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const HUMAN = ["--actor", "person-1", "--actor-kind", "human"] as const;
const WF1 = ".opum/tasks/tasks/WF-1.json";
const WF2 = ".opum/tasks/tasks/WF-2.json";

// Starting a program takes much longer on Windows than the default 5 s allow.
if (process.platform === "win32") setDefaultTimeout(60_000);

/** Git prints worktree paths with forward slashes on Windows; the expected
 * paths here come from `join`, which uses the platform's separator. */
const gitPath = (path: string) =>
  process.platform === "win32" ? path.replaceAll("\\", "/") : path;

function git(cwd: string, ...args: string[]) {
  const result = runCommand(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd },
  );
  expect({ args, exitCode: result.exitCode }).toEqual({ args, exitCode: 0 });
  return result.stdout;
}

function cli(cwd: string, ...args: string[]) {
  return runCommand([process.execPath, MAIN, ...args], { cwd });
}
const write = (cwd: string, ...args: string[]) =>
  expect(cli(cwd, ...args, ...HUMAN).exitCode).toBe(0);

function overview(cwd: string, base: string | null = "main") {
  const result = cli(
    cwd,
    "overview",
    "--worktrees",
    "--json",
    ...(base ? ["--base", base] : []),
  );
  expect(result.exitCode).toBe(0);
  return { ...JSON.parse(result.stdout).data, stderr: result.stderr };
}

/** A repository on `main` with one committed task. */
async function inRepository(
  body: (root: string, linked: (name: string) => string) => Promise<void>,
) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "otsk765-")));
  const root = join(base, "main");
  try {
    git(base, "init", "-q", "-b", "main", "main");
    expect(cli(root, "init", "--task-id-prefix", "WF").exitCode).toBe(0);
    write(root, "task", "create", "first");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    await body(root, (name) => {
      const path = join(base, name);
      git(root, "worktree", "add", "-q", "-b", name, path);
      return path;
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const retitle = async (tree: string, title: string, file = WF1) => {
  const record = JSON.parse(await readFile(join(tree, file), "utf8"));
  await writeFile(
    join(tree, file),
    `${JSON.stringify({ ...record, title })}\n`,
  );
};
const commit = (tree: string) => git(tree, "commit", "-qam", "change");
type Viewed = {
  id: string;
  differs: boolean;
  from?: { worktree: string; branch: string; uncommitted: boolean };
  record?: { title: string; path?: string };
  copies?: { record: { title: string } }[];
};
const task = (data: { tasks: Viewed[] }, id = "WF-1") =>
  data.tasks.find((item) => item.id === id) as Viewed;

test("AC1: tasks, questions and ideas of every worktree, uncommitted ones included, and nothing is written", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    write(tree, "task", "create", "new in a worktree");
    write(tree, "draft", "create", "an idea");
    write(
      tree,
      "question",
      "ask",
      "--title",
      "q",
      "--option",
      "A=y:d",
      "--option",
      "B=n:d",
      "--recommend",
      "A",
    );
    const index = join(root, ".git", "worktrees", "feature", "index");
    const porcelain = () =>
      git(tree, "--no-optional-locks", "status", "--porcelain");
    const status = porcelain();
    // A new time on a tracked file: a plain `git status` would now rewrite the index.
    await utimes(join(tree, WF1), new Date(), new Date(Date.now() + 60_000));
    const before = [await readFile(index), status];
    const data = overview(root);
    expect([await readFile(index), porcelain()]).toEqual(before);
    expect(task(data, "WF-2").from).toMatchObject({
      worktree: gitPath(tree),
      branch: "feature",
      uncommitted: true,
    });
    expect(task(data).from).toMatchObject({
      worktree: gitPath(root),
      branch: "main",
      uncommitted: false,
    });
    expect([data.drafts.length, data.questions.length]).toEqual([1, 1]);
    expect(data.coverage).toEqual({
      worktrees: { found: 2, read: 2 },
      records: 5,
      unread: [],
      history: "read",
    });
  }));

test("AC2: a change on one side wins; on both sides every copy is shown", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    await retitle(tree, "branch");
    expect(task(overview(root))).toMatchObject({
      differs: false,
      record: { title: "branch" },
    });
    await retitle(root, "main side");
    commit(root);
    const data = overview(root);
    expect(task(data).differs).toBe(true);
    expect(task(data).copies?.map((copy) => copy.record.title)).toEqual([
      "main side",
      "branch",
    ]);
    // Only main changed: what the branch still holds is older.
    git(tree, "checkout", "-q", "--", ".");
    expect(task(overview(root))).toMatchObject({
      differs: false,
      record: { title: "main side" },
    });
  }));

test("AC3: a leftover branch after a squash loses to main's later edit, also when the task moved", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    await retitle(tree, "squashed");
    commit(tree);
    await retitle(root, "squashed");
    commit(root);
    await retitle(root, "later");
    await mkdir(join(root, ".opum/tasks/completed"), { recursive: true });
    git(root, "mv", WF1, ".opum/tasks/completed/WF-1.json");
    commit(root);
    expect(task(overview(root))).toMatchObject({
      differs: false,
      record: { title: "later" },
    });
  }));

test("AC4: without a main branch copies that differ are all shown; origin/HEAD is the default", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    await retitle(root, "moved on");
    commit(root);
    const none = overview(root, null);
    expect(none.coverage.history).toBe("no-main");
    expect(task(none).differs).toBe(true);
    git(root, "update-ref", "refs/remotes/origin/main", "main");
    git(
      root,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );
    expect(task(overview(tree, null))).toMatchObject({
      differs: false,
      record: { title: "moved on" },
    });
    const bad = cli(root, "overview", "--worktrees", "--base", "nowhere");
    expect(bad.exitCode).not.toBe(0);
  }));

test("AC5: what can't be read is named, and the rest is shown", () =>
  inRepository(async (root, linked) => {
    const gone = linked("gone");
    const broken = linked("broken");
    await rm(gone, { recursive: true, force: true });
    await writeFile(join(broken, WF1), "{ not json");
    const data = overview(root);
    expect(data.coverage.worktrees).toEqual({ found: 3, read: 2 });
    expect(
      data.coverage.unread.map((item: { worktree: string; file?: string }) => [
        item.worktree,
        item.file,
      ]),
    ).toEqual([
      [gitPath(gone), undefined],
      [gitPath(broken), WF1],
    ]);
    expect(data.stderr).toContain("not read:");
    // The healthy copy is shown, but not as the same everywhere.
    expect(task(data)).toMatchObject({
      differs: true,
      copies: [{ record: { title: "first" } }],
    });
  }));

test("AC5: a broken task, idea or question in one worktree is named and never counts as the same", () =>
  inRepository(async (root, linked) => {
    write(root, "draft", "create", "an idea");
    write(
      root,
      "question",
      "ask",
      "--title",
      "q",
      "--option",
      "A=y:d",
      "--option",
      "B=n:d",
      "--recommend",
      "A",
    );
    git(root, "add", "-A");
    git(root, "commit", "-qm", "records");
    const tree = linked("feature");
    const files = git(tree, "ls-files", ".opum/tasks").split("\n");
    const of = (folder: string) =>
      files.find((file) => file.startsWith(`.opum/tasks/${folder}/`)) as string;
    const broken = [of("tasks"), of("questions"), of("drafts")];
    for (const file of broken) await writeFile(join(tree, file), "{ not json");
    const data = overview(root);
    expect(
      data.coverage.unread
        .map((item: { worktree: string; file: string; reason: string }) => [
          item.worktree,
          item.file,
          item.reason.length > 0,
        ])
        .sort(),
    ).toEqual(broken.map((file) => [gitPath(tree), file, true]).sort());
    for (const list of [data.tasks, data.questions, data.drafts]) {
      expect(list.map((item: Viewed) => item.differs)).toEqual([true]);
      expect(list[0].copies).toHaveLength(1);
    }
  }));

test("AC6: line endings Git converts don't make copies differ; .quest worktrees are read; a shallow clone says so", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    git(root, "config", "core.autocrlf", "true");
    const text = await readFile(join(tree, WF1), "utf8");
    await writeFile(join(tree, WF1), text.replaceAll(/\r?\n/g, "\r\n"));
    expect(task(overview(root)).differs).toBe(false);
    // Main moves on: the converted copy is still the old content, so it drops out.
    await retitle(root, "moved on");
    commit(root);
    expect(task(overview(root))).toMatchObject({
      differs: false,
      record: { title: "moved on" },
    });
    git(tree, "mv", ".opum/tasks", ".quest");
    const data = overview(root);
    expect(task(data).differs).toBe(false);
    expect(data.coverage.records).toBe(2);
    const shallow = `${root}-shallow`;
    git(root, "clone", "-q", "--depth", "1", pathToFileURL(root).href, shallow);
    expect(overview(shallow).coverage.history).toBe("shallow");
  }));

test("an archived task is read from archive/tasks, with its path", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    write(tree, "task", "archive", "WF-1");
    const data = overview(root);
    expect(task(data)).toMatchObject({
      differs: false,
      from: { worktree: gitPath(tree), uncommitted: true },
    });
    expect(task(data).record?.path).toBe(".opum/tasks/archive/tasks/WF-1.json");
  }));

test("a draft archived in one worktree wins there; archived on main the old copy drops out", () =>
  inRepository(async (root, linked) => {
    write(root, "draft", "create", "an idea");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "draft");
    const tree = linked("feature");
    write(tree, "draft", "archive", "D-1");
    const archived = overview(root);
    const shown = archived.drafts[0] as Viewed;
    expect(shown).toMatchObject({
      differs: false,
      from: { worktree: gitPath(tree), uncommitted: true },
    });
    expect(shown.record?.path).toBe(".opum/tasks/archive/drafts/D-1.json");
    // Main archives the same draft afterwards: what x still holds is older.
    git(tree, "checkout", "-q", "--", ".");
    write(root, "draft", "archive", "D-1");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "archived on main");
    const after = overview(root);
    expect(after.drafts[0] as Viewed).toMatchObject({
      differs: false,
      from: { worktree: gitPath(root), uncommitted: false },
    });
    expect((after.drafts[0] as Viewed).record?.path).toBe(
      ".opum/tasks/archive/drafts/D-1.json",
    );
  }));

test("a record main has removed drops out of every older worktree", () =>
  inRepository(async (root, linked) => {
    write(root, "draft", "create", "an idea");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "draft");
    const tree = linked("feature");
    // The older worktree still holds the draft main just promoted.
    expect(git(tree, "ls-files", ".opum/tasks/drafts")).toContain("D-1.json");
    write(root, "draft", "promote", "D-1");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "promoted");
    const data = overview(root);
    expect(data.drafts.map((item: Viewed) => item.id)).toEqual([]);
    expect(task(data, "WF-2").from).toMatchObject({
      worktree: gitPath(root),
    });
    // The same for a task main removed with `git rm`.
    git(root, "rm", "-q", WF1);
    git(root, "commit", "-qm", "removed");
    const after = overview(root);
    expect(
      after.tasks.find((item: Viewed) => item.id === "WF-1"),
    ).toBeUndefined();
  }));

test("records Git ignores are still seen as uncommitted", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    write(tree, "task", "create", "ignored");
    await writeFile(join(root, ".git", "info", "exclude"), ".opum/\n");
    const data = overview(root);
    expect(task(data, "WF-2")).toMatchObject({
      differs: false,
      from: { worktree: gitPath(tree), uncommitted: true },
    });
  }));

test.skipIf(process.platform === "win32" || (process.getuid?.() ?? -1) === 0)(
  "a record folder that can't be opened is named; its records don't count as read",
  () =>
    inRepository(async (root, linked) => {
      write(root, "task", "create", "second");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "second");
      const tree = linked("feature");
      await retitle(tree, "branch", WF2);
      await chmod(join(tree, ".opum/tasks/tasks"), 0o000);
      try {
        const data = overview(root);
        expect(data.coverage.unread).toContainEqual({
          worktree: gitPath(tree),
          file: ".opum/tasks/tasks",
          reason: "can't be opened",
        });
        expect(task(data, "WF-1")).toMatchObject({
          differs: true,
          copies: [{ record: { title: "first" } }],
        });
        expect(task(data, "WF-2")).toMatchObject({
          differs: true,
          copies: [{ record: { title: "second" } }],
        });
      } finally {
        await chmod(join(tree, ".opum/tasks/tasks"), 0o755);
      }
    }),
);

test.skipIf(process.platform === "win32" || (process.getuid?.() ?? -1) === 0)(
  "one unreadable record file names only that file",
  () =>
    inRepository(async (root, linked) => {
      write(root, "task", "create", "second");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "second");
      const tree = linked("feature");
      await retitle(tree, "branch", WF2);
      await chmod(join(tree, WF1), 0o000);
      try {
        const data = overview(root);
        expect(task(data, "WF-2")).toMatchObject({
          differs: false,
          record: { title: "branch" },
          from: { worktree: gitPath(tree) },
        });
        expect(task(data, "WF-1")).toMatchObject({ differs: true });
        expect(
          data.coverage.unread.map(
            (item: { worktree: string; file: string }) => [
              item.worktree,
              item.file,
            ],
          ),
        ).toEqual([[gitPath(tree), WF1]]);
      } finally {
        await chmod(join(tree, WF1), 0o644);
      }
    }),
);

test("a worktree whose .git file is gone counts as unread", () =>
  inRepository(async (root) => {
    const nested = join(root, "wts", "n");
    git(root, "worktree", "add", "-q", "--detach", nested);
    await rm(join(nested, ".git"));
    await retitle(nested, "nested change");
    const data = overview(root);
    expect(data.coverage.worktrees).toEqual({ found: 2, read: 1 });
    expect(data.coverage.unread).toEqual([
      { worktree: gitPath(nested), reason: "the folder can't be opened" },
    ]);
  }));

test("more changed tasks do not mean more Git processes", () =>
  inRepository(async (root, linked) => {
    const record = await readFile(join(root, WF1), "utf8");
    for (let number = 2; number <= 60; number++)
      await writeFile(
        join(root, `.opum/tasks/tasks/WF-${number}.json`),
        record.replaceAll('"WF-1"', `"WF-${number}"`),
      );
    git(root, "add", "-A");
    git(root, "commit", "-qm", "many");
    const tree = linked("feature");
    const count = async (changed: number) => {
      for (let number = 1; number <= changed; number++)
        await retitle(
          tree,
          `branch ${number}`,
          `.opum/tasks/tasks/WF-${number}.json`,
        );
      const trace = join(tree, "..", `trace-${changed}`);
      const result = runCommand(
        [
          process.execPath,
          MAIN,
          "overview",
          "--worktrees",
          "--json",
          "--base",
          "main",
        ],
        {
          cwd: root,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            GIT_TRACE: trace,
          },
        },
      );
      expect(result.exitCode).toBe(0);
      return (await readFile(trace, "utf8"))
        .split("\n")
        .filter((line) => line.includes("trace: built-in: git")).length;
    };
    const few = await count(10);
    const many = await count(50);
    expect(many).toBe(few);
  }));

test("core.fsmonitor's hook is never run by the view", () =>
  inRepository(async (root) => {
    const marker = join(root, "..", "fsmonitor-ran");
    const script = join(root, "..", "fsmon.sh");
    await writeFile(script, `#!/bin/sh\necho ran >> "${gitPath(marker)}"\n`);
    await chmod(script, 0o755);
    git(root, "config", "core.fsmonitor", gitPath(script));
    // The control: a plain `git status` runs the script and leaves the marker.
    runCommand(["git", "status", "--porcelain"], { cwd: root });
    await access(marker);
    await rm(marker);
    const data = overview(root);
    let missing = true;
    try {
      await access(marker);
      missing = false;
    } catch {
      // Absent, as it must be.
    }
    expect(missing).toBe(true);
    expect(task(data).from).toMatchObject({ worktree: gitPath(root) });
  }));

/**
 * The control: Git itself runs the filter here. It only does so when it has to
 * read a file's content, so the unchanged record gets a new time before Git
 * and again before the program: both start from the same state.
 */
async function gitRunsTheFilter(
  root: string,
  marker: string,
  env: Record<string, string> = {},
) {
  const time = (seconds: number) => utimes(join(root, WF1), seconds, seconds);
  await time(1_700_000_000);
  runCommand(["git", "--no-optional-locks", "status", "--porcelain"], {
    cwd: root,
    env: { ...process.env, ...env } as Record<string, string>,
  });
  expect(await readFile(marker, "utf8")).toContain("ran");
  await rm(marker);
  await time(1_700_000_100);
}

test("a project's clean filter is never run by the view", () =>
  inRepository(async (root, linked) => {
    const marker = join(root, "..", "filter-ran");
    const script = join(root, "..", "clean.sh");
    await writeFile(
      script,
      `#!/bin/sh\necho ran >> "${gitPath(marker)}"\ncat\n`,
    );
    await chmod(script, 0o755);
    git(root, "config", "filter.t.clean", `sh ${gitPath(script)}`);
    git(root, "config", "filter.t.process", `sh ${gitPath(script)}`);
    git(root, "config", "filter.t.required", "true");
    const tree = linked("feature");
    for (const folder of [root, tree])
      await writeFile(
        join(folder, ".gitattributes"),
        ".opum/tasks/tasks/*.json filter=t\n",
      );
    await retitle(tree, "branch");
    await gitRunsTheFilter(root, marker);
    const data = overview(root);
    let missing = true;
    try {
      await access(marker);
      missing = false;
    } catch {
      // Absent, as it must be.
    }
    expect(missing).toBe(true);
    expect(task(data)).toMatchObject({
      differs: false,
      record: { title: "branch" },
    });
  }));

test("a project's clean filter is never run when GIT_CONFIG names another file", () =>
  inRepository(async (root, linked) => {
    const marker = join(root, "..", "filter-ran-git-config");
    const script = join(root, "..", "clean-git-config.sh");
    await writeFile(
      script,
      `#!/bin/sh\necho ran >> "${gitPath(marker)}"\ncat\n`,
    );
    await chmod(script, 0o755);
    git(root, "config", "filter.t.clean", `sh ${gitPath(script)}`);
    git(root, "config", "filter.t.required", "true");
    const tree = linked("feature");
    for (const folder of [root, tree])
      await writeFile(
        join(folder, ".gitattributes"),
        ".opum/tasks/tasks/*.json filter=t\n",
      );
    await retitle(tree, "branch");
    const other = join(root, "..", "other.gitconfig");
    await writeFile(other, "");
    await gitRunsTheFilter(root, marker, { GIT_CONFIG: other });
    const result = runCommand(
      [
        process.execPath,
        MAIN,
        "overview",
        "--worktrees",
        "--json",
        "--base",
        "main",
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          GIT_CONFIG: other,
        },
      },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(task(JSON.parse(result.stdout).data)).toMatchObject({
      differs: false,
      record: { title: "branch" },
    });
    let missing = true;
    try {
      await access(marker);
      missing = false;
    } catch {
      // Absent, as it must be.
    }
    expect(missing).toBe(true);
  }));

test("a .quest folder beside .opum/tasks is named, not read", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    await cp(join(tree, ".opum/tasks"), join(tree, ".quest"), {
      recursive: true,
    });
    await retitle(tree, "legacy side", ".quest/tasks/WF-1.json");
    const data = overview(root);
    expect(task(data)).toMatchObject({
      differs: false,
      record: { title: "first" },
    });
    expect(data.coverage.unread).toEqual([
      {
        worktree: gitPath(tree),
        file: ".quest",
        reason: ".opum/tasks exists beside it and is read instead",
      },
    ]);
  }));

test("a record caught in a merge conflict is named and never the whole answer", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    await retitle(tree, "branch");
    commit(tree);
    await retitle(root, "main side");
    commit(root);
    const merged = runCommand(
      [
        "git",
        "-C",
        tree,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "merge",
        "main",
      ],
      {},
    );
    expect(merged.exitCode).toBe(1);
    const data = overview(root);
    expect(task(data)).toMatchObject({
      differs: true,
      copies: [{ record: { title: "main side" } }],
    });
    expect(
      data.coverage.unread.map((item: { worktree: string; file: string }) => [
        item.worktree,
        item.file,
      ]),
    ).toContainEqual([gitPath(tree), WF1]);
  }));

test("a login in a field no record has is in no output", () =>
  inRepository(async (root, linked) => {
    const tree = linked("feature");
    const record = JSON.parse(
      await readFile(join(tree, WF1), "utf8"),
    ) as Record<string, unknown>;
    await writeFile(
      join(tree, WF1),
      `${JSON.stringify({
        ...record,
        extraField: "https://kate.banks:secret@example.com/x",
      })}\n`,
    );
    const result = cli(
      root,
      "overview",
      "--worktrees",
      "--json",
      "--base",
      "main",
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain("kate.banks");
    expect(result.stderr).not.toContain("kate.banks");
  }));

test("a version only a merge commit on main carried counts as older", () =>
  inRepository(async (root, linked) => {
    const topic1 = linked("topic1");
    await retitle(topic1, "topic one");
    commit(topic1);
    await retitle(root, "main side");
    commit(root);
    /** A valid record with this title, read from a worktree that has one. */
    const as = async (tree: string, title: string) => {
      const record = JSON.parse(
        await readFile(join(tree, WF1), "utf8"),
      ) as Record<string, unknown>;
      return `${JSON.stringify({ ...record, title })}\n`;
    };
    // First merge on main, resolved to content no commit holds.
    const first = runCommand(
      [
        "git",
        "-C",
        root,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "merge",
        "topic1",
      ],
      {},
    );
    expect(first.exitCode).toBe(1);
    await writeFile(join(root, WF1), await as(topic1, "resolved one"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "merge one");
    const mid = git(root, "rev-parse", "HEAD").trim();
    // Second merge on main, also resolved to fresh content: its per-parent
    // diff is the only place the first resolution's content is visible.
    const topic2 = join(
      root,
      "..",
      `topic2-${Math.random().toString(36).slice(2)}`,
    );
    git(root, "worktree", "add", "-q", "-b", "topic2", topic2, "HEAD~1");
    await retitle(topic2, "topic two");
    commit(topic2);
    const second = runCommand(
      [
        "git",
        "-C",
        root,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "merge",
        "topic2",
      ],
      {},
    );
    expect(second.exitCode).toBe(1);
    await writeFile(join(root, WF1), await as(topic1, "resolved two"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "merge two");
    // A worktree at the first merge commit holds "resolved one".
    const leftover = join(
      root,
      "..",
      `leftover-${Math.random().toString(36).slice(2)}`,
    );
    git(root, "worktree", "add", "-q", "--detach", leftover, mid);
    const data = overview(root);
    expect(task(data)).toMatchObject({
      differs: false,
      record: { title: "resolved two" },
      from: { worktree: gitPath(root) },
    });
  }));

// The limit of the Spec. Elsewhere than on a quiet machine it measures load.
test.skipIf(!process.env.OPUM_TASKS_SCALE)(
  "AC7: 30 worktrees with 1,000 records each take under 3 s",
  () =>
    inRepository(async (root, linked) => {
      const record = await readFile(join(root, WF1), "utf8");
      for (let number = 2; number <= 1000; number++)
        await writeFile(
          join(root, `.opum/tasks/tasks/WF-${number}.json`),
          record.replaceAll('"WF-1"', `"WF-${number}"`),
        );
      git(root, "add", "-A");
      git(root, "commit", "-qm", "thousand");
      for (let number = 1; number < 30; number++)
        await retitle(linked(`w${number}`), `branch ${number}`);
      const start = performance.now();
      const data = overview(root);
      const took = performance.now() - start;
      console.log(`30 x 1,000: ${Math.round(took)} ms`);
      expect(data.coverage.records).toBe(30_000);
      expect(took).toBeLessThan(3000);
    }),
  240_000,
);

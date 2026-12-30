import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BacklogImportService,
  BacklogMigrationRefusedError,
} from "../src/application/migration/backlog-public.ts";
import { runQuest } from "../src/cli/main.ts";
import type { GitPort } from "../src/ports/git.ts";
import type {
  BacklogImportRecord,
  BacklogImportSource,
  MigrationTransactionRepository,
} from "../src/ports/backlog-import.ts";
import type { PlanningRepository } from "../src/ports/planning.ts";
import { runCommand } from "./helpers/spawn.ts";

/**
 * OTSK-773: every message that names several record ids names them in the one
 * order of ids, from `src/domain/id-order.ts`. Each case here reads records in
 * an order the rule disagrees with, so a repair that only sorts changes the
 * outcome and one that does not fails the test.
 */

setDefaultTimeout(60_000);

const ACTOR = ["--actor", "t", "--actor-kind", "human"] as const;
/** One, two and three digit ids, in the one order of ids. */
const BY_RULE = ["T-2", "T-3", "T-10", "T-20", "T-30", "T-100"] as const;
const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;

const roots: string[] = [];
const previousStore = process.env.OPUM_TASKS_TASK_STORE;
const previousDirectory = process.cwd();
afterEach(() => {
  process.chdir(previousDirectory);
  if (previousStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = previousStore;
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function temporary(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "otsk773-")));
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

const commit = (root: string) => git(root, ["commit", "-q", "-m", "c"]);

/** A task record the store reads, in the shape the store writes. */
function taskRecord(id: string): Record<string, unknown> {
  return {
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
  };
}

/** A Git repository whose first commit holds `.quest/tasks/<id>.json` for
 * `T-1` and every id of {@link BY_RULE}; Git lists them by file name, the
 * order the rule disagrees with. */
function legacy(): string {
  const root = temporary();
  git(root, ["init", "-q", "-b", "work"]);
  for (const id of ["T-1", ...BY_RULE]) {
    const path = join(root, ".quest", "tasks", `${id}.json`);
    mkdirSync(join(root, ".quest", "tasks"), { recursive: true });
    writeFileSync(path, `${JSON.stringify(taskRecord(id))}\n`);
  }
  git(root, ["add", "-A"]);
  commit(root);
  return root;
}

/** The move to `.opum/tasks/` in a commit that leaves the six records of
 * {@link BY_RULE} out. On the disk they stay when `keep`, which `git rm`
 * says by whether it takes the files with it. */
function movedOut(keep: boolean): string {
  const root = legacy();
  mkdirSync(join(root, ".opum"));
  renameSync(join(root, ".quest"), join(root, ".opum", "tasks"));
  git(root, ["add", "-A"]);
  for (const id of BY_RULE)
    git(root, [
      "rm",
      "-q",
      ...(keep ? (["--cached"] as const) : (["-f"] as const)),
      "--",
      `.opum/tasks/tasks/${id}.json`,
    ]);
  commit(root);
  return root;
}

interface Issue {
  readonly code: string;
  readonly taskId?: string;
  readonly hint: string;
}

async function doctor(root: string): Promise<{
  readonly healthy: boolean;
  readonly issues: Issue[];
}> {
  process.env.OPUM_TASKS_TASK_STORE = root;
  process.chdir(root);
  const result = await runQuest(["doctor", "--json"], false, false);
  expect(result.exitCode, result.stderr).toBe(0);
  return JSON.parse(result.stdout).data;
}

test("doctor: records the move left out of Git are named by the rule, in the issues and the hint", async () => {
  const report = await doctor(movedOut(true));
  expect(report.healthy).toBe(false);
  expect(report.issues.map((issue) => [issue.code, issue.taskId])).toEqual(
    BY_RULE.map((id) => ["task_record_not_in_git", id]),
  );
  const hint = report.issues[0]?.hint ?? "";
  expect(hint).toContain(
    "on this disk but not in Git: T-2, T-3, T-10, T-20, T-30, and 1 more. A clone will not have them.",
  );
});

test("doctor: records the move lost altogether are named by the rule, and the hint shows the first one", async () => {
  const report = await doctor(movedOut(false));
  expect(report.healthy).toBe(false);
  expect(report.issues.map((issue) => [issue.code, issue.taskId])).toEqual(
    BY_RULE.map((id) => ["task_record_lost_in_migration", id]),
  );
  const hint = report.issues[0]?.hint ?? "";
  expect(hint).toContain(
    "neither in Git nor on this disk: T-2, T-3, T-10, T-20, T-30, and 1 more.",
  );
  // The example command shows the first record by the rule.
  expect(hint).toContain(".quest/tasks/T-2.json");
});

test("doctor: misspelled records are named by the rule", async () => {
  const root = legacy();
  mkdirSync(join(root, ".opum"));
  renameSync(join(root, ".quest"), join(root, ".opum", "tasks"));
  git(root, ["add", "-A"]);
  commit(root);
  git(root, ["rm", "-r", "-q", "--cached", "--", ".opum/tasks/tasks"]);
  renameSync(
    join(root, ".opum", "tasks", "tasks"),
    join(root, ".opum", "tasks", "Tasks"),
  );
  git(root, ["add", "-A"]);
  commit(root);
  const report = await doctor(root);
  expect(report.healthy).toBe(false);
  expect(report.issues.map((issue) => [issue.code, issue.taskId])).toEqual(
    ["T-1", ...BY_RULE].map((id) => ["task_record_misspelled", id]),
  );
  expect(report.issues[0]?.hint).toContain(
    "in Git under a name that differs in upper/lower case from the one before the move: T-1, T-2, T-3, T-10, T-20, and 2 more.",
  );
});

test("a name claimed by two tasks: `task list --ready` and `doctor` name the same tasks in the same order", async () => {
  const root = temporary();
  process.env.OPUM_TASKS_TASK_STORE = root;
  const run = (argv: readonly string[]) => runQuest([...argv, "--json"], false);
  // T-10 first, then T-2: the store reads by file name, which puts T-10 first.
  for (const id of ["T-10", "T-2"]) {
    const created = await run([
      "task",
      "create",
      `Task ${id}`,
      "--id",
      id,
      ...ACTOR,
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
    const path = join(root, ".opum", "tasks", "tasks", `${id}.json`);
    const record = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      unknown
    >;
    record.aliases = ["old-1"];
    writeFileSync(path, `${JSON.stringify(record)}\n`);
  }

  const ready = await run(["task", "list", "--ready"]);
  expect(ready.exitCode).toBe(6);
  const error = JSON.parse(ready.stderr) as {
    message: string;
    hint: string;
    input: {
      key: string;
      alias: string;
      taskIds: string[];
      kind: string;
      aliasOwnerId: string;
      claims: { taskId: string; value: string; source: string }[];
    };
  };
  expect(error.message).toBe("dependency_target_ambiguous");
  expect(error.input).toMatchObject({
    key: "old-1",
    alias: "old-1",
    taskIds: ["T-2", "T-10"],
    kind: "alias",
    aliasOwnerId: "T-10",
    claims: [
      { taskId: "T-2", value: "old-1", source: "alias" },
      { taskId: "T-10", value: "old-1", source: "alias" },
    ],
  });
  expect(error.hint).toContain('T-2 (alias "old-1") and T-10 (alias "old-1")');
  expect(error.hint).toContain('task edit T-10 --remove-alias "old-1"');

  // `doctor` names the same pair in the same order, on the same task.
  const report = await run(["doctor"]);
  expect(report.exitCode, report.stderr).toBe(0);
  const { issues } = JSON.parse(report.stdout).data as {
    issues: { code: string; id: string; ids?: string[] }[];
  };
  const ambiguous = issues.filter(
    (issue) => issue.code === "dependency_target_ambiguous",
  );
  expect(ambiguous).toHaveLength(1);
  expect(ambiguous[0]).toMatchObject({ id: "T-10", ids: ["T-2", "T-10"] });
});

test("check --continuity lists the missing ids by the rule, in the message and in the data", async () => {
  const root = temporary();
  const run = (argv: readonly string[]) =>
    runCommand([process.execPath, MAIN, ...argv], { cwd: root });
  const gitAt = (args: readonly string[]) =>
    runCommand(["git", ...args], { cwd: root });
  expect(gitAt(["init", "-q"]).exitCode).toBe(0);
  expect(gitAt(["config", "user.email", "t@example.com"]).exitCode).toBe(0);
  expect(gitAt(["config", "user.name", "t"]).exitCode).toBe(0);
  expect(run(["init"]).exitCode).toBe(0);
  for (const id of ["T-20", "T-2", "T-10"]) {
    const created = run([
      "task",
      "create",
      `Task ${id}`,
      "--id",
      id,
      ...ACTOR,
      "--json",
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
  }
  expect(gitAt(["add", "-A", ".opum/tasks/"]).exitCode).toBe(0);
  expect(gitAt(["commit", "-qm", "base"]).exitCode).toBe(0);
  const base = gitAt(["rev-parse", "HEAD"]).stdout.trim();
  for (const id of ["T-2", "T-10", "T-20"])
    rmSync(join(root, ".opum", "tasks", "tasks", `${id}.json`));
  expect(gitAt(["add", "-A", ".opum/tasks/"]).exitCode).toBe(0);
  expect(gitAt(["commit", "-qm", "drop"]).exitCode).toBe(0);

  const checked = run(["check", "--continuity", "--base", base, "--json"]);
  expect(checked.exitCode).toBe(6);
  const diagnostic = JSON.parse(checked.stderr) as {
    message: string;
    input: { missing: string[] };
  };
  expect(diagnostic.input.missing).toEqual(["T-2", "T-10", "T-20"]);
  expect(diagnostic.message).toContain(
    "resolve to no task record: T-2, T-10, T-20.",
  );
});

/** One id family's worth of a Backlog source, in the order of file names,
 * which the rule disagrees with. */
function backlogSource(
  ids: readonly string[],
  parentOf: Readonly<Record<string, string>> = {},
): string {
  const root = temporary();
  for (const id of ids) {
    const dir = join(root, "backlog", "tasks");
    mkdirSync(dir, { recursive: true });
    const parentLine = parentOf[id] ? `\nparent_task_id: ${parentOf[id]}` : "";
    writeFileSync(
      join(dir, `${id}.md`),
      `---\nid: ${id}\ntitle: Task ${id}\nstatus: To Do${parentLine}\n---\n\nBody.\n`,
    );
  }
  return root;
}

function quest(store: string, argv: readonly string[]) {
  return runCommand([process.execPath, MAIN, ...argv], {
    cwd: store,
    env: { ...process.env, OPUM_TASKS_TASK_STORE: store },
  });
}

test("migration backlog preview keeps its ids: the refusal names the collisions by the rule", async () => {
  const store = temporary();
  const source = backlogSource(["BACK-1", "BACK-10", "BACK-2"]);
  for (const id of ["BACK-1", "BACK-2", "BACK-10"]) {
    const created = quest(store, [
      "task",
      "create",
      `Seeded ${id}`,
      "--id",
      id,
      ...ACTOR,
      "--json",
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
  }
  const preview = quest(store, [
    "migration",
    "backlog",
    "preview",
    "--source",
    source,
    "--preserve-source-ids",
    "--source-family",
    "BACK",
    "--json",
  ]);
  expect(preview.exitCode).not.toBe(0);
  const envelope = JSON.parse(preview.stderr) as {
    error_type: string;
    input: { collisions: { candidate: string }[] };
  };
  expect(envelope.error_type).toBe("conflict");
  expect(envelope.input.collisions.map((c) => c.candidate)).toEqual([
    "BACK-1",
    "BACK-2",
    "BACK-10",
  ]);
});

test("migration backlog preview with new ids: the refusal names the collisions by the rule", async () => {
  const store = temporary();
  const source = backlogSource(["BACK-1", "BACK-10", "BACK-2"]);
  // The names are taken as other names of existing tasks, in an order that is
  // neither the rule's nor the text's.
  for (const [id, name] of [
    ["T-1", "BACK-10"],
    ["T-2", "BACK-1"],
    ["T-3", "BACK-2"],
  ] as const) {
    const created = quest(store, [
      "task",
      "create",
      `Seeded ${id}`,
      "--id",
      id,
      "--alias",
      name,
      ...ACTOR,
      "--json",
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
  }
  const preview = quest(store, [
    "migration",
    "backlog",
    "preview",
    "--source",
    source,
    "--json",
  ]);
  expect(preview.exitCode).toBe(5);
  const { input } = JSON.parse(preview.stderr) as {
    input: { collisions: Record<string, unknown>[] };
  };
  expect(input.collisions.map((entry) => entry.candidate)).toEqual([
    "BACK-1",
    "BACK-2",
    "BACK-10",
  ]);
  // Each entry still names the task that holds the name.
  expect(
    input.collisions.map(
      (entry) => JSON.stringify(entry).match(/"T-\d+"/)?.[0],
    ),
  ).toEqual(['"T-2"', '"T-3"', '"T-1"']);
});

test("migration backlog preview keeps its ids: the refusal names the unpreservable records by the rule", async () => {
  // Records no command accepts as ids, so they are unpreservable as they
  // stand; the snapshot hands them over in an order the rule disagrees with.
  const service = previewService([
    importRecord("BACK-2x"),
    importRecord("BACK-10x"),
    importRecord("BACK-1x"),
  ]);
  let caught: BacklogMigrationRefusedError | undefined;
  try {
    await service.preview({ family: "BACK" });
  } catch (error) {
    if (!(error instanceof BacklogMigrationRefusedError)) throw error;
    caught = error;
  }
  expect(caught).toBeDefined();
  expect(caught?.details.collisions).toEqual([]);
  expect(
    caught?.details.unpreservable.map((entry) => entry.sourceIdentifier),
  ).toEqual(["BACK-10x", "BACK-1x", "BACK-2x"]);
  expect(caught?.details.unpreservable.map((entry) => entry.reason)).toEqual([
    "malformed_source_id",
    "malformed_source_id",
    "malformed_source_id",
  ]);
});

/** One Backlog import record with fixed bytes, so a preview over it has one
 * fixed digest wherever the test runs. */
function importRecord(id: string): BacklogImportRecord {
  return {
    sourceFolder: "tasks",
    sourceIdentifier: id,
    sourcePath: `backlog/tasks/${id}.md`,
    contentFingerprint: `fixed-${id}`,
    aliases: [`backlog:otsk773-fixed:tasks:${id}`, id],
    rawMarkdown: `---\nid: ${id}\ntitle: Task ${id}\nstatus: To Do\n---\n\nBody.\n`,
    git: {},
    title: `Task ${id}`,
    status: "To Do",
    assignees: [],
    labels: [],
    dependencies: [],
    acceptanceCriteria: [],
    definitionOfDone: [],
    comments: [],
    references: [],
    documentation: [],
    modifiedFiles: [],
  };
}

class EmptyRepository implements MigrationTransactionRepository {
  async readAll() {
    return { revision: "r-1", taskRecords: [] };
  }

  async write() {
    return { kind: "success", revision: "r-1" } as const;
  }

  async writeLifecycle() {
    return { kind: "success", revision: "r-1" } as const;
  }

  async applyTransaction() {
    return {
      kind: "success",
      revision: "r-1",
      operationId: "op",
      taskIds: [],
      removedTaskIds: [],
      milestoneIds: [],
    } as const;
  }
}

/** The preserve preview over a fixed snapshot in the given order, with no
 * destination records and nothing minted, so no path or Git state reaches
 * the outcome. */
function previewService(records: readonly BacklogImportRecord[]) {
  const source: BacklogImportSource = {
    async readSnapshot() {
      return {
        fingerprint: "otsk773-fixed-source-fingerprint",
        records,
        crossFolderDuplicateIds: [],
      };
    },
  };
  return new BacklogImportService(
    "",
    source,
    new EmptyRepository(),
    {} as PlanningRepository,
    "T",
    {
      git: {} as GitPort,
      worktreeRoot: "",
      commonDirectory: async () => null,
      idsOnOtherRefs: async () => [],
      releaseIds: async () => false,
    },
  );
}

test("the digest of a preview with one, two and three digit ids stays what it was before the repair", async () => {
  const service = previewService([
    // In the order of file names, which the rule disagrees with; the digest
    // covers `mappings` and `excluded`, which keep that order.
    importRecord("BACK-10"),
    importRecord("BACK-2"),
    importRecord("BACK-1"),
    importRecord("ODOC-1"),
  ]);
  const preview = await service.preview({ family: "BACK" });
  expect(preview.digest).toBe(
    "65234a5602003ad2397469aa749a5369639b003e32df55d067af7567c538b4b1",
  );
  expect(preview.mappings.map((mapping) => mapping.sourceIdentifier)).toEqual([
    "BACK-10",
    "BACK-2",
    "BACK-1",
  ]);
  expect(preview.excluded).toEqual([
    { sourceIdentifier: "ODOC-1", family: "ODOC" },
  ]);
});

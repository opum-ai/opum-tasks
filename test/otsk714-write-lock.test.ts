import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  realpath,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPlanningRepository } from "../src/adapters/planning/local-planning-repository.ts";
import { LocalTaskRepository } from "../src/application/tasks/local-task-repository.ts";
import { askQuestion } from "../src/domain/questions/questions.ts";
import { createTask } from "../src/domain/tasks/tasks.ts";
import {
  acquireWriteLock,
  WriteLockHeldError,
  writeLockHeldHint,
} from "../src/ports/write-lock.ts";

/**
 * OTSK-714: an interrupted write leaves no lock, and a held lock names itself.
 *
 * Real CLI processes against a workspace of ~600 records in each store
 * (tasks, questions, planning). A shot only counts when the test observed the
 * lock folder immediately before sending the signal; a run that never caught
 * the lock fails rather than passing vacuously.
 */

const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;
const ACTOR = ["--actor", "t", "--actor-kind", "human"] as const;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const POSIX = process.platform !== "win32";
const ENV = { ...process.env, OPUM_TASKS_AGENT_PLUGINS: "off" };

let seq = 0;
function nextSeq(): number {
  seq += 1;
  return seq;
}

let workspacePromise: Promise<string> | undefined;

async function makeWorkspace(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk714-")));
  for (const args of [
    ["git", "init", "-q"],
    ["git", "config", "user.email", "test@example.invalid"],
    ["git", "config", "user.name", "test"],
  ]) {
    const init = Bun.spawnSync(args, {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (init.exitCode !== 0)
      throw new Error(`setup failed: ${args.join(" ")}: ${init.stderr}`);
  }
  const initialized = await runQuest(root, ["init", "--name", "x", "--json"]);
  if (initialized.exitCode !== 0)
    throw new Error(`init failed: ${initialized.stderr}`);
  const tasksDirectory = join(root, ".opum/tasks/tasks");
  const questionsDirectory = join(root, ".opum/tasks/questions");
  await mkdir(tasksDirectory, { recursive: true });
  await mkdir(questionsDirectory, { recursive: true });
  const taskBase = createTask("T-1", { title: "seed" });
  await Promise.all(
    Array.from({ length: 600 }, (_, index) =>
      writeFile(
        join(tasksDirectory, `T-${index + 1}.json`),
        `${JSON.stringify({ ...taskBase, id: `T-${index + 1}` })}\n`,
      ),
    ),
  );
  const questionBase = askQuestion("Q-1", {
    title: "seed",
    options: [
      { key: "A", label: "Yes", description: "yes" },
      { key: "B", label: "No", description: "no" },
    ],
    recommended: "A",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  await Promise.all(
    Array.from({ length: 600 }, (_, index) =>
      writeFile(
        join(questionsDirectory, `Q-${index + 1}.json`),
        `${JSON.stringify({ ...questionBase, id: `Q-${index + 1}` })}\n`,
      ),
    ),
  );
  const decisions = Array.from({ length: 600 }, (_, index) => ({
    id: `DEC-${index + 1}`,
    title: `seed ${index + 1}`,
    outcome: "kept",
    status: "accepted",
  }));
  await writeFile(
    join(root, ".opum/tasks/planning.json"),
    `${JSON.stringify({
      milestones: [
        { id: "M-1", title: "seed milestone", status: "open", taskIds: [] },
      ],
      decisions,
    })}\n`,
  );
  const commit = Bun.spawnSync(["git", "add", "-A", ".opum/tasks"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (commit.exitCode !== 0)
    throw new Error(`git add failed: ${commit.stderr}`);
  const committed = Bun.spawnSync(["git", "commit", "-qm", "seed"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (committed.exitCode !== 0)
    throw new Error(`git commit failed: ${committed.stderr}`);
  return root;
}

function sharedWorkspace(): Promise<string> {
  workspacePromise ??= makeWorkspace();
  return workspacePromise;
}

afterAll(async () => {
  if (workspacePromise !== undefined) {
    const root = await workspacePromise.catch(() => undefined);
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  }
});

interface RunResult {
  readonly exitCode: number;
  readonly signalCode: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function runQuest(
  workspace: string,
  args: readonly string[],
): Promise<RunResult> {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: workspace,
    stdout: "pipe",
    stderr: "pipe",
    env: ENV,
  });
  const exitCode = await child.exited;
  return {
    exitCode,
    signalCode: child.signalCode,
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
  };
}

function spawnQuest(workspace: string, args: readonly string[]) {
  return Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: workspace,
    stdout: "pipe",
    stderr: "pipe",
    env: ENV,
  });
}

async function collectTmpFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (path: string): Promise<void> => {
    const entries = await readdir(path, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith(".lock")) continue;
        await walk(child);
      } else if (entry.name.endsWith(".tmp")) {
        found.push(child);
      }
    }
  };
  await walk(directory);
  return found;
}

async function parseEveryRecord(directory: string): Promise<number> {
  let count = 0;
  const walk = async (path: string): Promise<void> => {
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".write.lock") continue;
        await walk(child);
      } else if (entry.name.endsWith(".json")) {
        JSON.parse(await readFile(child, "utf8"));
        count += 1;
      }
    }
  };
  await walk(directory);
  return count;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Watches the lock folder in short tight-spin slices (so short planning-lock
 * windows are not missed) and yields between slices so Bun can reap a child
 * that exited before the lock was observed. Sends the signal only when the
 * lock exists at that instant.
 */
async function signalWhenLockExists(
  child: ReturnType<typeof spawnQuest>,
  lockPath: string,
  signal: (typeof SIGNALS)[number] | "SIGKILL" | "SIGSTOP",
): Promise<"signaled" | "miss"> {
  const deadline = performance.now() + 8_000;
  while (performance.now() < deadline) {
    const sliceEnd = Math.min(deadline, performance.now() + 50);
    while (performance.now() < sliceEnd) {
      if (existsSync(lockPath)) {
        try {
          process.kill(child.pid, signal);
          return "signaled";
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return "miss";
          throw error;
        }
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) return "miss";
    await Bun.sleep(0);
  }
  return "miss";
}

const TASK_LOCK = ".opum/tasks/tasks/.write.lock";
const PLANNING_LOCK = ".opum/tasks/planning.json.lock";
const QUESTION_LOCK = ".opum/tasks/questions/.write.lock";

type Operation =
  | "task create"
  | "task edit"
  | "planning write"
  | "question write";

function commandFor(operation: Operation, n: number): readonly string[] {
  switch (operation) {
    case "task create":
      return ["task", "create", `created ${n}`, ...ACTOR, "--json"];
    case "task edit":
      return [
        "task",
        "edit",
        "T-5",
        "--title",
        `edited ${n}`,
        ...ACTOR,
        "--json",
      ];
    case "planning write":
      return [
        "milestone",
        "create",
        `milestone ${n}`,
        "--id",
        `M-${n + 1000}`,
        ...ACTOR,
        "--json",
      ];
    case "question write":
      return [
        "question",
        "ask",
        "--title",
        `question ${n}`,
        "--id",
        `Q-${n + 2000}`,
        "--option",
        "A=Yes:yes",
        "--option",
        "B=No:no",
        "--recommend",
        "A",
        ...ACTOR,
        "--json",
      ];
  }
}

function lockFor(operation: Operation, workspace: string): string {
  switch (operation) {
    case "task create":
    case "task edit":
      return join(workspace, TASK_LOCK);
    case "planning write":
      return join(workspace, PLANNING_LOCK);
    case "question write":
      return join(workspace, QUESTION_LOCK);
  }
}

test.skipIf(!POSIX)(
  "SIGINT, SIGTERM and SIGHUP during task, planning and question writes finish the write, release the lock and end by the signal",
  async () => {
    const workspace = await sharedWorkspace();
    const operations: readonly Operation[] = [
      "task create",
      "task edit",
      "planning write",
      "question write",
    ];
    // A shot can land after the handlers are removed, and the command then
    // exits 0. That is rare; many of them mean signals are being lost.
    let exitedCleanly = 0;
    for (const signal of SIGNALS) {
      for (const operation of operations) {
        const lockPath = lockFor(operation, workspace);
        expect(
          existsSync(lockPath),
          `${signal} ${operation} starts clean`,
        ).toBe(false);
        let hit = false;
        for (let attempt = 0; attempt < 8 && !hit; attempt += 1) {
          const n = nextSeq();
          const child = spawnQuest(workspace, commandFor(operation, n));
          const outcome = await signalWhenLockExists(child, lockPath, signal);
          if (outcome === "signaled") {
            const exitCode = await child.exited;
            const stderr = await new Response(child.stderr).text();
            if (child.signalCode !== signal) {
              if (exitCode === 0) {
                exitedCleanly += 1;
                expect(
                  exitedCleanly,
                  `${signal} ${operation}: too many signalled writes exited 0, so a signal is being lost`,
                ).toBeLessThanOrEqual(2);
                continue;
              }
              throw new Error(
                `expected ${signal} for ${operation}, got exit ${exitCode}, signal ${child.signalCode}: ${stderr}`,
              );
            }
            hit = true;
            expect(child.signalCode, `${signal} ${operation}`).toBe(signal);
            expect(existsSync(lockPath), `${signal} ${operation} lock`).toBe(
              false,
            );
            expect(
              await collectTmpFiles(join(workspace, ".opum/tasks")),
              `${signal} ${operation} tmp`,
            ).toEqual([]);
            expect(
              await parseEveryRecord(join(workspace, ".opum/tasks")),
              `${signal} ${operation} records`,
            ).toBeGreaterThan(0);
            const next = await runQuest(
              workspace,
              commandFor(operation, nextSeq()),
            );
            expect(
              { exitCode: next.exitCode, stderr: next.stderr },
              `${signal} ${operation} next write`,
            ).toEqual({ exitCode: 0, stderr: "" });
            expect(existsSync(lockPath)).toBe(false);
            break;
          }
          const exitCode = await child.exited;
          const stderr = await new Response(child.stderr).text();
          if (exitCode !== 0) {
            throw new Error(
              `${signal} ${operation} command failed before the lock was seen: exit ${exitCode}: ${stderr}`,
            );
          }
        }
        expect(hit, `${signal} ${operation} never caught the lock folder`).toBe(
          true,
        );
      }
    }
  },
  120_000,
);

test.skipIf(!POSIX)(
  "nested task and planning locks in one process defer a signal until both release",
  async () => {
    const workspace = await sharedWorkspace();
    const taskLock = join(workspace, TASK_LOCK);
    const planningLock = join(workspace, PLANNING_LOCK);
    const beforePlanning = JSON.parse(
      await readFile(join(workspace, ".opum/tasks/planning.json"), "utf8"),
    ) as { milestones: { id: string; taskIds: string[] }[] };
    const beforeM1 = beforePlanning.milestones.find((m) => m.id === "M-1");
    if (!beforeM1) throw new Error("seed milestone M-1 missing");
    const beforeIds = new Set(beforeM1.taskIds);
    const child = spawnQuest(workspace, [
      "task",
      "create",
      `nested ${nextSeq()}`,
      "--milestone",
      "M-1",
      ...ACTOR,
      "--json",
    ]);
    const outcome = await signalWhenLockExists(child, taskLock, "SIGTERM");
    expect(outcome).toBe("signaled");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(existsSync(taskLock)).toBe(false);
    expect(existsSync(planningLock)).toBe(false);
    expect(await collectTmpFiles(join(workspace, ".opum/tasks"))).toEqual([]);
    await parseEveryRecord(join(workspace, ".opum/tasks"));
    const afterPlanning = JSON.parse(
      await readFile(join(workspace, ".opum/tasks/planning.json"), "utf8"),
    ) as { milestones: { id: string; taskIds: string[] }[] };
    const afterM1 = afterPlanning.milestones.find((m) => m.id === "M-1");
    expect(afterM1?.taskIds.length ?? 0).toBe(beforeIds.size + 1);
    const next = await runQuest(workspace, [
      "task",
      "create",
      `after nested ${nextSeq()}`,
      ...ACTOR,
      "--json",
    ]);
    expect(next.exitCode).toBe(0);
  },
  60_000,
);

test.skipIf(!POSIX)(
  "SIGKILL leaves the lock; the next write reports write_lock_held in text and JSON, and removing the folder recovers",
  async () => {
    const workspace = await sharedWorkspace();
    const lockPath = join(workspace, TASK_LOCK);
    const victim = spawnQuest(workspace, [
      "task",
      "create",
      `killed ${nextSeq()}`,
      ...ACTOR,
      "--json",
    ]);
    const outcome = await signalWhenLockExists(victim, lockPath, "SIGKILL");
    expect(outcome).toBe("signaled");
    await victim.exited;
    expect(victim.signalCode).toBe("SIGKILL");
    expect(existsSync(lockPath)).toBe(true);

    const blocked = await runQuest(workspace, [
      "task",
      "create",
      `blocked ${nextSeq()}`,
      ...ACTOR,
      "--json",
    ]);
    expect(blocked.exitCode).toBe(5);
    expect(blocked.signalCode).toBeNull();
    const body = JSON.parse(blocked.stderr) as {
      error_type: string;
      message: string;
      hint?: string;
      input?: Record<string, unknown>;
    };
    expect(body.error_type).toBe("conflict");
    expect(body.message).toContain("Nothing was changed");
    expect(body.message).toContain(
      "another write holds the lock or was cut off",
    );
    const expectedSince = new Date(
      (await stat(lockPath)).mtimeMs,
    ).toISOString();
    expect(body.message).toContain(lockPath);
    expect(body.message).toContain(expectedSince);
    expect(body.message).toMatch(/\(\d[^)]* ago\)/);
    expect(body.hint).toContain(lockPath);
    expect(body.hint).toContain("once more");
    expect(body.hint).toContain("remove");
    expect(body.hint).toContain("opum-tasks");
    expect(body.hint).not.toMatch(/read the latest/i);
    expect(body.input).toEqual({
      reason: "write_lock_held",
      lockPath,
      lockSince: expectedSince,
    });
    expect(body.input && "actualRevision" in body.input).toBe(false);
    expect(existsSync(lockPath)).toBe(true);

    await rm(lockPath, { recursive: true, force: true });
    const after = await runQuest(workspace, [
      "task",
      "create",
      `recovered ${nextSeq()}`,
      ...ACTOR,
      "--json",
    ]);
    expect(after.exitCode).toBe(0);
    const tasksDirectory = join(workspace, ".opum/tasks/tasks");
    const names = (await readdir(tasksDirectory)).filter(
      (name) => name.endsWith(".json") && !name.startsWith("."),
    );
    const ids = new Set<string>();
    for (const name of names) {
      const record = JSON.parse(
        await readFile(join(tasksDirectory, name), "utf8"),
      ) as { id: string };
      ids.add(record.id);
    }
    expect(ids.size).toBe(names.length);
    const check = await runQuest(workspace, [
      "check",
      "--continuity",
      "--base",
      "HEAD",
      "--json",
    ]);
    expect({ exitCode: check.exitCode, stderr: check.stderr }).toEqual({
      exitCode: 0,
      stderr: "",
    });
  },
  60_000,
);

test.skipIf(!POSIX)(
  "a frozen SIGSTOP holder makes the next write fail fast with write_lock_held and no hang",
  async () => {
    const workspace = await sharedWorkspace();
    const lockPath = join(workspace, TASK_LOCK);
    const frozen = spawnQuest(workspace, [
      "task",
      "edit",
      "T-5",
      "--title",
      `frozen ${nextSeq()}`,
      ...ACTOR,
      "--json",
    ]);
    const outcome = await signalWhenLockExists(frozen, lockPath, "SIGSTOP");
    expect(outcome).toBe("signaled");
    try {
      expect(processAlive(frozen.pid)).toBe(true);
      const started = performance.now();
      const blocked = await runQuest(workspace, [
        "task",
        "create",
        `after frozen ${nextSeq()}`,
        ...ACTOR,
        "--json",
      ]);
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(4_000);
      expect(blocked.exitCode).toBe(5);
      const body = JSON.parse(blocked.stderr) as {
        error_type: string;
        message: string;
        hint?: string;
        input?: Record<string, unknown>;
      };
      expect(body.error_type).toBe("conflict");
      expect(body.message).toContain("Nothing was changed");
      expect(body.input?.reason).toBe("write_lock_held");
      expect(body.input?.lockPath).toBe(lockPath);
      expect(typeof body.input?.lockSince).toBe("string");
      expect(body.hint).toContain(lockPath);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      try {
        process.kill(frozen.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      await frozen.exited;
      await rm(lockPath, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!POSIX)(
  "a signal during a held batch lets all operations finish, releases the lock and ends by the signal",
  async () => {
    const workspace = await sharedWorkspace();
    const lockPath = join(workspace, TASK_LOCK);
    const opsFile = join(workspace, "batch-ops.jsonl");
    const lines = Array.from({ length: 1_000 }, (_, index) =>
      JSON.stringify({
        reference: "T-5",
        operationId: `otsk714-batch-${index + 1}`,
        patch: { title: `batch title ${index + 1}` },
      }),
    );
    await writeFile(opsFile, `${lines.join("\n")}\n`, "utf8");
    const child = spawnQuest(workspace, [
      "task",
      "edit-batch",
      "--file",
      opsFile,
      "--actor",
      "t",
      "--actor-kind",
      "human",
      "--json",
    ]);
    const outcome = await signalWhenLockExists(child, lockPath, "SIGTERM");
    expect(outcome).toBe("signaled");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(existsSync(lockPath)).toBe(false);
    expect(
      existsSync(join(workspace, ".opum/tasks/tasks/.batch.journal.jsonl")),
    ).toBe(false);
    expect(await collectTmpFiles(join(workspace, ".opum/tasks"))).toEqual([]);
    await parseEveryRecord(join(workspace, ".opum/tasks"));
    const edited = JSON.parse(
      await readFile(join(workspace, ".opum/tasks/tasks/T-5.json"), "utf8"),
    ) as { title: string };
    expect(edited.title).toBe("batch title 1000");
    const next = await runQuest(workspace, [
      "task",
      "edit",
      "T-5",
      "--title",
      `post batch ${nextSeq()}`,
      ...ACTOR,
      "--json",
    ]);
    expect(next.exitCode).toBe(0);
  },
  60_000,
);

test.skipIf(!POSIX)(
  "a busy lock in the task, planning and question stores reports the same write_lock_held conflict",
  async () => {
    const workspace = await sharedWorkspace();
    const cases: readonly {
      readonly operation: Operation;
      readonly lockPath: string;
      readonly args: readonly string[];
    }[] = [
      {
        operation: "task create",
        lockPath: join(workspace, TASK_LOCK),
        args: commandFor("task create", nextSeq()),
      },
      {
        operation: "planning write",
        lockPath: join(workspace, PLANNING_LOCK),
        args: commandFor("planning write", nextSeq()),
      },
      {
        operation: "question write",
        lockPath: join(workspace, QUESTION_LOCK),
        args: commandFor("question write", nextSeq()),
      },
    ];
    for (const entry of cases) {
      await mkdir(entry.lockPath, { recursive: true });
      try {
        const started = performance.now();
        const blocked = await runQuest(workspace, entry.args);
        expect(performance.now() - started).toBeLessThan(4_000);
        expect(blocked.exitCode, entry.operation).toBe(5);
        const body = JSON.parse(blocked.stderr) as {
          error_type: string;
          message: string;
          hint?: string;
          input?: Record<string, unknown>;
        };
        expect(body.error_type, entry.operation).toBe("conflict");
        expect(body.message, entry.operation).toContain("Nothing was changed");
        expect(body.input?.reason, entry.operation).toBe("write_lock_held");
        expect(body.input?.lockPath, entry.operation).toBe(entry.lockPath);
        expect(typeof body.input?.lockSince, entry.operation).toBe("string");
        expect(body.hint, entry.operation).toContain(entry.lockPath);
        expect(body.hint, entry.operation).toContain("once more");
        expect(body.hint, entry.operation).toContain("remove");
        expect(existsSync(entry.lockPath), entry.operation).toBe(true);
      } finally {
        await rm(entry.lockPath, { recursive: true, force: true });
      }
    }

    const batchLock = join(workspace, TASK_LOCK);
    await mkdir(batchLock, { recursive: true });
    try {
      const opsFile = join(workspace, "busy-batch.jsonl");
      await writeFile(
        opsFile,
        `${JSON.stringify({
          reference: "T-5",
          operationId: "busy-batch-op",
          patch: { description: "blocked" },
        })}\n`,
        "utf8",
      );
      const blocked = await runQuest(workspace, [
        "task",
        "edit-batch",
        "--file",
        opsFile,
        "--actor",
        "t",
        "--actor-kind",
        "human",
        "--json",
      ]);
      expect(blocked.exitCode).toBe(5);
      const body = JSON.parse(blocked.stderr) as {
        message: string;
        input?: Record<string, unknown>;
      };
      expect(body.message).toContain("Nothing was changed");
      expect(body.input?.reason).toBe("write_lock_held");
      expect(body.input?.lockPath).toBe(batchLock);
      expect(existsSync(batchLock)).toBe(true);
    } finally {
      await rm(batchLock, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!POSIX)(
  "a signal during the lock wait ends the command at once and leaves the foreign lock alone",
  async () => {
    const workspace = await sharedWorkspace();
    const lockPath = join(workspace, QUESTION_LOCK);
    await mkdir(lockPath, { recursive: true });
    try {
      const waiting = spawnQuest(workspace, [
        "question",
        "ask",
        "--id",
        "Q-1001",
        "--title",
        "waiting on a foreign lock",
        "--option",
        "A=Yes:yes",
        "--option",
        "B=No:no",
        "--recommend",
        "A",
        ...ACTOR,
        "--json",
      ]);
      await Bun.sleep(500);
      expect(processAlive(waiting.pid)).toBe(true);
      const sentAt = performance.now();
      process.kill(waiting.pid, "SIGTERM");
      await waiting.exited;
      const elapsed = performance.now() - sentAt;
      expect(waiting.signalCode).toBe("SIGTERM");
      expect(elapsed).toBeLessThan(1_000);
      expect(existsSync(lockPath)).toBe(true);
      expect(await collectTmpFiles(join(workspace, ".opum/tasks"))).toEqual([]);
    } finally {
      await rm(lockPath, { recursive: true, force: true });
    }
  },
  20_000,
);

test("a real revision conflict keeps its text and JSON unchanged", async () => {
  const workspace = await sharedWorkspace();
  const view = await runQuest(workspace, ["task", "view", "T-5", "--json"]);
  expect(view.exitCode).toBe(0);
  const actualRevision = (
    JSON.parse(view.stdout) as { data: { revision: string } }
  ).data.revision;
  const sentinel = "otsk714-sentinel-never-matches";
  const refused = await runQuest(workspace, [
    "task",
    "edit",
    "T-5",
    "--title",
    "stale attempt",
    "--if-revision",
    sentinel,
    ...ACTOR,
    "--json",
  ]);
  expect(refused.exitCode).toBe(5);
  const body = JSON.parse(refused.stderr) as {
    error_type: string;
    message: string;
    hint?: string;
    input?: Record<string, unknown>;
  };
  expect(body.error_type).toBe("conflict");
  expect(body.message).toBe(
    "The revision sent as --if-revision does not match the record's current revision; the operation was not applied. Nothing was written.",
  );
  expect(body.hint).toBe(
    "Re-read the record with `opum-tasks task view <id> --json` and retry with its current revision; the value sent is echoed as input.sentRevision beside input.actualRevision.",
  );
  expect(body.input).toEqual({ sentRevision: sentinel, actualRevision });
  expect(refused.stderr).not.toContain("write_lock_held");

  const repository = new LocalTaskRepository(
    join(workspace, ".opum/tasks/tasks"),
  );
  const before = await repository.readAll();
  const stale = await repository.write({
    task: createTask("T-9001", { title: "never written" }),
    expectedRevision: "stale-revision",
    operationId: "stale-write",
    ownedPaths: [],
  });
  expect(stale).toEqual({
    kind: "conflict",
    expectedRevision: "stale-revision",
    actualRevision: before.revision,
    operationId: "stale-write",
    ownedPaths: [],
  });
  expect(existsSync(join(workspace, TASK_LOCK))).toBe(false);
}, 30_000);

test("a lock folder that vanished before the timeout stat leaves since-when out without crashing", async () => {
  const baseline = SIGNALS.map((signal) => process.listenerCount(signal));
  const directory = await realpath(
    await mkdtemp(join(tmpdir(), "otsk714-vanish-")),
  );
  try {
    const lockPath = join(directory, ".write.lock");
    const error: unknown = await acquireWriteLock(lockPath, 0).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(WriteLockHeldError);
    const held = error as WriteLockHeldError;
    expect(held.lockPath).toBe(lockPath);
    expect(held.lockSince).toBeNull();
    expect(held.lockAgeMilliseconds).toBeNull();
    expect(held.message).toContain("Nothing was changed");
    expect(held.message).toContain(lockPath);
    expect(held.message).not.toContain("since");
    expect(writeLockHeldHint(held)).toContain(lockPath);
    expect(writeLockHeldHint(held)).not.toMatch(/read the latest/i);
    expect(SIGNALS.map((signal) => process.listenerCount(signal))).toEqual(
      baseline,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("signal handlers are removed after success, after a busy-lock error and after nested writes", async () => {
  const baseline = SIGNALS.map((signal) => process.listenerCount(signal));
  const directory = join(
    await realpath(await mkdtemp(join(tmpdir(), "otsk714-unit-"))),
    "tasks",
  );
  try {
    const repository = new LocalTaskRepository(directory);
    const snapshot = await repository.readAll();
    const written = await repository.write({
      task: createTask("T-1", { title: "one" }),
      expectedRevision: snapshot.revision,
      operationId: "write-1",
      ownedPaths: [],
    });
    expect(written.kind).toBe("success");
    expect(SIGNALS.map((signal) => process.listenerCount(signal))).toEqual(
      baseline,
    );

    const lock = join(directory, ".write.lock");
    await mkdir(lock, { recursive: true });
    const stale = new Date(Date.now() - 2_000);
    await utimes(lock, stale, stale);
    const error: unknown = await repository
      .write({
        task: createTask("T-2", { title: "two" }),
        expectedRevision: snapshot.revision,
        operationId: "write-2",
        ownedPaths: [],
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WriteLockHeldError);
    expect(SIGNALS.map((signal) => process.listenerCount(signal))).toEqual(
      baseline,
    );
    expect(existsSync(lock)).toBe(true);
    await rm(lock, { recursive: true, force: true });
  } finally {
    await rm(join(directory, ".."), { recursive: true, force: true });
  }

  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk714-nested-")));
  try {
    const planning = new LocalPlanningRepository(root, ".opum/tasks");
    const repository = new LocalTaskRepository(
      join(root, ".opum/tasks/tasks"),
      planning,
    );
    await mkdir(join(root, ".opum/tasks/tasks"), { recursive: true });
    const taskSnapshot = await repository.readAll();
    const planningSnapshot = await planning.read();
    const result = await repository.applyTransaction({
      expectedTaskRevision: taskSnapshot.revision,
      expectedPlanningRevision: planningSnapshot.revision,
      operationId: "nested-transaction",
      ownedPaths: [],
      taskChanges: [
        {
          task: createTask("T-1", { title: "nested", milestoneId: "M-1" }),
          location: "tasks",
        },
      ],
      milestones: [
        { id: "M-1", title: "nested", status: "open", taskIds: ["T-1"] },
      ],
      decisions: [],
    });
    expect(result.kind).toBe("success");
    expect(SIGNALS.map((signal) => process.listenerCount(signal))).toEqual(
      baseline,
    );
    expect(existsSync(join(root, ".opum/tasks/tasks/.write.lock"))).toBe(false);
    expect(existsSync(join(root, ".opum/tasks/planning.json.lock"))).toBe(
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

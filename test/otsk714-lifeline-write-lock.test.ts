import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { askQuestion } from "../src/domain/questions/questions.ts";
import { createTask } from "../src/domain/tasks/tasks.ts";

/**
 * OTSK-714 (addition): the protection lets a write that holds the lock finish.
 *
 * Real terminals drive the launcher (bin/opum-tasks.cjs under Node) whose
 * native is the real CLI: (a) Ctrl-C, (b) closing the terminal, (c) killing the
 * launcher only, and (d) two Ctrl-Cs in quick succession. Each shot is counted
 * only when the lock folder existed at the instant the trigger fired, and must
 * leave no lock, no `.tmp`, parseable records, a complete-or-unbegun write, no
 * process behind, and a working next write.
 *
 * Also covered here without a terminal: a write that hangs while holding the
 * lock is still killed after WRITE_LOCK_DRAIN_MILLISECONDS; with no lock held,
 * and while waiting for a foreign lock, the watcher kills at once; a failed
 * lifeline start prints one stderr line and the command goes on; and `check`
 * ignores a left-over `.tmp`.
 */

const ROOT = join(import.meta.dir, "..");
const MAIN = join(ROOT, "src", "cli", "main.ts");
const WRAPPER_SOURCE = join(ROOT, "bin", "opum-tasks.cjs");
const LIFELINE_SOURCE = join(ROOT, "src", "cli", "lifeline.ts");
const WRITE_LOCK_SOURCE = join(ROOT, "src", "ports", "write-lock.ts");
// Optional programs under test: an installed launcher copied into the rig, and
// a compiled program the native shim execs in place of Bun and main.ts. When
// unset, everything runs from source as before.
const LAUNCHER_SETTING = process.env.OTSK714_LAUNCHER;
const NATIVE_SETTING = process.env.OTSK714_NATIVE;
const LAUNCHER_SOURCE =
  LAUNCHER_SETTING === undefined ? WRAPPER_SOURCE : resolve(LAUNCHER_SETTING);
const NATIVE_PROGRAM =
  NATIVE_SETTING === undefined ? undefined : resolve(NATIVE_SETTING);
for (const [setting, path] of [
  [
    "OTSK714_LAUNCHER",
    LAUNCHER_SETTING === undefined ? undefined : LAUNCHER_SOURCE,
  ],
  ["OTSK714_NATIVE", NATIVE_PROGRAM],
] as const) {
  if (path === undefined) continue;
  let usable = false;
  try {
    usable = existsSync(path) && statSync(path).isFile();
  } catch {
    usable = false;
  }
  if (!usable) {
    throw new Error(`${setting} is set, but its file is missing: ${path}`);
  }
}
console.log(
  `terminal tests program: launcher=${LAUNCHER_SETTING === undefined ? `repository ${WRAPPER_SOURCE}` : LAUNCHER_SOURCE}, native=${NATIVE_PROGRAM ?? `source under Bun (${MAIN})`}; __otsk714_fixture__ fixtures: source only`,
);
const ACTOR = ["--actor", "t", "--actor-kind", "human"] as const;
const POSIX = process.platform !== "win32";
const ENV = { ...process.env, OPUM_TASKS_AGENT_PLUGINS: "off" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Probe once: a sandbox without /dev/ptmx cannot open a PTY. Like the
 * existing `script`-based pty tests, skip locally when unavailable but fail
 * under CI if the capability is missing. */
const HAS_PTY = (() => {
  if (!POSIX) return false;
  try {
    const terminal = new Bun.Terminal({ cols: 40, rows: 10 });
    terminal.close();
    return true;
  } catch {
    return false;
  }
})();

const ptyTest = (name: string, body: () => Promise<void>) =>
  test.skipIf(!POSIX || (!HAS_PTY && !process.env.CI))(
    name,
    async () => {
      expect(HAS_PTY).toBe(true);
      await body();
    },
    300_000,
  );

let seq = 0;
function nextSeq(): number {
  seq += 1;
  return seq;
}

async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined> | T | undefined,
  ms = 10_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function alive(pid: number): boolean {
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  });
  const state = result?.stdout?.trim() ?? "";
  // A zombie is dead for this purpose: it waits only on a reaper.
  if (state !== "") return !state.startsWith("Z");
  if (result === undefined || result.error !== undefined) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }
  return false;
}

async function readPid(path: string): Promise<number | undefined> {
  try {
    const value = Number.parseInt(await readFile(path, "utf8"), 10);
    return Number.isNaN(value) ? undefined : value;
  } catch {
    return undefined;
  }
}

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
  const child = Bun.spawn(
    NATIVE_PROGRAM === undefined
      ? [process.execPath, MAIN, ...args]
      : [NATIVE_PROGRAM, ...args],
    {
      cwd: workspace,
      stdout: "pipe",
      stderr: "pipe",
      env: ENV,
    },
  );
  const exitCode = await child.exited;
  return {
    exitCode,
    signalCode: child.signalCode,
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
  };
}

let workspacePromise: Promise<string> | undefined;

async function makeWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "otsk714-term-"));
  for (const args of [
    ["git", "init", "-q"],
    ["git", "config", "user.email", "test@example.invalid"],
    ["git", "config", "user.name", "test"],
  ]) {
    const result = Bun.spawnSync(args, {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0)
      throw new Error(`setup failed: ${args.join(" ")}: ${result.stderr}`);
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
  const add = Bun.spawnSync(["git", "add", "-A", ".opum/tasks"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (add.exitCode !== 0) throw new Error(`git add failed: ${add.stderr}`);
  const commit = Bun.spawnSync(["git", "commit", "-qm", "seed"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (commit.exitCode !== 0)
    throw new Error(`git commit failed: ${commit.stderr}`);
  return root;
}

function sharedWorkspace(): Promise<string> {
  workspacePromise ??= makeWorkspace();
  return workspacePromise;
}

const FIXTURE_SOURCE = String.raw`
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireWriteLock } from ${JSON.stringify(WRITE_LOCK_SOURCE)};
import { armLifeline } from ${JSON.stringify(LIFELINE_SOURCE)};
const mode = process.argv[2];
if (mode === "late") {
  await new Promise((resolve) => setTimeout(resolve, 1500));
}
armLifeline();
const root = process.cwd();
const lockPath = join(root, ".opum/tasks/tasks/.write.lock");
if (mode === "hold") {
  await acquireWriteLock(lockPath, 500);
  writeFileSync(join(root, "ready"), "hold\n");
  setInterval(() => {}, 1000);
  await new Promise(() => {});
} else if (mode === "wait") {
  writeFileSync(join(root, "ready"), "wait\n");
  await acquireWriteLock(lockPath, 10000).catch(() => {});
} else {
  writeFileSync(join(root, "ready"), mode + "\n");
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
`;

const START_ERROR_FIXTURE_SOURCE = String.raw`
import { armLifeline } from ${JSON.stringify(LIFELINE_SOURCE)};
const mode = process.argv[2];
if (mode === "constructor") {
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: class {
      constructor() {
        throw new Error("worker-ctor-boom");
      }
    },
  });
}
const env = { OPUM_TASKS_LIFELINE: String(process.ppid) + ":own" };
let armed;
if (mode === "throw") {
  armed = armLifeline(
    env,
    process.ppid,
    process.platform,
    'throw new Error("watcher-start-boom")',
  );
} else {
  armed = armLifeline(env, process.ppid, process.platform);
}
await new Promise((resolve) => setTimeout(resolve, 500));
process.stdout.write(JSON.stringify({ armed }) + "\n");
`;

interface Rig {
  readonly dir: string;
  readonly wrapper: string;
  readonly pidFile: string;
  readonly fixture: string;
  readonly startErrorFixture: string;
  readonly throwWorkerPreload: string;
}

let rigPromise: Promise<Rig> | undefined;

async function makeRig(): Promise<Rig> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "otsk714-rig-")));
  await mkdir(join(dir, "bin"), { recursive: true });
  const wrapper = join(dir, "bin", "opum-tasks.cjs");
  await copyFile(LAUNCHER_SOURCE, wrapper);
  const pkg = join(
    dir,
    "node_modules",
    "@opum-ai",
    `tasks-${process.platform}-${process.arch}`,
  );
  await mkdir(join(pkg, "bin"), { recursive: true });
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({ name: "fake", version: "0.0.0" }),
  );
  const pidFile = join(dir, "native.pid");
  const fixture = join(dir, "lifeline-fixture.ts");
  await writeFile(fixture, FIXTURE_SOURCE);
  const startErrorFixture = join(dir, "start-error-fixture.ts");
  await writeFile(startErrorFixture, START_ERROR_FIXTURE_SOURCE);
  const throwWorkerPreload = join(dir, "throw-worker-preload.cjs");
  await writeFile(
    throwWorkerPreload,
    `Object.defineProperty(globalThis, "Worker", {
  configurable: true,
  value: class {
    constructor() {
      throw new Error("worker-ctor-boom");
    }
  },
});
`,
  );
  const nativeCommand =
    NATIVE_PROGRAM === undefined
      ? `${JSON.stringify(process.execPath)} ${JSON.stringify(MAIN)}`
      : JSON.stringify(NATIVE_PROGRAM);
  const nativeScript = `#!/bin/sh
echo $$ > ${JSON.stringify(pidFile)}
if [ "$1" = "__otsk714_fixture__" ]; then
  exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} "$2"
fi
exec ${nativeCommand} "$@"
`;
  const native = join(pkg, "bin", "opum-tasks");
  await writeFile(native, nativeScript);
  await chmod(native, 0o755);
  return {
    dir,
    wrapper,
    pidFile,
    fixture,
    startErrorFixture,
    throwWorkerPreload,
  };
}

function sharedRig(): Promise<Rig> {
  rigPromise ??= makeRig();
  return rigPromise;
}

afterAll(async () => {
  if (workspacePromise !== undefined) {
    const workspace = await workspacePromise.catch(() => undefined);
    if (workspace !== undefined)
      await rm(workspace, { recursive: true, force: true });
  }
  if (rigPromise !== undefined) {
    const rig = await rigPromise.catch(() => undefined);
    if (rig !== undefined) await rm(rig.dir, { recursive: true, force: true });
  }
}, 60_000);

type Operation =
  | "task create"
  | "task edit"
  | "planning write"
  | "question write";

const OPERATIONS: readonly Operation[] = [
  "task create",
  "task edit",
  "planning write",
  "question write",
];

function commandFor(operation: Operation, n: number): readonly string[] {
  switch (operation) {
    case "task create":
      return [
        "task",
        "create",
        `created ${n}`,
        "--id",
        `T-${9000 + n}`,
        ...ACTOR,
        "--json",
      ];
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
        `M-${9000 + n}`,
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
        `Q-${9000 + n}`,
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
      return join(workspace, ".opum/tasks/tasks/.write.lock");
    case "planning write":
      return join(workspace, ".opum/tasks/planning.json.lock");
    case "question write":
      return join(workspace, ".opum/tasks/questions/.write.lock");
  }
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
        if (entry.name.endsWith(".lock")) continue;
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

async function currentTaskTitle(workspace: string): Promise<string> {
  const raw = await readFile(
    join(workspace, ".opum/tasks/tasks/T-5.json"),
    "utf8",
  );
  return (JSON.parse(raw) as { title: string }).title;
}

async function operationState(
  operation: Operation,
  workspace: string,
  n: number,
  beforeTitle: string | undefined,
): Promise<"complete" | "not-begun" | "other"> {
  switch (operation) {
    case "task create": {
      const path = join(workspace, ".opum/tasks/tasks", `T-${9000 + n}.json`);
      if (!existsSync(path)) return "not-begun";
      const record = JSON.parse(await readFile(path, "utf8")) as {
        title: string;
      };
      return record.title === `created ${n}` ? "complete" : "other";
    }
    case "task edit": {
      const title = await currentTaskTitle(workspace);
      if (title === `edited ${n}`) return "complete";
      if (title === beforeTitle) return "not-begun";
      return "other";
    }
    case "planning write": {
      const raw = await readFile(
        join(workspace, ".opum/tasks/planning.json"),
        "utf8",
      );
      const planning = JSON.parse(raw) as {
        milestones: { id: string; title: string }[];
      };
      const milestone = planning.milestones.find(
        (entry) => entry.id === `M-${9000 + n}`,
      );
      if (milestone === undefined) return "not-begun";
      return milestone.title === `milestone ${n}` ? "complete" : "other";
    }
    case "question write": {
      const path = join(
        workspace,
        ".opum/tasks/questions",
        `Q-${9000 + n}.json`,
      );
      if (!existsSync(path)) return "not-begun";
      const record = JSON.parse(await readFile(path, "utf8")) as {
        title: string;
      };
      return record.title === `question ${n}` ? "complete" : "other";
    }
  }
}

async function expectNextWriteWorks(
  workspace: string,
  operation: Operation,
  n: number,
): Promise<void> {
  const next = await runQuest(workspace, commandFor(operation, n));
  expect(
    { exitCode: next.exitCode, stderr: next.stderr },
    `${operation} next write`,
  ).toEqual({ exitCode: 0, stderr: "" });
  expect(() => JSON.parse(next.stdout)).not.toThrow();
  expect(existsSync(lockFor(operation, workspace))).toBe(false);
}

interface TerminalChild {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly output: () => string;
}

function spawnInTerminal(
  workspace: string,
  rig: Rig,
  args: readonly string[],
): TerminalChild {
  let output = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(["node", rig.wrapper, ...args], {
    cwd: workspace,
    env: ENV,
    terminal: {
      cols: 100,
      rows: 30,
      data: (_terminal, data) => {
        output += decoder.decode(data);
      },
    },
  });
  return { proc, output: () => output };
}

async function waitForExit(
  proc: ReturnType<typeof Bun.spawn>,
  ms: number,
): Promise<boolean> {
  return Promise.race([
    proc.exited.then(() => true),
    sleep(ms).then(() => false),
  ]);
}

async function triggerWhenLockExists(
  proc: ReturnType<typeof Bun.spawn>,
  lockPath: string,
  trigger: "ctrl-c" | "close" | "sigkill-launcher" | "double-ctrl-c",
): Promise<"triggered" | "miss"> {
  const deadline = performance.now() + 10_000;
  let acted = false;
  while (performance.now() < deadline) {
    const sliceEnd = Math.min(deadline, performance.now() + 50);
    while (performance.now() < sliceEnd) {
      if (existsSync(lockPath)) {
        if (trigger === "ctrl-c" || trigger === "double-ctrl-c")
          proc.terminal?.write(new Uint8Array([0x03]));
        else if (trigger === "close") proc.terminal?.close();
        else process.kill(proc.pid, "SIGKILL");
        acted = true;
        break;
      }
      if (proc.exitCode !== null || proc.signalCode !== null) return "miss";
    }
    if (acted) break;
    await Bun.sleep(0);
  }
  if (!acted) return "miss";
  if (trigger === "double-ctrl-c") {
    await sleep(5);
    try {
      proc.terminal?.write(new Uint8Array([0x03]));
    } catch {
      // The first Ctrl-C already closed the terminal; the shot still counts.
    }
  }
  return "triggered";
}

async function runTerminalShot(
  workspace: string,
  rig: Rig,
  operation: Operation,
  trigger: "ctrl-c" | "close" | "sigkill-launcher" | "double-ctrl-c",
): Promise<void> {
  let counted = false;
  let lastMiss = "";
  for (let attempt = 0; attempt < 8 && !counted; attempt += 1) {
    const lockPath = lockFor(operation, workspace);
    expect(existsSync(lockPath), `${trigger} ${operation} starts clean`).toBe(
      false,
    );
    await rm(rig.pidFile, { force: true });
    const n = nextSeq();
    const beforeTitle =
      operation === "task edit" ? await currentTaskTitle(workspace) : undefined;
    const child = spawnInTerminal(workspace, rig, commandFor(operation, n));
    let nativePid: number | undefined;
    let triggered = false;
    try {
      nativePid = await waitFor(
        "native pid",
        () => readPid(rig.pidFile),
        5_000,
      ).catch(() => undefined);
      if (nativePid === undefined) {
        const exited = await waitForExit(child.proc, 5_000);
        if (exited && child.proc.exitCode === 0) {
          lastMiss = "exited 0 before native pid";
          continue;
        }
        throw new Error(
          `${trigger} ${operation}: native pid never appeared: ${child.output()}`,
        );
      }
      const nativeProcessId = nativePid;
      const outcome = await triggerWhenLockExists(
        child.proc,
        lockPath,
        trigger,
      );
      if (outcome === "miss") {
        const exited = await waitForExit(child.proc, 5_000);
        if (exited && child.proc.exitCode === 0) {
          lastMiss = "completed before the lock was observed";
          continue;
        }
        throw new Error(
          `${trigger} ${operation}: ended before the lock was seen (exit ${child.proc.exitCode}, signal ${child.proc.signalCode}): ${child.output()}`,
        );
      }
      triggered = true;
      counted = true;
      const lockGone = await waitFor(
        "lock gone",
        () => (existsSync(lockPath) ? undefined : true),
        5_000,
      ).catch(() => false);
      if (!lockGone)
        throw new Error(
          `${trigger} ${operation}: lock still present 5s after the trigger`,
        );
      const exited = await waitForExit(child.proc, 5_000);
      if (!exited)
        throw new Error(
          `${trigger} ${operation}: launcher did not exit within 5s (${child.output()})`,
        );
      if (trigger === "ctrl-c")
        expect(child.proc.signalCode, `${trigger} ${operation}`).toBe("SIGINT");
      if (trigger === "close")
        expect(child.proc.signalCode, `${trigger} ${operation}`).toBe("SIGHUP");
      if (trigger === "sigkill-launcher")
        expect(child.proc.signalCode, `${trigger} ${operation}`).toBe(
          "SIGKILL",
        );
      const nativeGone = await waitFor(
        "native dead",
        () => (alive(nativeProcessId) ? undefined : true),
        5_000,
      ).catch(() => false);
      if (!nativeGone)
        throw new Error(
          `${trigger} ${operation}: native process ${nativeProcessId} still alive after 5s`,
        );
      expect(
        alive(nativeProcessId),
        `${trigger} ${operation} process left`,
      ).toBe(false);
      expect(
        await collectTmpFiles(join(workspace, ".opum/tasks")),
        `${trigger} ${operation} tmp`,
      ).toEqual([]);
      expect(
        await parseEveryRecord(join(workspace, ".opum/tasks")),
        `${trigger} ${operation} records`,
      ).toBeGreaterThan(0);
      expect(
        await operationState(operation, workspace, n, beforeTitle),
        `${trigger} ${operation} write complete or not begun`,
      ).not.toBe("other");
      await expectNextWriteWorks(workspace, operation, nextSeq());
    } finally {
      if (triggered) {
        try {
          child.proc.terminal?.close();
        } catch {
          // Already closed.
        }
      } else {
        try {
          if (child.proc.exitCode === null && child.proc.signalCode === null)
            child.proc.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        try {
          child.proc.terminal?.close();
        } catch {
          // Already closed.
        }
      }
      if (nativePid !== undefined && alive(nativePid)) {
        try {
          process.kill(nativePid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await Promise.race([child.proc.exited, sleep(1_000)]).catch(() => {});
    }
  }
  expect(
    counted,
    `${trigger} ${operation}: no shot counted (${lastMiss})`,
  ).toBe(true);
}

ptyTest(
  "Ctrl-C in a real terminal during task, edit, planning and question writes leaves no lock and a whole write",
  async () => {
    const workspace = await sharedWorkspace();
    const rig = await sharedRig();
    for (const operation of OPERATIONS)
      await runTerminalShot(workspace, rig, operation, "ctrl-c");
  },
);

ptyTest(
  "closing the terminal during task, edit, planning and question writes leaves no lock and a whole write",
  async () => {
    const workspace = await sharedWorkspace();
    const rig = await sharedRig();
    for (const operation of OPERATIONS)
      await runTerminalShot(workspace, rig, operation, "close");
  },
);

ptyTest(
  "closing the terminal while task list runs ends the launcher at several moments",
  async () => {
    const workspace = await sharedWorkspace();
    const rig = await sharedRig();

    const timeTaskList = async (): Promise<number> => {
      await rm(rig.pidFile, { force: true });
      const normal = spawnInTerminal(workspace, rig, [
        "task",
        "list",
        "--json",
      ]);
      try {
        await waitFor("native pid", () => readPid(rig.pidFile), 5_000);
        const nativeStarted = performance.now();
        expect(
          await waitForExit(normal.proc, 15_000),
          "normal task list ends",
        ).toBe(true);
        expect(normal.proc.exitCode, "normal task list exit").toBe(0);
        return performance.now() - nativeStarted;
      } finally {
        try {
          normal.proc.terminal?.close();
        } catch {
          // Already closed.
        }
        await Promise.race([normal.proc.exited, sleep(1_000)]).catch(() => {});
      }
    };
    // Warm the caches, then time a read in a real terminal, so the six closing
    // moments span the run instead of guessing fixed delays.
    await timeTaskList();
    const normalMs = await timeTaskList();

    // Six moments from near the start to near the end of the read. Closing the
    // terminal at any of them must end the launcher: by SIGHUP while it runs,
    // or with exit 0 if the read was done when the close landed.
    let closedWhileRunning = 0;
    for (const fraction of [0.05, 0.2, 0.35, 0.5, 0.65, 0.8]) {
      await rm(rig.pidFile, { force: true });
      const child = spawnInTerminal(workspace, rig, ["task", "list", "--json"]);
      let closed = false;
      try {
        await waitFor("native pid", () => readPid(rig.pidFile), 5_000);
        const delay = Math.round(normalMs * fraction);
        if (delay > 0) await sleep(delay);
        if (child.proc.exitCode === null && child.proc.signalCode === null) {
          child.proc.terminal?.close();
          closed = true;
          closedWhileRunning += 1;
        }
        const exited = await waitForExit(child.proc, 5_000);
        expect(exited, `closed at ${delay} ms: launcher ends`).toBe(true);
        if (closed) {
          const endedBy = child.proc.signalCode ?? child.proc.exitCode;
          expect(
            child.proc.signalCode === "SIGHUP" || child.proc.exitCode === 0,
            `closed at ${delay} ms: ended by ${String(endedBy)}`,
          ).toBe(true);
        } else {
          expect(
            child.proc.exitCode,
            `closed at ${delay} ms: already done`,
          ).toBe(0);
        }
      } finally {
        try {
          if (child.proc.exitCode === null && child.proc.signalCode === null)
            child.proc.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        try {
          child.proc.terminal?.close();
        } catch {
          // Already closed.
        }
        await Promise.race([child.proc.exited, sleep(1_000)]).catch(() => {});
      }
    }
    expect(
      closedWhileRunning,
      "the terminal was closed while task list was still running",
    ).toBeGreaterThan(0);
  },
);

ptyTest(
  "SIGKILL to the launcher only during task, edit, planning and question writes lets the held write finish",
  async () => {
    const workspace = await sharedWorkspace();
    const rig = await sharedRig();
    for (const operation of OPERATIONS)
      await runTerminalShot(workspace, rig, operation, "sigkill-launcher");
  },
);

ptyTest(
  "two Ctrl-Cs quickly after each other leave no half-written file and no lock",
  async () => {
    const workspace = await sharedWorkspace();
    const rig = await sharedRig();
    for (const operation of OPERATIONS)
      await runTerminalShot(workspace, rig, operation, "double-ctrl-c");
  },
);

test.skipIf(!POSIX)(
  "SIGKILL to the launcher off a terminal during task, edit, planning and question writes lets the held write finish",
  async () => {
    const workspace = await sharedWorkspace();
    const rig = await sharedRig();
    for (const operation of OPERATIONS) {
      const lockPath = lockFor(operation, workspace);
      let counted = false;
      for (let attempt = 0; attempt < 8 && !counted; attempt += 1) {
        expect(existsSync(lockPath), `${operation} starts clean`).toBe(false);
        await rm(rig.pidFile, { force: true });
        const n = nextSeq();
        const beforeTitle =
          operation === "task edit"
            ? await currentTaskTitle(workspace)
            : undefined;
        const proc = Bun.spawn(
          ["node", rig.wrapper, ...commandFor(operation, n)],
          {
            cwd: workspace,
            env: ENV,
            stdio: ["ignore", "ignore", "ignore"],
          },
        );
        let nativePid: number | undefined;
        let triggered = false;
        try {
          nativePid = await waitFor(
            "native pid",
            () => readPid(rig.pidFile),
            5_000,
          ).catch(() => undefined);
          if (nativePid === undefined) {
            const exited = await waitForExit(proc, 5_000);
            if (exited && proc.exitCode === 0) continue;
            throw new Error(`${operation}: native pid never appeared`);
          }
          const nativeProcessId = nativePid;
          const outcome = await triggerWhenLockExists(
            proc,
            lockPath,
            "sigkill-launcher",
          );
          if (outcome === "miss") {
            const exited = await waitForExit(proc, 5_000);
            if (exited && proc.exitCode === 0) continue;
            throw new Error(`${operation}: ended before the lock was seen`);
          }
          triggered = true;
          counted = true;
          const lockGone = await waitFor(
            "lock gone",
            () => (existsSync(lockPath) ? undefined : true),
            5_000,
          ).catch(() => false);
          expect(lockGone, `${operation} lock gone within 5s`).toBe(true);
          expect(await waitForExit(proc, 5_000)).toBe(true);
          expect(proc.signalCode, `${operation} launcher signal`).toBe(
            "SIGKILL",
          );
          const nativeGone = await waitFor(
            "native dead",
            () => (alive(nativeProcessId) ? undefined : true),
            5_000,
          ).catch(() => false);
          expect(nativeGone, `${operation} no process left`).toBe(true);
          expect(
            await collectTmpFiles(join(workspace, ".opum/tasks")),
            `${operation} tmp`,
          ).toEqual([]);
          expect(
            await parseEveryRecord(join(workspace, ".opum/tasks")),
            `${operation} records`,
          ).toBeGreaterThan(0);
          expect(
            await operationState(operation, workspace, n, beforeTitle),
            `${operation} write complete or not begun`,
          ).not.toBe("other");
          await expectNextWriteWorks(workspace, operation, nextSeq());
        } finally {
          if (!triggered) {
            try {
              if (proc.exitCode === null && proc.signalCode === null)
                proc.kill("SIGKILL");
            } catch {
              // Already gone.
            }
          }
          if (nativePid !== undefined && alive(nativePid)) {
            try {
              process.kill(nativePid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
          await Promise.race([proc.exited, sleep(1_000)]).catch(() => {});
        }
      }
      expect(counted, `${operation}: no shot caught the lock`).toBe(true);
    }
  },
  120_000,
);

async function makeFixtureCwd(): Promise<string> {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "otsk714-fixture-cwd-")),
  );
  await mkdir(join(dir, ".opum/tasks/tasks"), { recursive: true });
  return dir;
}

function spawnFixture(rig: Rig, cwd: string, mode: string) {
  return Bun.spawn(["node", rig.wrapper, "__otsk714_fixture__", mode], {
    cwd,
    env: ENV,
    stdio: ["ignore", "ignore", "ignore"],
  });
}

async function waitForReady(cwd: string): Promise<void> {
  await waitFor(
    "fixture ready",
    async () => {
      try {
        await readFile(join(cwd, "ready"), "utf8");
        return true;
      } catch {
        return undefined;
      }
    },
    10_000,
  );
}

test.skipIf(!POSIX)(
  "a write that hangs while holding the lock is still killed after the 2000 ms drain limit",
  async () => {
    const rig = await sharedRig();
    const cwd = await makeFixtureCwd();
    const lockPath = join(cwd, ".opum/tasks/tasks/.write.lock");
    await rm(rig.pidFile, { force: true });
    const proc = spawnFixture(rig, cwd, "hold");
    let nativePid: number | undefined;
    try {
      nativePid = await waitFor("native pid", () => readPid(rig.pidFile));
      await waitForReady(cwd);
      expect(existsSync(lockPath)).toBe(true);
      const started = performance.now();
      process.kill(proc.pid, "SIGKILL");
      await proc.exited;
      const dead = await waitFor(
        "native to die after the drain limit",
        () => (alive(nativePid as number) ? undefined : true),
        6_000,
      ).catch(() => false);
      const elapsed = performance.now() - started;
      expect(dead).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(1_800);
      expect(elapsed).toBeLessThan(5_000);
      // The hung write never released its lock; the kill leaves it in place.
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      if (nativePid !== undefined && alive(nativePid)) {
        try {
          process.kill(nativePid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await rm(cwd, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!POSIX)(
  "with no lock held the watcher kills at once, and waiting for a foreign lock holds zero",
  async () => {
    const rig = await sharedRig();

    const idleCwd = await makeFixtureCwd();
    await rm(rig.pidFile, { force: true });
    const idle = spawnFixture(rig, idleCwd, "idle");
    let idlePid: number | undefined;
    try {
      idlePid = await waitFor("native pid", () => readPid(rig.pidFile));
      await waitForReady(idleCwd);
      const started = performance.now();
      process.kill(idle.pid, "SIGKILL");
      await idle.exited;
      const dead = await waitFor(
        "idle native to die",
        () => (alive(idlePid as number) ? undefined : true),
        3_000,
      ).catch(() => false);
      expect(dead).toBe(true);
      expect(performance.now() - started).toBeLessThan(1_500);
    } finally {
      if (idlePid !== undefined && alive(idlePid)) {
        try {
          process.kill(idlePid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await rm(idleCwd, { recursive: true, force: true });
    }

    const waitCwd = await makeFixtureCwd();
    const foreignLock = join(waitCwd, ".opum/tasks/tasks/.write.lock");
    await mkdir(foreignLock, { recursive: true });
    await rm(rig.pidFile, { force: true });
    const waiting = spawnFixture(rig, waitCwd, "wait");
    let waitPid: number | undefined;
    try {
      waitPid = await waitFor("native pid", () => readPid(rig.pidFile));
      await waitForReady(waitCwd);
      await sleep(100);
      expect(existsSync(foreignLock)).toBe(true);
      const started = performance.now();
      process.kill(waiting.pid, "SIGKILL");
      await waiting.exited;
      const dead = await waitFor(
        "waiting native to die",
        () => (alive(waitPid as number) ? undefined : true),
        3_000,
      ).catch(() => false);
      expect(dead).toBe(true);
      expect(performance.now() - started).toBeLessThan(1_500);
      expect(existsSync(foreignLock)).toBe(true);
    } finally {
      if (waitPid !== undefined && alive(waitPid)) {
        try {
          process.kill(waitPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await rm(waitCwd, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!POSIX)(
  "a wrapper killed before armLifeline lets the late-armed watcher read the closed pipe and kill",
  async () => {
    const rig = await sharedRig();
    const cwd = await makeFixtureCwd();
    await rm(rig.pidFile, { force: true });
    const proc = spawnFixture(rig, cwd, "late");
    let nativePid: number | undefined;
    try {
      nativePid = await waitFor("native pid", () => readPid(rig.pidFile));
      await sleep(100);
      expect(alive(nativePid), "unarmed native alive before arming").toBe(true);
      process.kill(proc.pid, "SIGKILL");
      await proc.exited;
      const dead = await waitFor(
        "late native to die after arming",
        () => (alive(nativePid as number) ? undefined : true),
        8_000,
      ).catch(() => false);
      expect(dead).toBe(true);
    } finally {
      if (nativePid !== undefined && alive(nativePid)) {
        try {
          process.kill(nativePid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await rm(cwd, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!POSIX)(
  "a watcher source that throws, and a Worker constructor that throws, each print one stderr line and the command goes on",
  async () => {
    const rig = await sharedRig();
    const cases: readonly {
      readonly mode: string;
      readonly reason: string;
      readonly armed: boolean;
    }[] = [
      { mode: "throw", reason: "watcher-start-boom", armed: true },
      { mode: "constructor", reason: "worker-ctor-boom", armed: false },
    ];
    for (const entry of cases) {
      const proc = Bun.spawn(
        [process.execPath, rig.startErrorFixture, entry.mode],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: ENV,
        },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(exitCode, entry.mode).toBe(0);
      expect(JSON.parse(stdout), entry.mode).toEqual({ armed: entry.armed });
      const lines = stderr
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      expect(lines, entry.mode).toHaveLength(1);
      expect(lines[0], entry.mode).toContain(
        "the protection against left-over processes did not start",
      );
      expect(lines[0], entry.mode).toContain(entry.reason);
      expect(stdout, entry.mode).not.toContain(
        "protection against left-over processes",
      );
    }

    const workspace = await sharedWorkspace();
    const proc = Bun.spawn(
      [
        process.execPath,
        "--preload",
        rig.throwWorkerPreload,
        MAIN,
        "task",
        "list",
        "--json",
      ],
      {
        cwd: workspace,
        env: { ...ENV, OPUM_TASKS_LIFELINE: `${process.pid}:own` },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stdout).not.toContain("protection against left-over processes");
    const lines = stderr
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      "the protection against left-over processes did not start",
    );
    expect(lines[0]).toContain("worker-ctor-boom");
  },
  30_000,
);

test("check accepts a left-over .tmp in the task folder and does not read it as a task", async () => {
  const workspace = await sharedWorkspace();
  const tasksDirectory = join(workspace, ".opum/tasks/tasks");
  const malformed = join(tasksDirectory, `T-5.${crypto.randomUUID()}.tmp`);
  const ghost = join(tasksDirectory, `T-7701.${crypto.randomUUID()}.tmp`);
  await writeFile(malformed, '{"id":"T-5","title":\n', "utf8");
  await writeFile(
    ghost,
    `${JSON.stringify({ ...createTask("T-7701", { title: "tmp ghost" }), id: "T-7701" })}\n`,
    "utf8",
  );
  try {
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
    expect(() => JSON.parse(check.stdout)).not.toThrow();
    const list = await runQuest(workspace, ["task", "list", "--json"]);
    expect({ exitCode: list.exitCode, stderr: list.stderr }).toEqual({
      exitCode: 0,
      stderr: "",
    });
    expect(list.stdout).not.toContain("tmp ghost");
    expect(list.stdout).not.toContain("T-7701");

    const add = Bun.spawnSync(["git", "add", "-A", ".opum/tasks"], {
      cwd: workspace,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(add.exitCode).toBe(0);
    const commit = Bun.spawnSync(["git", "commit", "-qm", "tmp leftover"], {
      cwd: workspace,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(commit.exitCode).toBe(0);
    const baseCheck = await runQuest(workspace, [
      "check",
      "--continuity",
      "--base",
      "HEAD",
      "--json",
    ]);
    expect({
      exitCode: baseCheck.exitCode,
      stderr: baseCheck.stderr,
    }).toEqual({ exitCode: 0, stderr: "" });
    const baseList = await runQuest(workspace, ["task", "list", "--json"]);
    expect({ exitCode: baseList.exitCode, stderr: baseList.stderr }).toEqual({
      exitCode: 0,
      stderr: "",
    });
    expect(baseList.stdout).not.toContain("tmp ghost");
  } finally {
    await rm(malformed, { force: true });
    await rm(ghost, { force: true });
  }
}, 120_000);

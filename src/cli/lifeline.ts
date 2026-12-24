import { writeLockCounter } from "../application/write-lock-counter.ts";
import {
  planStart,
  type StartPlan,
} from "../application/process/start-program.ts";

/**
 * OTSK-571 / DEC-282 (a2) item 2: the native half of the wrapper's lifeline.
 *
 * The wrapper (bin/opum-tasks.cjs) keeps the parent end of a pipe whose other
 * end is this process's fd 3. When the wrapper dies by ANY signal, including
 * SIGKILL, fd 3 reads EOF and this process takes its descendants, and in own
 * mode its whole group, down with it.
 *
 * Armed only when OPUM_TASKS_LIFELINE is "<pid>:<own|shared>" and <pid> is OUR
 * parent: a nested opum-tasks run, or a variable a person set, never arms it on
 * a stray fd 3. The variable is deleted before anything can spawn.
 *
 * The watcher is a Worker, because this thread can be blocked in a synchronous
 * call (git runs under spawnSync) and would never see the EOF. It is built from
 * a Blob URL so no second compile entrypoint, and so no release-script change,
 * is needed. `net.Socket` on fd 3 never sees the EOF under Bun;
 * `createReadStream` does.
 *
 * OTSK-714: the watcher shares one `SharedArrayBuffer` counter with
 * src/ports/write-lock.ts (via src/application/write-lock-counter.ts, because
 * cli may import only application). When the pipe closes, the watcher lets a
 * write that holds the lock finish for at most
 * WRITE_LOCK_DRAIN_MILLISECONDS (2000 ms, polled every 5 ms) before it kills
 * exactly as before; with no lock held it does not wait at all. The write-lock
 * module marks the counter closed atomically on EOF so no second acquire can
 * begin after the last hold falls. A failure to start the protection (a
 * synchronous Worker construction error or the watcher's error event) prints
 * one line on stderr naming the reason and the command goes on; the lifeline
 * is then inert. It never writes stdout, never spawns another process, never
 * creates a file, and reads no new environment variable.
 *
 * Residuals, stated rather than hidden:
 *   - pid reuse between the descendant walk and the signal: a descendant that
 *     exits in that window can have its pid reused by an unrelated process of
 *     the same user, which would then be stopped or killed. The window is tiny.
 *   - a double-forked daemon that is reparented to pid 1 is no longer our
 *     descendant, so in shared mode it escapes (own mode reaches it only when it
 *     stayed in the native's group).
 *   - the invariant that no module may spawn a process at import time before
 *     armLifeline() runs: the variable is deleted there, and it is this module
 *     being the FIRST import of main.ts that captures the launch parent early.
 *   - a SIGKILL of this process while it reaps: see THE GAP at reap (OTSK-714).
 */

/** The parent at the moment this module is evaluated, before the rest of the
 * import graph runs. If the wrapper dies while the graph is still loading, this
 * native is reparented and `process.ppid` no longer names it; the captured value
 * still does, so the lifeline arms and reads the already-closed pipe's EOF. */
const LAUNCH_PARENT = process.ppid;
/** How long a write that holds the lock may finish once the pipe closes. */
export const WRITE_LOCK_DRAIN_MILLISECONDS = 2000;
const WRITE_LOCK_DRAIN_POLL_MILLISECONDS = 5;
const WATCHER_SOURCE = String.raw`
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const own = __OWN__;
const drainMilliseconds = __DRAIN_MS__;
const drainPollMilliseconds = __DRAIN_POLL_MS__;
const psStart = __PS_PLAN__;
function heldCount(value) {
  return value >= 0 ? value : -value - 1;
}
function closeCounter(counter) {
  // Turn the shared cell negative atomically: after this CAS no acquire can
  // raise the count, and the returned value is the holds already in flight.
  for (;;) {
    const value = Atomics.load(counter, 0);
    if (value < 0) return heldCount(value);
    if (Atomics.compareExchange(counter, 0, value, -value - 1) === value)
      return value;
  }
}
function waitForHeldWrites(counter) {
  let held = closeCounter(counter);
  const deadline = Date.now() + drainMilliseconds;
  while (held > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const observed = Atomics.load(counter, 0);
    Atomics.wait(
      counter,
      0,
      observed,
      Math.min(drainPollMilliseconds, remaining),
    );
    held = heldCount(Atomics.load(counter, 0));
  }
}
function processTable() {
  // [pid, ppid] for every process. Linux reads /proc directly, so the walk does
  // not depend on procps being installed; other platforms ask ps, and the ps
  // process itself is excluded from what gets killed.
  if (process.platform === "linux") {
    const rows = [];
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync("/proc/" + name + "/stat", "utf8");
        // "pid (comm) state ppid ...": comm may hold spaces and parentheses.
        const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        rows.push([Number(name), Number(rest[1])]);
      } catch {}
    }
    return { rows, self: 0 };
  }
  // Programs are started by their full path.
  const listing = spawnSync(psStart.argv[0], psStart.argv.slice(1), {
    encoding: "utf8",
    env: psStart.env,
    ...(psStart.windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
  });
  const rows = [];
  for (const line of String(listing.stdout).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) rows.push([Number(match[1]), Number(match[2])]);
  }
  return { rows, self: listing.pid };
}
function descendants(root) {
  const { rows, self } = processTable();
  const children = new Map();
  for (const [pid, parent] of rows) {
    if (pid === self) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const ordered = [];
  const walk = (pid) => {
    for (const child of children.get(pid) ?? []) {
      walk(child);
      ordered.push(child);
    }
  };
  walk(root);
  return ordered;
}
function reap() {
  // Both modes walk descendants: a child started detached (its own group) is out
  // of reach of the group kill but its ppid is still this process.
  //
  // WHY IT FREEZES. Two things must not happen while we look for processes:
  //  (a) Killing a child unblocks this process's main thread, which waits for it
  //      in a synchronous call and then starts the next one. A stopped child does
  //      not unblock it. So no walk may lie between the first SIGKILL and our own
  //      death: with 5 ms there, a new child was left in 19 of 20 runs (measured
  //      in opum-context, OCTX-953).
  //  (b) A descendant can start a child after the walk has read the table. Once
  //      that descendant is dead its child names pid 1 as its parent, and no later
  //      walk from here finds it. A stopped descendant starts nothing and stays
  //      the parent, so the next walk finds the child.
  // Hence: SIGSTOP, walk again until nothing is new, then SIGKILL the tree and this
  // process in one go, with no walk in between.
  //
  // THE GAP THAT REMAINS (OTSK-714). From the first SIGSTOP to the last SIGKILL,
  // which is at least one walk, a SIGKILL of THIS process leaves the descendants
  // stopped so far stopped for ever: nobody is left to kill or to continue them.
  // (b) needs a walk while they are stopped, so no order of these steps closes it.
  // The shipped launchers do not run this code themselves, so the launcher's sweep
  // of our group does not meet a reaper there.
  const frozen = new Set();
  try {
    for (let round = 0; round < 5; round++) {
      const fresh = descendants(process.pid).filter((pid) => !frozen.has(pid));
      if (fresh.length === 0) break;
      for (const pid of fresh) { frozen.add(pid); try { process.kill(pid, "SIGSTOP"); } catch {} }
    }
  } finally {
    // A throw while walking (an unreadable /proc, say) must never leave a
    // descendant SIGSTOPped: the kill phase always runs.
    for (const pid of frozen) { try { process.kill(pid, "SIGKILL"); } catch {} }
    // Own mode: the group is ours alone. Shared mode: it is the caller's, and
    // killing it would kill the caller.
    if (own) { try { process.kill(-process.pid, "SIGKILL"); } catch {} }
    try { process.kill(process.pid, "SIGKILL"); } catch {}
  }
  process.exit(1);
}
let started = false;
function begin(counter) {
  if (started) return;
  started = true;
  const lifeline = createReadStream("", { fd: 3, autoClose: true });
  lifeline.on("data", () => {});
  lifeline.on("error", () => {});
  lifeline.on("close", () => {
    waitForHeldWrites(counter);
    reap();
  });
}
self.onmessage = (event) => {
  begin(new Int32Array(event.data));
};
`;

function rawStartErrorReason(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  if (reason !== null && typeof reason === "object") {
    const record = reason as {
      message?: unknown;
      error?: unknown;
      reason?: unknown;
    };
    if (typeof record.message === "string" && record.message.length > 0)
      return record.message;
    if (record.error !== undefined) return rawStartErrorReason(record.error);
    if (typeof record.reason === "string") return record.reason;
  }
  return String(reason);
}

function startErrorReason(reason: unknown): string {
  const raw = rawStartErrorReason(reason);
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const errorLine = lines.find((line) => /^error:\s*/iu.test(line));
  const chosen = errorLine
    ? errorLine.replace(/^error:\s*/iu, "")
    : (lines[0] ?? "");
  return chosen.replace(/\s+/gu, " ").trim() || "unknown reason";
}

function reportStartError(reason: unknown): void {
  process.stderr.write(
    `Warning: the protection against left-over processes did not start: ${startErrorReason(reason)}\n`,
  );
}

function watcherProcessPlan(): StartPlan {
  const args = ["-A", "-o", "pid=,ppid="];
  if (process.platform === "linux") return { argv: ["", ...args], env: {} };
  const command = process.platform === "darwin" ? "/bin/ps" : "ps";
  try {
    return planStart(command, args);
  } catch {
    return { argv: [command, ...args], env: {} };
  }
}

export function armLifeline(
  env: NodeJS.ProcessEnv = process.env,
  parentPid: number = LAUNCH_PARENT,
  platform: string = process.platform,
  watcherSource: string = WATCHER_SOURCE,
): boolean {
  const value = env.OPUM_TASKS_LIFELINE;
  delete env.OPUM_TASKS_LIFELINE;
  const match = /^(\d+):(own|shared)$/.exec(value ?? "");
  if (!match || Number(match[1]) !== parentPid || platform === "win32")
    return false;
  const ps = watcherProcessPlan();
  const source = watcherSource
    .replace("__OWN__", String(match[2] === "own"))
    .replace("__DRAIN_MS__", String(WRITE_LOCK_DRAIN_MILLISECONDS))
    .replace("__DRAIN_POLL_MS__", String(WRITE_LOCK_DRAIN_POLL_MILLISECONDS))
    .replace("__PS_PLAN__", () => JSON.stringify(ps));
  let worker: Worker;
  try {
    worker = new Worker(
      URL.createObjectURL(new Blob([source], { type: "text/javascript" })),
    );
  } catch (error) {
    reportStartError(error);
    return false;
  }
  let reported = false;
  // A worker that fails to load must not take the run down with it; the
  // lifeline is then inert, and the failure is named on stderr once.
  worker.onerror = (event: ErrorEvent) => {
    if (reported) return;
    reported = true;
    reportStartError(event);
  };
  try {
    worker.postMessage(writeLockCounter.buffer);
    // Bun's Worker has unref(); the web Worker typing does not declare it.
    (worker as unknown as { unref(): void }).unref();
  } catch (error) {
    if (!reported) {
      reported = true;
      reportStartError(error);
    }
    try {
      worker.terminate();
    } catch {
      // The worker is already gone.
    }
    return false;
  }
  return true;
}

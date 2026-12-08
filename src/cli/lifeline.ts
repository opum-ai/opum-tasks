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
 */

/** The parent at the moment this module is evaluated, before the rest of the
 * import graph runs. If the wrapper dies while the graph is still loading, this
 * native is reparented and `process.ppid` no longer names it; the captured value
 * still does, so the lifeline arms and reads the already-closed pipe's EOF. */
const LAUNCH_PARENT = process.ppid;
const WATCHER_SOURCE = String.raw`
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const own = __OWN__;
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
  // An absolute path on darwin, so a poisoned PATH cannot name the kill set.
  const listing = spawnSync(process.platform === "darwin" ? "/bin/ps" : "ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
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
  // of reach of the group kill but its ppid is still this process. Killing a
  // leaf first would unblock this process's main thread, which would then start
  // the next child before we die, so freeze the whole tree first (SIGSTOP,
  // repeated until the walk finds nothing new), then SIGKILL it and this
  // process in one go, with no re-walk in between.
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
const lifeline = createReadStream("", { fd: 3, autoClose: true });
lifeline.on("data", () => {});
lifeline.on("error", () => {});
lifeline.on("close", reap);
`;

export function armLifeline(
  env: NodeJS.ProcessEnv = process.env,
  parentPid: number = LAUNCH_PARENT,
  platform: string = process.platform,
): boolean {
  const value = env.OPUM_TASKS_LIFELINE;
  delete env.OPUM_TASKS_LIFELINE;
  const match = /^(\d+):(own|shared)$/.exec(value ?? "");
  if (!match || Number(match[1]) !== parentPid || platform === "win32")
    return false;
  const source = WATCHER_SOURCE.replace("__OWN__", String(match[2] === "own"));
  try {
    const worker = new Worker(
      URL.createObjectURL(new Blob([source], { type: "text/javascript" })),
    );
    // A worker that fails to load must not take the run down with it; the
    // lifeline is then inert, which is the pre-change behaviour.
    worker.onerror = () => {};
    // Bun's Worker has unref(); the web Worker typing does not declare it.
    (worker as unknown as { unref(): void }).unref();
  } catch {
    return false;
  }
  return true;
}

import { mkdir, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { COMMAND_NAME } from "../domain/command-name.ts";

/**
 * OTSK-714: the one mkdir-based write lock shared by the task, planning and
 * question stores. It lives in `ports/` because both the application layer
 * (`LocalTaskRepository`) and the adapter layer (`LocalPlanningRepository`,
 * `LocalQuestionRepository`) use it, and the layer check permits each of them
 * to import `ports/` but neither to import the other.
 *
 * The module owns three things:
 *
 *  - `acquireWriteLock` / `releaseWriteLock`, the same `mkdir` lock every store
 *    used before, with its existing wait budget supplied by the caller;
 *  - the signal guard (SIGINT, SIGTERM, SIGHUP). A signal that arrives while
 *    the process is WAITING for the lock ends the wait at once: the lock was
 *    not held, so the process dies by that signal immediately. A signal that
 *    arrives while a lock is HELD is only remembered: the write finishes, the
 *    lock is released, the handlers are removed, and the process then kills
 *    itself with that same signal, so the exit status is what it was before.
 *    Handlers are removed on every way out, including errors. Nested locks in
 *    one process are counted, so an outer lock keeps the guard alive while an
 *    inner one (for example a planning write inside a task transaction)
 *    acquires and releases;
 *  - `WriteLockHeldError` and its hint. A lock that cannot be taken is a typed
 *    conflict, never silently treated as a revision conflict and never
 *    removed automatically.
 *
 * OTSK-714: `writeLockCounter` is one `SharedArrayBuffer` cell shared with the
 * lifeline Worker (src/cli/lifeline.ts) and with the signal guard, so one
 * count serves both. It is raised BEFORE every `mkdir` attempt, so there is no
 * moment where the lock folder exists and the count is still zero, and lowered
 * at once when the attempt fails. While this process only waits for a lock
 * another process holds, the count is zero. The cell is non-negative while the
 * launcher pipe is open; when the pipe closes the watcher turns it negative
 * (encoding how many holds are still finishing as `-count - 1`), so no new
 * acquire can begin after the close and the watcher can kill as soon as the
 * last hold is gone.
 */

const LOCK_POLL_MILLISECONDS = 5;
const LOCK_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type LockSignal = (typeof LOCK_SIGNALS)[number];

/**
 * Shared with the lifeline Worker through `postMessage`. Non-negative values
 * are the number of write-lock holds while the launcher pipe is open; negative
 * values mean the pipe closed with `-value - 1` holds still finishing. The
 * single-word encoding makes the close-versus-acquire race atomic: an acquire
 * CASes a non-negative value upward, and the watcher CASes a non-negative value
 * negative, so whichever lands first decides whether that acquire began before
 * the close or is refused.
 */
export const writeLockCounter = new Int32Array(new SharedArrayBuffer(4));

function heldLockCount(value: number): number {
  return value >= 0 ? value : -value - 1;
}

/** Number of lock holds, including an `mkdir` attempt currently in flight. */
export function writeLocksHeld(): number {
  return heldLockCount(Atomics.load(writeLockCounter, 0));
}

/** Raises the hold count before an `mkdir` attempt. False once the pipe closed. */
function raiseLockHold(): boolean {
  for (;;) {
    const current = Atomics.load(writeLockCounter, 0);
    if (current < 0) return false;
    if (
      Atomics.compareExchange(writeLockCounter, 0, current, current + 1) ===
      current
    )
      return true;
  }
}

/** Lowers one hold, whether the pipe is open or already closed. */
function lowerLockHold(): void {
  for (;;) {
    const current = Atomics.load(writeLockCounter, 0);
    if (current === 0 || current === -1) return;
    const next = current > 0 ? current - 1 : current + 1;
    if (
      Atomics.compareExchange(writeLockCounter, 0, current, next) === current
    ) {
      Atomics.notify(writeLockCounter, 0);
      return;
    }
  }
}

let operationsInFlight = 0;
let pendingSignal: LockSignal | null = null;
const installedSignalHandlers = new Map<LockSignal, () => void>();
const waiters = new Set<() => void>();

function wakeWaiters(): void {
  for (const wake of Array.from(waiters)) wake();
}

function handleSignal(signal: LockSignal): void {
  if (pendingSignal === null) pendingSignal = signal;
  if (writeLocksHeld() === 0) wakeWaiters();
}

function installSignalHandlers(): void {
  if (installedSignalHandlers.size > 0) return;
  for (const signal of LOCK_SIGNALS) {
    const handler = () => handleSignal(signal);
    try {
      process.on(signal, handler);
      installedSignalHandlers.set(signal, handler);
    } catch {
      // The platform does not support this signal.
    }
  }
}

function removeSignalHandlers(): void {
  for (const [signal, handler] of installedSignalHandlers) {
    try {
      process.removeListener(signal, handler);
    } catch {
      // The platform does not support this signal.
    }
  }
  installedSignalHandlers.clear();
}

function beginOperation(): void {
  operationsInFlight += 1;
  if (operationsInFlight === 1) installSignalHandlers();
}

/**
 * Ends one acquire/release lifecycle. When it was the last one the signal
 * handlers are removed synchronously and a remembered signal, if any, is
 * returned so its caller can re-raise it with nothing asynchronous in between.
 */
function finishOperation(): LockSignal | null {
  operationsInFlight -= 1;
  if (operationsInFlight > 0) return null;
  removeSignalHandlers();
  const signal = pendingSignal;
  pendingSignal = null;
  return signal;
}

function terminateBySignal(signal: LockSignal): void {
  process.kill(process.pid, signal);
}

function waitForPoll(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => {
    let timer: ReturnType<typeof setTimeout>;
    const wake = (): void => {
      clearTimeout(timer);
      waiters.delete(wake);
      resolvePromise();
    };
    timer = setTimeout(() => {
      waiters.delete(wake);
      resolvePromise();
    }, milliseconds);
    waiters.add(wake);
  });
}

class WriteLockInterruptedError extends Error {
  constructor(signal: LockSignal | "lifeline_closed") {
    super(`write_lock_interrupted: ${signal}`);
    this.name = "WriteLockInterruptedError";
  }
}

function formatLockAge(milliseconds: number): string {
  const age = Math.max(0, milliseconds);
  const seconds = age / 1000;
  if (seconds < 1) return `${Math.round(age)}ms`;
  if (seconds < 60)
    return `${seconds < 10 ? seconds.toFixed(1).replace(/\.0$/u, "") : String(Math.round(seconds))}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round(seconds % 60);
  return remainder === 0 ? `${minutes}m` : `${minutes}m ${remainder}s`;
}

/**
 * A write lock folder could not be taken within the command's wait budget. A
 * conflict (exit 5) like `IdAllocationLockTimeoutError`, and handled beside it
 * in `src/cli/main.ts`. Nothing was changed and the folder is never removed
 * automatically; its mtime is the best available "since when".
 */
export class WriteLockHeldError extends Error {
  constructor(
    readonly lockPath: string,
    readonly lockSince: string | null,
    readonly lockAgeMilliseconds: number | null,
    /** What the command had done. A command that wrote before it met the
     * lock says so here. */
    done: string = "Nothing was changed",
  ) {
    const sinceClause =
      lockSince === null || lockAgeMilliseconds === null
        ? ""
        : ` It has been there since ${lockSince} (${formatLockAge(lockAgeMilliseconds)} ago).`;
    super(
      `write_lock_held: ${done}; another write holds the lock or was cut off. The lock folder is ${lockPath}.${sinceClause}`,
    );
    this.name = "WriteLockHeldError";
  }

  /** The same held lock, met after the command had already written `done`. */
  after(done: string): WriteLockHeldError {
    return new WriteLockHeldError(
      this.lockPath,
      this.lockSince,
      this.lockAgeMilliseconds,
      done,
    );
  }
}

export function writeLockHeldHint(error: WriteLockHeldError): string {
  return `Try the command once more. If the lock folder ${error.lockPath} is still there afterwards, remove that folder only when no other \`${COMMAND_NAME}\` command is running. \`${COMMAND_NAME} task edit-batch\` removes by itself a task lock that a dead \`task edit-batch\` on this computer left.`;
}

async function readLockSince(lockPath: string): Promise<number | null> {
  try {
    return (await stat(lockPath)).mtimeMs;
  } catch {
    // The folder vanished between the failed attempt and this stat (or cannot
    // be stat'd): leave "since when" out rather than crash on a timeout report.
    return null;
  }
}

export async function acquireWriteLock(
  lockPath: string,
  waitMilliseconds: number,
): Promise<void> {
  const resolvedLockPath = resolve(lockPath);
  const deadline = Date.now() + waitMilliseconds;
  beginOperation();
  let operationFinished = false;
  const finishWithoutLock = (): LockSignal | null => {
    if (operationFinished) return null;
    operationFinished = true;
    return finishOperation();
  };
  const abortWait = (signal: LockSignal): never => {
    const signalToRaise = finishWithoutLock();
    if (signalToRaise !== null) terminateBySignal(signalToRaise);
    throw new WriteLockInterruptedError(signal);
  };
  const abortClosed = (): never => {
    const signalToRaise = finishWithoutLock();
    if (signalToRaise !== null) terminateBySignal(signalToRaise);
    throw new WriteLockInterruptedError("lifeline_closed");
  };
  try {
    while (Date.now() < deadline) {
      if (pendingSignal !== null && writeLocksHeld() === 0)
        abortWait(pendingSignal);
      // Raised BEFORE the mkdir attempt: the count is never zero while the
      // lock folder exists, and lowered at once if this attempt fails.
      if (!raiseLockHold()) abortClosed();
      try {
        await mkdir(lockPath);
        // The mkdir succeeded, so this call holds the lock. A signal that
        // arrived while the mkdir was in flight is remembered like any other
        // held-lock signal: the write finishes, this lock is released, and
        // the handler re-raises the signal in release.
        operationFinished = true;
        return;
      } catch (error) {
        lowerLockHold();
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (pendingSignal !== null && writeLocksHeld() === 0)
        abortWait(pendingSignal);
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await waitForPoll(Math.min(LOCK_POLL_MILLISECONDS, remaining));
    }
    if (pendingSignal !== null && writeLocksHeld() === 0)
      abortWait(pendingSignal);
    const lockSinceMilliseconds = await readLockSince(resolvedLockPath);
    throw new WriteLockHeldError(
      resolvedLockPath,
      lockSinceMilliseconds === null
        ? null
        : new Date(lockSinceMilliseconds).toISOString(),
      lockSinceMilliseconds === null
        ? null
        : Math.max(0, Date.now() - lockSinceMilliseconds),
    );
  } finally {
    if (!operationFinished) {
      operationFinished = true;
      const signalToRaise = finishOperation();
      if (signalToRaise !== null) terminateBySignal(signalToRaise);
    }
  }
}

export async function releaseWriteLock(lockPath: string): Promise<void> {
  let releaseError: unknown;
  try {
    await rm(lockPath, { recursive: true, force: true });
  } catch (error) {
    releaseError = error;
  }
  lowerLockHold();
  const signalToRaise = finishOperation();
  if (signalToRaise !== null) terminateBySignal(signalToRaise);
  if (releaseError !== undefined) throw releaseError;
}

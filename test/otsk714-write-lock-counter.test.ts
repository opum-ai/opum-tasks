import { afterAll, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * OTSK-714 point 10: the shared write-lock counter is raised BEFORE every
 * `mkdir` attempt, lowered at once when the attempt fails (so a process that
 * only waits for another process's lock holds zero), and closed atomically
 * once the lifeline pipe closes so no later acquire can begin.
 *
 * `node:fs/promises` is mocked before write-lock is imported so the `mkdir`
 * call itself can pause while the folder exists, which is the exact window a
 * "raised after mkdir" implementation would leave uncovered.
 */

const realMkdir = fsPromises.mkdir;
const realRm = fsPromises.rm;
const realMkdtemp = fsPromises.mkdtemp;

type MkdirArgs = Parameters<typeof realMkdir>;
type MkdirHook = (...args: MkdirArgs) => ReturnType<typeof realMkdir>;

let mkdirHook: MkdirHook | undefined;

mock.module("node:fs/promises", () => ({
  ...fsPromises,
  mkdir: (...args: MkdirArgs) => {
    if (mkdirHook !== undefined) return mkdirHook(...args);
    return realMkdir(...args);
  },
}));

const writeLock = await import("../src/ports/write-lock.ts");

afterAll(() => {
  mock.restore();
});

test("the counter is raised before mkdir returns and lowered after the lock folder is removed", async () => {
  const root = await realMkdtemp(join(tmpdir(), "otsk714-counter-raise-"));
  try {
    const lockPath = join(root, ".write.lock");
    let sawLockFolder: (() => void) | undefined;
    const sawFolder = new Promise<void>((resolve) => {
      sawLockFolder = resolve;
    });
    let releaseMkdir: (() => void) | undefined;
    const mkdirGate = new Promise<void>((resolve) => {
      releaseMkdir = resolve;
    });
    let heldInsideMkdir = -1;
    mkdirHook = async (...args: MkdirArgs) => {
      const result = await realMkdir(...args);
      // Still inside the mkdir promise the write-lock module awaits: a raise
      // placed after `await mkdir` has not run yet and reads zero here.
      heldInsideMkdir = writeLock.writeLocksHeld();
      sawLockFolder?.();
      await mkdirGate;
      return result;
    };
    const acquiring = writeLock.acquireWriteLock(lockPath, 1_000);
    await Promise.race([sawFolder, Bun.sleep(500)]).catch(() => {});
    const folderWasThere = existsSync(lockPath);
    const countWhilePaused = writeLock.writeLocksHeld();
    const countInsideMkdir = heldInsideMkdir;
    releaseMkdir?.();
    await acquiring.catch(() => {});
    mkdirHook = undefined;
    expect(folderWasThere).toBe(true);
    expect(countInsideMkdir).toBe(1);
    expect(countWhilePaused).toBe(1);
    expect(writeLock.writeLocksHeld()).toBe(1);
    await writeLock.releaseWriteLock(lockPath);
    expect(existsSync(lockPath)).toBe(false);
    expect(writeLock.writeLocksHeld()).toBe(0);
  } finally {
    mkdirHook = undefined;
    await realRm(root, { recursive: true, force: true });
  }
});

test("a failed mkdir attempt lowers the counter before the next attempt, and a timed-out wait holds zero", async () => {
  const root = await realMkdtemp(join(tmpdir(), "otsk714-counter-fail-"));
  const lockPath = join(root, ".write.lock");
  await realMkdir(lockPath, { recursive: true });
  const countsAtEntry: number[] = [];
  mkdirHook = async (...args: MkdirArgs) => {
    countsAtEntry.push(writeLock.writeLocksHeld());
    return realMkdir(...args);
  };
  try {
    const error: unknown = await writeLock
      .acquireWriteLock(lockPath, 60)
      .catch((caught: unknown) => caught);
    mkdirHook = undefined;
    expect(error).toBeInstanceOf(writeLock.WriteLockHeldError);
    expect(countsAtEntry.length).toBeGreaterThan(1);
    // Every mkdir attempt starts with exactly the one hold it just raised; an
    // EEXIST attempt that did not lower first would make later entries grow.
    expect(new Set(countsAtEntry)).toEqual(new Set([1]));
    expect(writeLock.writeLocksHeld()).toBe(0);
  } finally {
    mkdirHook = undefined;
    await realRm(root, { recursive: true, force: true });
  }
});

test("once the lifeline pipe is closed an acquire refuses at once and creates no lock, and a held release still closes", async () => {
  const root = await realMkdtemp(join(tmpdir(), "otsk714-counter-closed-"));
  const lockPath = join(root, ".write.lock");
  try {
    await writeLock.acquireWriteLock(lockPath, 1_000);
    expect(writeLock.writeLocksHeld()).toBe(1);
    // The watcher's close transition with one hold in flight: 1 -> -2.
    expect(Atomics.compareExchange(writeLock.writeLockCounter, 0, 1, -2)).toBe(
      1,
    );
    expect(writeLock.writeLocksHeld()).toBe(1);
    await writeLock.releaseWriteLock(lockPath);
    expect(existsSync(lockPath)).toBe(false);
    expect(writeLock.writeLocksHeld()).toBe(0);
    expect(Atomics.load(writeLock.writeLockCounter, 0)).toBe(-1);

    const started = performance.now();
    const error: unknown = await writeLock
      .acquireWriteLock(lockPath, 1_000)
      .catch((caught: unknown) => caught);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(300);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("lifeline_closed");
    expect(existsSync(lockPath)).toBe(false);
    expect(writeLock.writeLocksHeld()).toBe(0);
  } finally {
    Atomics.store(writeLock.writeLockCounter, 0, 0);
    Atomics.notify(writeLock.writeLockCounter, 0);
    await realRm(root, { recursive: true, force: true });
  }
});

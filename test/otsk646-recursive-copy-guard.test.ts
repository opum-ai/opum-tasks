import { afterEach, expect, test } from "bun:test";
import {
  cp as cpCallback,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cp as cpPromise } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

/**
 * OTSK-646. test/fs-link-guard.ts used to state, unconditionally under "Known
 * limit", that a recursive copy (fs.cpSync / fs.cp) reproduces a symlink
 * without calling the patched functions, so the guard could not see it.
 * Measured 2026-12-11 that is a property of the RUNTIME, not of this patch:
 *
 * - on the pinned bun 1.4.2, all three copy forms are REFUSED when the copied
 *   tree carries a link out of root, and the link is not created -- including
 *   the decisive shape where cp is NAMED-imported before the guard, because
 *   bun's copy routes through the patched exports object;
 * - on bun 1.3.14 the same tree copies through unrefused and the link IS
 *   created.
 *
 * These tests pin the pinned-runtime half. The docblock carries the other half
 * and says to re-measure on a runtime bump; running this file on 1.3.14 fails
 * the refusal assertions, which is the intended signal rather than a flake.
 *
 * The source tree's outside link is made with ln(1): creating it through fs is
 * exactly what the guard (correctly) refuses.
 */
const repository = join(import.meta.dir, "..");
const guard = join(repository, "test", "fs-link-guard.ts");
const outside = "/bin/sh";

const created: string[] = [];
function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), "otsk646-"));
  created.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of created) {
    rmSync(directory, { recursive: true, force: true });
  }
  created.length = 0;
});

/** A source directory whose one link points outside both allowed roots. */
function sourceWithOutsideLink(): string {
  // Precondition, independent of the guard: the link target is out of root.
  const resolved = realpathSync(outside);
  expect(resolved.startsWith(`${realpathSync(tmpdir())}${sep}`)).toBe(false);
  expect(resolved.startsWith(`${realpathSync(repository)}${sep}`)).toBe(false);

  const source = join(temporary(), "source");
  mkdirSync(source);
  writeFileSync(join(source, "keep.txt"), "x");
  const result = Bun.spawnSync(["ln", "-s", outside, join(source, "sh")]);
  expect(result.exitCode, String(result.stderr)).toBe(0);
  return source;
}

test.skipIf(process.platform === "win32")(
  "red: fs.cpSync does not copy an outside link past the guard",
  () => {
    const destination = join(temporary(), "dest-sync");
    expect(() =>
      cpSync(sourceWithOutsideLink(), destination, { recursive: true }),
    ).toThrow(/outside/);
    expect(existsSync(join(destination, "sh"))).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "red: fs.promises.cp does not copy an outside link past the guard",
  async () => {
    const destination = join(temporary(), "dest-promise");
    await expect(
      cpPromise(sourceWithOutsideLink(), destination, { recursive: true }),
    ).rejects.toThrow(/outside/);
    expect(existsSync(join(destination, "sh"))).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "red: the callback fs.cp reports the refusal through its callback",
  async () => {
    const destination = join(temporary(), "dest-callback");
    const error = await new Promise<Error | null | undefined>((settle) => {
      cpCallback(
        sourceWithOutsideLink(),
        destination,
        { recursive: true },
        (caught) => settle(caught),
      );
    });
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toMatch(/outside/);
    expect(existsSync(join(destination, "sh"))).toBe(false);
  },
);

/**
 * The decisive shape: a named import of cp from node:fs/promises BEFORE the
 * guard is imported, which is what Bun's export snapshot makes dangerous for
 * symlink/link. The probe is a subprocess because this test file's own imports
 * run after the preload's patch, so an in-process named import would hold the
 * patched function and prove nothing about the snapshot order.
 */
const PROBE = [
  'import { cp } from "node:fs/promises";',
  `import ${JSON.stringify(guard)};`,
  "const [source, destination] = process.argv.slice(2);",
  "try {",
  "  await cp(source, destination, { recursive: true });",
  '  console.log("copied");',
  "} catch (error) {",
  "  console.error(error instanceof Error ? error.message : String(error));",
  "  process.exitCode = 1;",
  "}",
  "",
].join("\n");

test.skipIf(process.platform === "win32")(
  "red: a cp named-imported before the guard is still refused",
  () => {
    const directory = temporary();
    const file = join(directory, "probe.mjs");
    writeFileSync(file, PROBE, { flag: "wx" });
    const destination = join(directory, "dest-probe");
    const result = Bun.spawnSync(
      [process.execPath, "run", file, sourceWithOutsideLink(), destination],
      { cwd: directory, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode, String(result.stdout)).not.toBe(0);
    expect(String(result.stderr)).toMatch(/outside/);
    expect(existsSync(join(destination, "sh"))).toBe(false);
  },
);

import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * OTSK-644. The check-scope script binds `symlink` through a named import from
 * node:fs/promises BEFORE it imports test/fs-link-guard.ts. Bun snapshots a
 * builtin's named exports at the first named import, so such a binding holds
 * the UNPATCHED function and the one link the script creates is unchecked
 * (opum-doc reproduced a link to /bin/sh with it).
 *
 * Two assertions, because either one alone can rot silently:
 * - the script SOURCE keeps the call-time shape (a source assertion), and
 * - a PROBE built from that same shape is refused out of root and allowed in
 *   temp (a live run), so the shape is measured under this runtime rather
 *   than assumed to work because the guard module was imported.
 */
const repository = join(import.meta.dir, "..");
const script = join(repository, "scripts", "test-repository-check-scope.mjs");
const guard = join(repository, "test", "fs-link-guard.ts");

const created: string[] = [];
function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), "otsk644-"));
  created.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of created) {
    rmSync(directory, { recursive: true, force: true });
  }
  created.length = 0;
});

/**
 * The script's shape, reduced to what the guard cares about: a named import
 * from node:fs/promises COMES FIRST (the snapshot condition), then the guard
 * is imported, then the link function is read from the patched module at call
 * time. If the named import were dropped the probe would no longer reproduce
 * the condition the script is in.
 */
const PROBE = [
  'import { mkdir } from "node:fs/promises";',
  'import { createRequire } from "node:module";',
  'import { dirname } from "node:path";',
  "",
  `import ${JSON.stringify(guard)};`,
  "",
  'const fileSystem = createRequire(import.meta.url)("node:fs/promises");',
  "const [target, link] = process.argv.slice(2);",
  "await mkdir(dirname(link), { recursive: true });",
  "try {",
  "  await fileSystem.symlink(target, link);",
  '  console.log("created");',
  "} catch (error) {",
  "  console.error(error instanceof Error ? error.message : String(error));",
  "  process.exitCode = 1;",
  "}",
  "",
].join("\n");

function probe(target: string, link: string) {
  const directory = temporary();
  const file = join(directory, "probe.mjs");
  writeFileSync(file, PROBE, { flag: "wx" });
  return Bun.spawnSync([process.execPath, "run", file, target, link], {
    cwd: directory,
    stdout: "pipe",
    stderr: "pipe",
  });
}

test.skipIf(process.platform === "win32")(
  "red: the script shape refuses a target outside both allowed roots",
  () => {
    const link = join(temporary(), "outside");
    // The checkout's parent is outside os.tmpdir() and outside the repository.
    const outside = join(resolve(repository, ".."), "otsk644-outside-target");
    const result = probe(outside, link);
    // The refusal names the rule, so a probe that failed for any OTHER reason
    // fails this test instead of passing as a refusal.
    expect(String(result.stderr), String(result.stdout)).toMatch(/outside/);
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(link)).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "green: the same shape links a target inside the temp tree",
  () => {
    const directory = temporary();
    const target = join(directory, "target.txt");
    writeFileSync(target, "x", { flag: "wx" });
    const link = join(directory, "inside");
    const result = probe(target, link);
    expect(String(result.stderr), String(result.stdout)).toBe("");
    expect(result.exitCode).toBe(0);
    expect(String(result.stdout)).toContain("created");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  },
);

test("green: the scope script source keeps the call-time shape", () => {
  const source = readFileSync(script, "utf8");
  // Only a real import STATEMENT, anchored at column 0: an unanchored match
  // spans statements and can capture the example import inside the comment.
  const bound = source
    .split("\n")
    .filter((line) => line.startsWith("import "))
    .flatMap((line) => {
      const match = line.match(/^import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/);
      if (!match || !/^node:fs(\/promises)?$/.test(match[2])) return [];
      return match[1]
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
    });
  // The named import must still exist: it is the condition the probe copies,
  // and dropping it would make the probe measure a shape the script left.
  expect(bound.length).toBeGreaterThan(0);
  // The defect: this name in an import list captures the unpatched function,
  // from node:fs or node:fs/promises alike.
  expect(bound).not.toContain("symlink");
  // The fix: read the patched exports object at call time.
  expect(source).toContain(
    'createRequire(import.meta.url)("node:fs/promises")',
  );
  expect(source).toContain("await fileSystem.symlink(");
});

import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// OTSK-639: run under the same fs link guard the test preload installs. A
// `bun test` preload cannot be used here -- this file is not a test, and the
// preload's bun:test hooks refuse to load outside the test runner -- so the
// patch module is imported directly.
//
// OTSK-644: importing the guard is NOT enough on its own. The guard patches
// node:fs/promises's exports object, so a link is checked only when the
// function is read from that object at the moment of the call. A named import
// does not read it then: Bun snapshots a builtin's named exports at the first
// named import, so `import { symlink } from "node:fs/promises"` above this
// line would bind the UNPATCHED function and the link below would be created
// unchecked. Measured on bun 1.4.2, 2026-12-11: the named-import shape created
// a link whose target was outside both allowed roots, while the same call
// reached through createRequire was refused. A dynamic import's namespace has
// the same snapshot; only its `.default` (the CJS exports object) is live. So
// `symlink` is deliberately absent from the named import, and the call below
// reads it from the patched module. The test at
// test/otsk644-check-scope-symlink-guard.test.ts pins both halves of that
// shape.
import "../test/fs-link-guard.ts";

// Read at call time, never bound: the property is the patched function.
const fileSystem = createRequire(import.meta.url)("node:fs/promises");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = await mkdtemp(join(tmpdir(), "quest-repository-check-scope-"));
const fixtureNodeModules = join(fixture, "node_modules");

// QCLI-492. Never resolve `bun` from PATH: on a host whose PATH bun is not the
// declared pin, a bare `bun` runs the nested script under the wrong runtime.
// OTSK-639 launches this file with the declaring bun itself, so `npm_execpath`
// and `process.execPath` now agree; `npm_execpath` stays the single source
// because it is the declaring bun that Bun sets for the run and re-exports into
// every nested script's environment (QCLI-471).
const BUN = process.env.npm_execpath;
if (!BUN)
  throw new Error(
    "QCLI-492: npm_execpath is unset. Run this through `bun run test:repository-check-scope` so the declaring bun is known, rather than spawning a `bun` resolved from PATH.",
  );

function run(command) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(BUN, ["run", command], {
      cwd: fixture,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) return resolveRun();
      reject(
        new Error(
          `bun run ${command} failed with ${signal ?? `exit code ${code}`}.`,
        ),
      );
    });
  });
}

try {
  await Promise.all(
    ["src", "test", "scripts", "hooks", "types", "tests"].map((directory) =>
      cp(join(root, directory), join(fixture, directory), { recursive: true }),
    ),
  );
  await Promise.all(
    ["biome.json", "package.json", "tsconfig.json"].map((file) =>
      cp(join(root, file), join(fixture, file)),
    ),
  );
  // Justified rather than copied (OTSK-639, opum-doc's review of f024dcc):
  // the target is this repository's own node_modules -- inside the repository
  // root the link guard allows -- and the fixture is removed in finally.
  // Copying that tree on every run would be the expensive fix for a link the
  // guard's own rule permits; the import above is what makes that rule apply
  // to this process at all.
  await fileSystem.symlink(
    join(root, "node_modules"),
    fixtureNodeModules,
    process.platform === "win32" ? "junction" : "dir",
  );

  await run("lint");
  await run("format:check");

  await mkdir(join(fixture, ".pooled-worktrees", "pooled-worktree"), {
    recursive: true,
  });
  await writeFile(
    join(fixture, ".pooled-worktrees", "pooled-worktree", "biome.json"),
    '{ "files": { "includes": ["**/*.js"] } }\n',
  );

  await run("lint");
  await run("format:check");
} finally {
  await rm(fixture, { force: true, recursive: true });
}

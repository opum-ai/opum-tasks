import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// OTSK-639: run under the same fs link guard the test preload installs. A
// `bun test` preload cannot be used here -- this file is not a test, and the
// preload's bun:test hooks refuse to load outside the test runner -- so the
// patch module is imported directly. Any link this script creates is now
// checked against the same rule: the target must be inside os.tmpdir() or this
// repository.
import "../test/fs-link-guard.ts";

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
  await symlink(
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

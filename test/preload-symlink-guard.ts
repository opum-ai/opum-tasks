/**
 * See bunfig.toml: the mechanical half of the 2026-12-10 host-toolchain rule.
 *
 * The fs link patch itself lives in test/fs-link-guard.ts so that a script
 * which never runs under `bun test` can install the same guard. This file adds
 * what only the test runner can: the load-time host-binary snapshot, the
 * per-test re-check, the marker, and the isolated npm cache.
 *
 * The host-runtime guard lives here too, so it covers EVERY test file instead
 * of one suite: the run refuses to start when node or bun is under
 * MIN_HOST_BINARY_BYTES, and a global afterEach re-checks both so a stub
 * written during the run fails the test that wrote it. This is also the
 * backstop for an `ln -s` from a spawned shell, which no JS wrapper can see.
 *
 * node:fs is reached through require() ONLY, never a named import, for the
 * reason test/fs-link-guard.ts records: Bun SNAPSHOTS a builtin's named
 * exports at the first named import, so a named import here would freeze the
 * originals before the patch and leave every later test file holding the
 * UNPATCHED function.
 */
import { afterAll, afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "./fs-link-guard";
import {
  collectHostBinaries,
  type HostBinary,
  hostBinaryBaseline,
  hostBinaryPerTestProblems,
  LINK_GUARD_MARKER,
  MIN_HOST_BINARY_BYTES,
} from "./host-binary-guard";

const fileSystem = require("node:fs") as unknown as {
  mkdtempSync: (prefix: string) => string;
  rmSync: (
    path: string,
    options: { recursive: boolean; force: boolean },
  ) => void;
  statSync: (file: string) => { size: number };
};

/** The two binaries this run must not lose, with their digests at load. */
const HOST_BINARIES: readonly HostBinary[] = collectHostBinaries();

// Refuse to start on a stub: the size check is the incident's signature (27
// bytes), and it runs before any test file is imported.
const stubs = HOST_BINARIES.filter(
  (entry) => fileSystem.statSync(entry.file).size < MIN_HOST_BINARY_BYTES,
);
if (stubs.length > 0)
  throw new Error(
    stubs
      .map(
        (entry) =>
          `${entry.label} at ${entry.file} is ${fileSystem.statSync(entry.file).size} bytes, under ${MIN_HOST_BINARY_BYTES}: it looks like the exit-0 stub from the 2026-12-10 host overwrite, so the suite refuses to run rather than certify a stub`,
      )
      .join("; "),
  );

// Per test: re-hash only when the file moved. Hashing 185 MB between every one
// of this suite's tests would dominate the run, and a write of the incident's
// kind moves at least one of these: size, mtime, ctime (which a restore of
// mtime cannot put back) or the inode — on the file and on the unresolved path.
const baseline = HOST_BINARIES.map(hostBinaryBaseline);

afterEach(() => {
  const problems = hostBinaryPerTestProblems(baseline);
  if (problems.length > 0) throw new Error(problems.join("; "));
});

// Proof that THIS preload ran, for a test file that never imports it: a direct
// import would install the patch and pass even with bunfig's entry missing.
(globalThis as unknown as Record<symbol, boolean>)[LINK_GUARD_MARKER] = true;

// Fleet finding 9: every child npm a test spawns must cache under tmpdir, never
// the developer's ~/.npm, so this is set UNCONDITIONALLY: an inherited
// npm_config_cache from the developer's shell is not a safe default. A test
// file that names its own cache still wins, because it runs after this
// preload. The matching assertion is in symlink-guard.test.ts.
const npmCache = fileSystem.mkdtempSync(
  join(tmpdir(), "opum-tasks-npm-cache-"),
);
process.env.npm_config_cache = npmCache;
process.env.npm_config_update_notifier = "false";

// OTSK-639: the directory is removed at the end of the run, so a machine that
// runs the suite often does not accumulate one empty cache tree per run. An
// `exit` handler is NOT the hook: measured on bun 1.4.2, a `bun test` process
// runs no exit handlers (one registered in a preload never fired, on a passing
// or a failing run), while a preload's afterAll fires once for the whole run.
// The matching assertion (symlink-guard.test.ts) records the path from a child
// run and then observes that it is gone.
afterAll(() => {
  fileSystem.rmSync(npmCache, { recursive: true, force: true });
});

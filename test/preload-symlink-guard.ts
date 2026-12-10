/**
 * See bunfig.toml: the mechanical half of the 2026-12-10 host-toolchain rule.
 *
 * Another repository's test fixture symlinked the host toolchain into a
 * writable temp tree and a test wrote through the link, replacing the host node
 * and bun with 27-byte exit-0 stubs. So a test process may link only inside
 * os.tmpdir() or inside this repository: fs.symlinkSync, fs.linkSync, the
 * callback forms of both, fs.promises.symlink and fs.promises.link are checked
 * here, before the link exists, against the target resolved the way the kernel
 * resolves it for that call (a symlink's relative target is relative to the
 * link; a hard link's is relative to the process working directory).
 *
 * The host-runtime guard lives here too, so it covers EVERY test file instead
 * of one suite: the run refuses to start when node or bun is under
 * MIN_HOST_BINARY_BYTES, and a global afterEach re-checks both so a stub
 * written during the run fails the test that wrote it. This is also the
 * backstop for an `ln -s` from a spawned shell, which no JS wrapper can see.
 *
 * node:fs is reached through require() ONLY, never a named import. Bun
 * SNAPSHOTS a builtin's named exports at the first named import, so a named
 * import here would freeze the originals before the patch below and every
 * `import { symlinkSync } from "node:fs"` in a later test file would keep the
 * UNPATCHED function: the guard would silently not apply (measured by
 * opum-core on its own preload, 2026-12-10). test/host-binary-guard.ts uses
 * require() for the same reason.
 *
 * Known limit: a recursive copy (fs.cpSync / fs.cp) reproduces a symlink
 * without calling these functions, so this guard cannot see it.
 */
import { afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  allowedRoots,
  type HostBinary,
  collectHostBinaries,
  hostBinaryBaseline,
  hostBinaryPerTestProblems,
  LINK_GUARD_MARKER,
  type LinkStyle,
  linkRefusal,
  MIN_HOST_BINARY_BYTES,
  type PathLike,
} from "./host-binary-guard";

type LinkSync = (target: PathLike, path: PathLike) => void;
type LinkCallback = (error: Error | null) => void;
type LinkAsync = (target: PathLike, path: PathLike) => Promise<void>;
type Link = (target: PathLike, path: PathLike, callback: LinkCallback) => void;
type SymlinkSync = (
  target: PathLike,
  path: PathLike,
  type?: string | null,
) => void;
type SymlinkCallback = (error: Error | null) => void;
type Symlink = (
  target: PathLike,
  path: PathLike,
  typeOrCallback: string | null | undefined | SymlinkCallback,
  maybeCallback?: SymlinkCallback,
) => void;
type SymlinkAsync = (
  target: PathLike,
  path: PathLike,
  type?: string | null,
) => Promise<void>;

// The CJS exports object, so the patch is the same object every importer sees.
const fileSystem = require("node:fs") as unknown as {
  symlink: Symlink;
  symlinkSync: SymlinkSync;
  link: Link;
  linkSync: LinkSync;
  mkdtempSync: (prefix: string) => string;
  statSync: (file: string) => { size: number };
  promises: { symlink: SymlinkAsync; link: LinkAsync };
};

const roots = allowedRoots(import.meta.url);

function refuse(target: PathLike, link: PathLike, style: LinkStyle): void {
  const reason = linkRefusal(
    target,
    link,
    style,
    roots.temporary,
    roots.repository,
  );
  if (reason !== null) throw new Error(reason);
}

const originalSymlinkSync = fileSystem.symlinkSync;
fileSystem.symlinkSync = (target, path, type) => {
  refuse(target, path, "symlink");
  originalSymlinkSync(target, path, type);
};

const originalLinkSync = fileSystem.linkSync;
fileSystem.linkSync = (target, path) => {
  refuse(target, path, "hardlink");
  originalLinkSync(target, path);
};

const promises = fileSystem.promises;
const originalSymlinkAsync = promises.symlink;
promises.symlink = async (target, path, type) => {
  refuse(target, path, "symlink");
  await originalSymlinkAsync(target, path, type);
};
const originalLinkAsync = promises.link;
promises.link = async (target, path) => {
  refuse(target, path, "hardlink");
  await originalLinkAsync(target, path);
};

// node:fs/promises is the same object in Node, but patch a distinct one too
// rather than assume it: these builtins are the thing under test. Its
// functions return promises; the callback forms live on node:fs only.
const promisesEntry = require("node:fs/promises") as {
  symlink: SymlinkAsync;
  link: LinkAsync;
};
if ((promisesEntry as unknown) !== (promises as unknown)) {
  const originalEntrySymlink = promisesEntry.symlink;
  promisesEntry.symlink = async (target, path, type) => {
    refuse(target, path, "symlink");
    await originalEntrySymlink(target, path, type);
  };
  const originalEntryLink = promisesEntry.link;
  promisesEntry.link = async (target, path) => {
    refuse(target, path, "hardlink");
    await originalEntryLink(target, path);
  };
}

// The callback forms report their refusal through the callback, not by
// throwing. symlink takes an OPTIONAL `type` argument before the callback.
const originalLink = fileSystem.link;
fileSystem.link = (target, path, callback) => {
  try {
    refuse(target, path, "hardlink");
  } catch (error) {
    callback(error as Error);
    return;
  }
  originalLink(target, path, callback);
};

const originalSymlink = fileSystem.symlink;
fileSystem.symlink = (target, path, typeOrCallback, maybeCallback) => {
  const callback =
    typeof typeOrCallback === "function" ? typeOrCallback : maybeCallback;
  const type =
    typeof typeOrCallback === "function" ? undefined : typeOrCallback;
  if (typeof callback !== "function")
    throw new TypeError("fs.symlink requires a callback");
  try {
    refuse(target, path, "symlink");
  } catch (error) {
    callback(error as Error);
    return;
  }
  if (type === undefined) originalSymlink(target, path, callback);
  else originalSymlink(target, path, type, callback);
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
// the developer's ~/.npm. A test that names its own cache wins; this default
// covers the spawns reached through a helper or a subprocess script that no
// individual test named. The matching assertion is in symlink-guard.test.ts.
if (process.env.npm_config_cache === undefined) {
  process.env.npm_config_cache = fileSystem.mkdtempSync(
    join(tmpdir(), "opum-tasks-npm-cache-"),
  );
}
process.env.npm_config_update_notifier = "false";

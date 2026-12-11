/**
 * The fs link patch of the 2026-12-10 host-toolchain rule, on its own module so
 * BOTH the bun:test preload and a script that never runs under `bun test` can
 * install the same guard. The preload (test/preload-symlink-guard.ts, wired
 * through bunfig.toml) adds the per-test host-binary checks on top of this; a
 * script imports this module because the preload's bun:test hooks refuse to
 * load outside the test runner.
 *
 * Why the rule exists: another repository's test fixture symlinked the host
 * toolchain into a writable temp tree and a test wrote through the link,
 * replacing the host node and bun with 27-byte exit-0 stubs. So a process with
 * this patch may link only inside os.tmpdir() or inside this repository:
 * fs.symlinkSync, fs.linkSync, the callback forms of both, fs.promises.symlink
 * and fs.promises.link are checked here, before the link exists, against the
 * target resolved the way the kernel resolves it for that call (a symlink's
 * relative target is relative to the link; a hard link's is relative to the
 * process working directory).
 *
 * node:fs is reached through require() ONLY, never a named import. Bun
 * SNAPSHOTS a builtin's named exports at the first named import, so a named
 * import here would freeze the originals before the patch below and every
 * `import { symlinkSync } from "node:fs"` in a later test file would keep the
 * UNPATCHED function: the guard would silently not apply (measured by
 * opum-core on its own preload, 2026-12-10). test/host-binary-guard.ts uses
 * require() for the same reason.
 *
 * Recursive copy is neither an unqualified hole nor a guarantee: whether
 * fs.cpSync / fs.cp / fs.promises.cp with recursive: true can reproduce a link
 * this module never sees is a property of the RUNTIME's copy routine. Measured
 * 2026-12-11 on the pinned bun 1.4.2, all three forms are refused with this
 * guard's own message when the copied tree carries a link out of root, and the
 * link is not created -- including the decisive shape where cp was
 * NAMED-imported before this module, because bun's copy routes through the
 * patched exports object. On bun 1.3.14 the same tree copied through unrefused
 * and the link WAS created, which is the hole this docblock used to state
 * unconditionally. So re-measure on any runtime bump rather than assuming
 * either answer; test/otsk646-recursive-copy-guard.test.ts pins the
 * pinned-runtime refusal.
 */
import {
  allowedRoots,
  type LinkStyle,
  linkRefusal,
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

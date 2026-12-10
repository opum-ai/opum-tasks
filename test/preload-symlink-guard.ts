/**
 * See bunfig.toml: the mechanical half of the 2026-12-10 host-toolchain rule.
 *
 * Another repository's test fixture symlinked the host toolchain into a
 * writable temp tree and a test wrote through the link, replacing the host node
 * and bun with 27-byte exit-0 stubs. So a test process may link only inside
 * os.tmpdir() or inside this repository: fs.symlinkSync, fs.linkSync,
 * fs.promises.symlink, fs.promises.link and the callback forms are checked
 * here, before the link exists, against the target resolved the way the kernel
 * resolves it. Copy a host binary or module tree; never link one.
 *
 * The host-runtime guard lives here too, so it covers EVERY test file instead
 * of one suite: the run refuses to start when node or bun is under
 * MIN_HOST_BINARY_BYTES, and a global afterEach re-checks both so a stub
 * written during the run fails the test that wrote it. This is also the
 * backstop for an `ln -s` from a spawned shell, which no JS wrapper can see.
 *
 * Known limit: a recursive copy (fs.cpSync / fs.cp) reproduces a symlink
 * without calling these functions, so this guard cannot see it.
 */
import { afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { type PathLike, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";

type LinkSync = (target: PathLike, path: PathLike) => void;
type LinkCallback = (error: Error | null) => void;
type LinkAsync = (target: PathLike, path: PathLike) => Promise<void>;
type Link = (target: PathLike, path: PathLike, callback: LinkCallback) => void;
type SymlinkSync = (
  target: PathLike,
  path: PathLike,
  type?: string | null,
) => void;
type SymlinkAsync = (
  target: PathLike,
  path: PathLike,
  type?: string | null,
) => Promise<void>;

// The CJS exports object, so the patch is the same object every importer sees.
const fileSystem = require("node:fs") as unknown as {
  symlinkSync: SymlinkSync;
  linkSync: LinkSync;
  link: Link;
  promises: { symlink: SymlinkAsync; link: LinkAsync };
};

const REPOSITORY = realpathSync(
  resolve(dirname(fileURLToPath(import.meta.url)), ".."),
);
const TEMPORARY = realpathSync(tmpdir());

/** fs accepts a string, a Buffer or a file URL. */
function asText(path: PathLike): string {
  if (typeof path === "string") return path;
  if (path instanceof URL) return fileURLToPath(path);
  return path.toString();
}

/**
 * The real path of the deepest ancestor that exists, with the missing tail
 * appended. A plain realpathSync throws on a dangling target, and on macOS
 * tmpdir is /var -> /private/var, so the unresolved spelling would then look
 * outside the allowed root (QCLI-404).
 */
function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    return join(realOrResolved(parent), basename(path));
  }
}

function containedIn(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return (
    fromRoot === "" ||
    (fromRoot !== ".." &&
      !fromRoot.startsWith(`..${sep}`) &&
      !isAbsolute(fromRoot))
  );
}

function refuse(target: PathLike, link: PathLike): void {
  const targetText = asText(target);
  const linkText = asText(link);
  const absolute = isAbsolute(targetText)
    ? targetText
    : resolve(dirname(linkText), targetText);
  const resolved = realOrResolved(absolute);
  if (containedIn(TEMPORARY, resolved) || containedIn(REPOSITORY, resolved))
    return;
  throw new Error(
    `refusing to create the link ${linkText}: its target ${targetText} resolves to ${resolved}, outside ${TEMPORARY} and ${REPOSITORY}; copy a host binary or module tree instead of linking it (2026-12-10 host-toolchain overwrite)`,
  );
}

const originalSymlinkSync = fileSystem.symlinkSync;
fileSystem.symlinkSync = (target, path, type) => {
  refuse(target, path);
  originalSymlinkSync(target, path, type);
};

const originalLinkSync = fileSystem.linkSync;
fileSystem.linkSync = (target, path) => {
  refuse(target, path);
  originalLinkSync(target, path);
};

const promises = fileSystem.promises;
const originalSymlinkAsync = promises.symlink;
promises.symlink = async (target, path, type) => {
  refuse(target, path);
  await originalSymlinkAsync(target, path, type);
};
const originalLinkAsync = promises.link;
promises.link = async (target, path) => {
  refuse(target, path);
  await originalLinkAsync(target, path);
};

// node:fs/promises is the same object in Node, but patch a distinct one too
// rather than assume it: these builtins are the thing under test.
const promisesEntry = require("node:fs/promises") as {
  symlink: SymlinkAsync;
  link: LinkAsync;
};
if (promisesEntry !== promises) {
  const originalEntrySymlink = promisesEntry.symlink;
  promisesEntry.symlink = async (target, path, type) => {
    refuse(target, path);
    await originalEntrySymlink(target, path, type);
  };
  const originalEntryLink = promisesEntry.link;
  promisesEntry.link = async (target, path) => {
    refuse(target, path);
    await originalEntryLink(target, path);
  };
}

// The callback form reports its refusal through the callback, not by throwing.
const originalLink = fileSystem.link;
fileSystem.link = (target, path, callback) => {
  try {
    refuse(target, path);
  } catch (error) {
    callback(error as Error);
    return;
  }
  originalLink(target, path, callback);
};

/** A host binary the run depends on, recorded when this preload loads. */
export interface HostBinary {
  label: string;
  file: string;
  digest: string;
}

/** Below this, a "binary" is the 27-byte exit-0 stub from the incident. */
export const MIN_HOST_BINARY_BYTES = 4096;

function sha256OfFile(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Every problem with the given host binaries; empty means they are intact. */
export function hostBinaryProblems(entries: readonly HostBinary[]): string[] {
  const problems: string[] = [];
  for (const entry of entries) {
    const size = statSync(entry.file).size;
    if (size < MIN_HOST_BINARY_BYTES)
      problems.push(
        `${entry.label} at ${entry.file} is ${size} bytes, under ${MIN_HOST_BINARY_BYTES}: it looks like the exit-0 stub from the 2026-12-10 host overwrite, so the suite refuses to run rather than certify a stub`,
      );
    const digest = sha256OfFile(entry.file);
    if (digest !== entry.digest)
      problems.push(
        `${entry.label} at ${entry.file} changed during this test: a fixture wrote through to the host toolchain`,
      );
  }
  return problems;
}

/** The two binaries this run must not lose, with their digests at load. */
export const HOST_BINARIES: readonly HostBinary[] = [
  {
    label: "the host node binary",
    file: realpathSync(Bun.which("node") ?? "node"),
    digest: "",
  },
  {
    label: "the bun running this suite",
    file: realpathSync(process.execPath),
    digest: "",
  },
].map((entry) => ({ ...entry, digest: sha256OfFile(entry.file) }));

// Refuse to start on a stub: the size check is the incident's signature (27
// bytes), and it runs before any test file is imported.
const stubs = HOST_BINARIES.filter(
  (entry) => statSync(entry.file).size < MIN_HOST_BINARY_BYTES,
);
if (stubs.length > 0)
  throw new Error(
    stubs
      .map(
        (entry) =>
          `${entry.label} at ${entry.file} is ${statSync(entry.file).size} bytes, under ${MIN_HOST_BINARY_BYTES}: it looks like the exit-0 stub from the 2026-12-10 host overwrite, so the suite refuses to run rather than certify a stub`,
      )
      .join("; "),
  );

// Per test: re-hash only when the file moved. Hashing 185 MB between every one
// of this suite's tests would dominate the run, and a write of the incident's
// kind moves at least one of these: size, mtime, ctime (which a restore of
// mtime cannot put back) or the inode.
const baseline = HOST_BINARIES.map((entry) => {
  const stat = statSync(entry.file);
  return {
    ...entry,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
  };
});

afterEach(() => {
  const moved = baseline.filter((entry) => {
    const stat = statSync(entry.file);
    return (
      stat.size !== entry.size ||
      stat.mtimeMs !== entry.mtimeMs ||
      stat.ctimeMs !== entry.ctimeMs ||
      stat.ino !== entry.ino
    );
  });
  const problems = hostBinaryProblems(moved);
  if (problems.length > 0) throw new Error(problems.join("; "));
});

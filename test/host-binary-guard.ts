/**
 * Data and pure helpers for the 2026-12-10 host-toolchain rule.
 *
 * Deliberately side-effect-free: importing this module installs NOTHING. The
 * preload (test/preload-symlink-guard.ts, wired through bunfig.toml) is what
 * patches fs and records the host binaries. A test that proves the preload
 * loaded imports THIS module and reads the marker, never the preload itself —
 * otherwise its direct import would install the guard and the proof would pass
 * with bunfig's preload entry missing.
 *
 * node:fs is reached through require() rather than a named import, for the
 * same reason the preload is: Bun SNAPSHOTS a builtin's named exports at the
 * first named import, so a named import here would freeze the originals before
 * the preload's patch and leave every `import { symlinkSync } from "node:fs"`
 * holding the unpatched function (measured by opum-core, 2026-12-10).
 */
import { createHash } from "node:crypto";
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

import type { PathLike } from "node:fs";

export type { PathLike };

const fileSystem = require("node:fs") as unknown as {
  lstatSync: (path: string) => {
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    ino: number;
    isSymbolicLink: () => boolean;
  };
  readFileSync: (path: string) => Buffer;
  readlinkSync: (path: string) => string;
  realpathSync: ((path: string) => string) & {
    native: (path: string) => string;
  };
  statSync: (path: string) => {
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    ino: number;
    isFile: () => boolean;
  };
};

/** Below this, a "binary" is the 27-byte exit-0 stub from the incident. */
export const MIN_HOST_BINARY_BYTES = 4096;

/** Set on globalThis by the preload once it has installed the fs patch. */
export const LINK_GUARD_MARKER = Symbol.for("opum-tasks.linkGuard");

/** A host binary the run depends on, recorded when the preload loads. */
export interface HostBinary {
  label: string;
  /** The resolved real path whose digest is recorded. */
  file: string;
  /** The unresolved spelling it was found by (Bun.which / process.execPath). */
  link: string;
  digest: string;
}

/** What the file and the unresolved link looked like at load. */
export interface HostBinaryBaseline extends HostBinary {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  linkSize: number;
  linkMtimeMs: number;
  linkCtimeMs: number;
  linkIno: number;
}

export function sha256OfFile(file: string): string {
  return createHash("sha256")
    .update(fileSystem.readFileSync(file))
    .digest("hex");
}

/** Record the stat and lstat fields the per-test re-check compares. */
export function hostBinaryBaseline(entry: HostBinary): HostBinaryBaseline {
  const stat = fileSystem.statSync(entry.file);
  const link = fileSystem.lstatSync(entry.link);
  return {
    ...entry,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    linkSize: link.size,
    linkMtimeMs: link.mtimeMs,
    linkCtimeMs: link.ctimeMs,
    linkIno: link.ino,
  };
}

/**
 * The four-field `moved` filter: size, mtime, ctime and inode, on the resolved
 * file AND on the unresolved path it was found by. ctime is the field a write
 * that restores mtime cannot put back; the link's lstat is what notices a
 * replaced PATH symlink whose target happens to hash the same.
 */
export function movedFrom(
  entry: HostBinaryBaseline,
  stat = fileSystem.statSync(entry.file),
  linkStat = fileSystem.lstatSync(entry.link),
): boolean {
  if (
    stat.size !== entry.size ||
    stat.mtimeMs !== entry.mtimeMs ||
    stat.ctimeMs !== entry.ctimeMs ||
    stat.ino !== entry.ino
  )
    return true;
  return (
    linkStat.size !== entry.linkSize ||
    linkStat.mtimeMs !== entry.linkMtimeMs ||
    linkStat.ctimeMs !== entry.linkCtimeMs ||
    linkStat.ino !== entry.linkIno
  );
}

/** Every problem with the given host binaries; empty means they are intact. */
export function hostBinaryProblems(entries: readonly HostBinary[]): string[] {
  const problems: string[] = [];
  for (const entry of entries) {
    const size = fileSystem.statSync(entry.file).size;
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

/**
 * Problems for the entries that MOVED since the baseline, covering BOTH halves
 * of the incident's shape. Re-hashing the recorded real file alone is a hole:
 * a swapped PATH symlink leaves that file intact, so the gate passes while
 * every later spawn runs whatever the link now names. A moved entry is
 * therefore resolved through its unresolved spelling first; only when the link
 * still names the recorded file are the size and digest re-checked.
 */
export function hostBinaryMovedProblems(
  entries: readonly HostBinary[],
): string[] {
  const problems: string[] = [];
  for (const entry of entries) {
    let resolved: string;
    try {
      resolved = fileSystem.realpathSync(entry.link);
    } catch {
      problems.push(
        `${entry.label}'s PATH entry ${entry.link} no longer resolves to a file: a fixture removed or broke the host toolchain`,
      );
      continue;
    }
    if (resolved !== entry.file) {
      let size = -1;
      try {
        size = fileSystem.statSync(resolved).size;
      } catch {
        // The new target is unreadable; the mismatch is still the finding.
      }
      problems.push(
        `${entry.label}'s PATH entry ${entry.link} now resolves to ${resolved} (${size} bytes), not ${entry.file}: a fixture replaced the host toolchain`,
      );
      continue;
    }
    problems.push(...hostBinaryProblems([entry]));
  }
  return problems;
}

/** The per-test check the preload runs: every baseline entry that moved. */
export function hostBinaryPerTestProblems(
  entries: readonly HostBinaryBaseline[],
): string[] {
  return hostBinaryMovedProblems(entries.filter((entry) => movedFrom(entry)));
}

export interface CollectHostBinariesOptions {
  which?: (name: string) => string | null;
  execPath?: string;
  notice?: (message: string) => void;
  /** For tests: the platform the missing-node decision is made for. */
  platform?: string;
}

/**
 * Resolve the two binaries this run must not lose. A path that does not exist
 * is SKIPPED with a logged notice; the one exception is node itself: a
 * non-win32 host without node is not the environment this suite qualifies, so
 * there the run is REFUSED. The Windows tag legs install bun but no node, and
 * a preload that fails to load there blocks the release, so win32 keeps the
 * notice (opum-doc review of f024dcc, OTSK-639). The link is recorded
 * unresolved, so a replaced PATH symlink is noticed even when its target hashes
 * identically.
 */
export function collectHostBinaries(
  options: CollectHostBinariesOptions = {},
): HostBinary[] {
  const which = options.which ?? ((name: string) => Bun.which(name));
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const notice =
    options.notice ??
    ((message: string) => {
      console.warn(message);
    });
  const entries: HostBinary[] = [];
  const add = (label: string, link: string) => {
    const file = resolveExisting(link);
    if (file === null) {
      notice(
        `host-runtime guard: ${label} at ${link} does not resolve to a file, so it is not re-hashed (the suite still runs)`,
      );
      return;
    }
    entries.push({ label, file, link, digest: sha256OfFile(file) });
  };
  const nodeLink = which("node");
  if (nodeLink === null) {
    // A non-win32 host without node is not the environment this suite
    // qualifies: the incident's host lost node the same way, so a run that
    // merely notices would certify a damaged toolchain.
    if (platform !== "win32")
      throw new Error(
        "host-runtime guard: no node on PATH. Off win32 the suite refuses to start without node, because a host that lost node is not the environment this suite qualifies (2026-12-10 host-toolchain rule)",
      );
    notice(
      "host-runtime guard: no node on PATH, so only the bun running this suite is re-hashed (the suite still runs)",
    );
  } else add("the host node binary", nodeLink);
  add("the bun running this suite", execPath);
  return entries;
}

function resolveExisting(link: string): string | null {
  try {
    const file = fileSystem.realpathSync(link);
    return fileSystem.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

// --- link targets, shared with the preload so tests can drive them directly --

export type LinkStyle = "symlink" | "hardlink";

/** fs accepts a string, a Buffer or a file URL. */
export function asText(path: PathLike): string {
  if (typeof path === "string") return path;
  if (path instanceof URL) return fileURLToPath(path);
  return path.toString();
}

/**
 * The real path of the deepest ancestor that exists, with the missing tail
 * appended. A plain realpath throws on a dangling target, and on macOS tmpdir
 * is /var -> /private/var, so the unresolved spelling would then look outside
 * the allowed root (QCLI-404).
 */
export function realOrResolved(path: string): string {
  try {
    return fileSystem.realpathSync(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    return join(realOrResolved(parent), basename(path));
  }
}

export function containedIn(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return (
    fromRoot === "" ||
    (fromRoot !== ".." &&
      !fromRoot.startsWith(`..${sep}`) &&
      !isAbsolute(fromRoot))
  );
}

/**
 * Resolve a link target the way the kernel does for that call. A SYMLINK's
 * relative target is relative to the directory holding the link; a HARD
 * link's is relative to the process working directory, which is why the two
 * styles must not share one resolution.
 */
/** Like the kernel's ELOOP bound: a symlink chain longer than this is a loop. */
const MAX_LINK_DEPTH = 40;

/**
 * Resolve a path exactly as the kernel resolves it: components left to right,
 * each symlink followed IN PLACE, so a `..` after a symlink is applied to the
 * symlink's TARGET (POSIX), never cancelled lexically.
 *
 * realpath(3) is NOT usable for this: measured on darwin, 2026-12-11, with
 * `a` a symlink to `real`,
 *   open("<base>/a/../b")    -> "<dir>/b"       (the kernel's answer)
 *   realpath("<base>/a/../b") -> "<base>/b"     (lexical, and wrong)
 * so a realpath-based resolve agrees with the kernel only by accident.
 *
 * A component that does not exist is appended as written, and a `..` after it
 * cancels it lexically: a path with a missing tail has no kernel answer, and
 * the appended form is the one a later open would try. On win32 the platform
 * form is kept, because a POSIX component walk does not describe junctions.
 */
export function resolveLikeKernel(path: string, depth = 0): string {
  if (depth > MAX_LINK_DEPTH)
    throw new Error(`symbolic link loop resolving ${path}`);
  if (process.platform === "win32") return realOrResolved(path);
  const absolute = isAbsolute(path)
    ? path
    : `${realOrResolved(process.cwd())}${sep}${path}`;
  let resolved = "";
  for (const part of absolute.split(sep)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      resolved = dirname(resolved === "" ? sep : resolved);
      continue;
    }
    const candidate =
      resolved === "" ? `${sep}${part}` : `${resolved}${sep}${part}`;
    let stat: { isSymbolicLink: () => boolean };
    try {
      stat = fileSystem.lstatSync(candidate);
    } catch {
      resolved = candidate;
      continue;
    }
    if (!stat.isSymbolicLink()) {
      resolved = candidate;
      continue;
    }
    let target: string;
    try {
      target = fileSystem.readlinkSync(candidate);
    } catch {
      resolved = candidate;
      continue;
    }
    resolved = resolveLikeKernel(
      isAbsolute(target)
        ? target
        : `${resolved === "" ? sep : resolved}${sep}${target}`,
      depth + 1,
    );
  }
  return resolved === "" ? sep : resolved;
}

export function resolvedTarget(
  targetText: string,
  linkText: string,
  style: LinkStyle,
): string {
  // A SYMLINK's relative target is relative to the directory holding the link
  // as the KERNEL sees it, and a HARD link's to the working directory; that
  // base is resolved kernel-style first, so `dir/..` is applied after a
  // symlinked directory resolves, not cancelled lexically (finding 7's class).
  const base = resolveLikeKernel(
    style === "hardlink" ? process.cwd() : dirname(linkText),
  );
  // The target is CONCATENATED, never normalized by join() or resolve(): an
  // INTERIOR `..` (OTSK-639, NB4: `a/../b`) must be applied AFTER `a` resolves.
  const absolute = isAbsolute(targetText)
    ? targetText
    : `${base}${base.endsWith(sep) ? "" : sep}${targetText}`;
  return resolveLikeKernel(absolute);
}

/** The refusal text for a link outside both roots, or null when it is allowed. */
export function linkRefusal(
  target: PathLike,
  link: PathLike,
  style: LinkStyle,
  temporary: string | readonly string[],
  repository: string,
): string | null {
  const targetText = asText(target);
  const linkText = asText(link);
  const resolved = resolvedTarget(targetText, linkText, style);
  const spellings = typeof temporary === "string" ? [temporary] : temporary;
  if ([...spellings, repository].some((root) => containedIn(root, resolved)))
    return null;
  return `refusing to create the link ${linkText}: its target ${targetText} resolves to ${resolved}, outside ${spellings.join(", ")} and ${repository}; copy a host binary or module tree instead of linking it (2026-12-10 host-toolchain overwrite)`;
}

/**
 * The temporary folder in both spellings the system has for it. On win32 the
 * plain realpath can keep a short name (`RUNNER~1`) where the native call
 * answers with the long one; elsewhere the two are the same.
 */
export function temporaryRoots(
  plain: (path: string) => string = (path) => fileSystem.realpathSync(path),
  native: (path: string) => string = (path) =>
    fileSystem.realpathSync.native(path),
): readonly string[] {
  return [...new Set([plain(tmpdir()), native(tmpdir())])];
}

/** The roots a link may point into, resolved once for the preload. */
export function allowedRoots(
  moduleUrl: string,
  temporary: readonly string[] = temporaryRoots(),
): {
  temporary: readonly string[];
  repository: string;
} {
  return {
    temporary,
    repository: fileSystem.realpathSync(
      resolve(dirname(fileURLToPath(moduleUrl)), ".."),
    ),
  };
}

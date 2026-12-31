import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type {
  GitOperation,
  GitOperationConflict,
  GitOperationResult,
  GitPort,
  GitPush,
  GitSynchronization,
  ListedWorktree,
  PathBlob,
  WorktreeReadPort,
} from "../../ports/git.ts";
import { cleanAddresses } from "../../domain/clean-addresses.ts";
import { remoteFailure } from "../../domain/remote-failure.ts";
import { GIT_FIXED, planStart } from "../../ports/process/start-program.ts";
import type { OriginRemote } from "../../ports/ref-discovery.ts";

const preparationQueues = new Map<string, Promise<void>>();

export class GitPreparationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitPreparationError";
  }
}

export class GitInterruptedError extends Error {
  constructor(message = "Git operation interrupted at a checkpoint.") {
    super(message);
    this.name = "GitInterruptedError";
  }
}

interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly signal: string | null;
}

/**
 * `owner/repo` from a GitHub remote address, or null for any other host. Handles
 * the three shapes Git writes: `git@github.com:owner/repo.git` (scp-like),
 * `https://github.com/owner/repo.git`, and `ssh://git@github.com/owner/repo.git`.
 * A name outside GitHub's own characters is not a repository name.
 */
function githubSlug(url: string): string | null {
  const trimmed = url.trim();
  const scp = /^(?:[^@/]+@)?github\.com:(?<path>.+)$/u.exec(trimmed);
  if (scp?.groups?.path) return normalizeRepoPath(scp.groups.path);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.hostname.toLowerCase() !== "github.com") return null;
  return normalizeRepoPath(parsed.pathname);
}

function normalizeRepoPath(path: string): string | null {
  const slug = path
    .replace(/\/{2,}/gu, "/")
    .replace(/^\//u, "")
    .replace(/\/$/u, "")
    .replace(/\.git$/u, "")
    .replace(/\/$/u, "");
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(slug) ? slug : null;
}

async function git(
  repositoryPath: string,
  args: readonly string[],
  options: {
    readonly env?: Record<string, string>;
    readonly stdin?: string;
    /** Keep stdout untrimmed, one character for each byte (latin1). */
    readonly exact?: boolean;
  } = {},
): Promise<CommandResult> {
  const planned = planStart(
    "git",
    ["-C", repositoryPath, ...GIT_FIXED, ...args],
    {
      ...Bun.env,
      ...options.env,
    },
  );
  const child = Bun.spawn(planned.argv, {
    stdin:
      options.stdin === undefined
        ? "ignore"
        : new TextEncoder().encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: planned.env,
    ...(planned.windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
  });
  const stdout = new Response(child.stdout);
  const text = options.exact
    ? Buffer.from(await stdout.arrayBuffer()).toString("latin1")
    : (await stdout.text()).trim();
  return {
    code: await child.exited,
    stdout: text,
    stderr: cleanAddresses((await new Response(child.stderr).text()).trim()),
    signal: child.signalCode,
  };
}

/** A git command that contacts a remote: Git's text about it is dropped here. */
async function remoteGit(
  repositoryPath: string,
  args: readonly string[],
): Promise<string> {
  const result = await git(repositoryPath, args);
  if (result.code !== 0)
    throw new GitPreparationError(remoteGitFailure(args, result));
  return result.stdout;
}

function remoteGitFailure(
  args: readonly string[],
  result: CommandResult,
): string {
  return remoteFailure(
    `git ${args[0]} failed`,
    { exitCode: result.code, signal: result.signal },
    result.stderr,
    { command: "git ls-remote origin", whose: "Git's" },
  );
}

async function requiredGit(
  repositoryPath: string,
  args: readonly string[],
  options?: { readonly env?: Record<string, string>; readonly stdin?: string },
): Promise<string> {
  const result = await git(repositoryPath, args, options);
  if (result.code === 0) return result.stdout;
  // A `rev-parse` of a plain name reads no tree, so it asks no remote.
  const mayFetch = args[0] !== "rev-parse" || args.at(-1)?.includes(":");
  if (mayFetch && (await isPartialClone(repositoryPath)))
    throw new GitPreparationError(remoteGitFailure(args, result));
  throw new GitPreparationError(result.stderr || "Git failed.");
}

/** In such a clone Git fetches a missing object by itself. */
async function isPartialClone(repositoryPath: string): Promise<boolean> {
  const result = await git(repositoryPath, [
    "config",
    "--get-regexp",
    "^(extensions\\.partialclone|remote\\..*\\.promisor)$",
  ]);
  return result.code === 0;
}

function digest(value: unknown): string {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}

function operationDigest(operation: GitOperation | GitSynchronization): string {
  if ("changes" in operation) {
    return digest({
      targetRef: operation.targetRef,
      ownedPaths: [...operation.ownedPaths],
      changes: operation.changes,
      message: operation.message,
    });
  }
  return digest({
    targetRef: operation.targetRef,
    sourceRevision: operation.sourceRevision,
    sharedNamespaces: [...(operation.sharedNamespaces ?? [])],
    message: operation.message,
  });
}

function isPrefix(prefix: string, path: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * QCLI-568 Q568-INT B nit 4: parse `git ls-tree -r` output STRICTLY.
 *
 * Each row is `<mode> <type> <oid>\t<path>`. A row that does not have the tab,
 * or whose oid is not a 40-hex object name, used to be SKIPPED -- which turns a
 * changed `ls-tree` format, a locale surprise, or a corrupted listing into a
 * SILENTLY SHORTER record set. A reader that cannot say what it read must not
 * answer as if it read everything, so an unparseable row throws and the caller
 * reports the ref unreadable.
 *
 * Empty lines are the trailing newline and are ignored; only a row that carries
 * content and cannot be parsed is a failure.
 *
 * The object name must be 40 hex digits (SHA-1). A SHA-256 object-format
 * repository (64 hex) therefore reports every listing as unparseable: that is
 * loud and the ref reads as unreadable, which is deliberate -- the old
 * behaviour silently shortened or skipped such rows.
 */
export function parseBlobListing(
  output: string,
  context: string,
): readonly { readonly path: string; readonly oid: string }[] {
  const rows: { path: string; oid: string }[] = [];
  for (const line of output.split("\n")) {
    if (line.length === 0) continue;
    const tab = line.indexOf("\t");
    if (tab < 0)
      throw new Error(
        `${context} returned an unparseable row (no tab separator): ${JSON.stringify(line)}`,
      );
    const oid = line.slice(0, tab).split(" ")[2] ?? "";
    if (!/^[0-9a-f]{40}$/u.test(oid))
      throw new Error(
        `${context} returned an unparseable row (no 40-hex object name): ${JSON.stringify(line)}`,
      );
    rows.push({ path: line.slice(tab + 1), oid });
  }
  return rows;
}

function assertSafePath(path: string): void {
  if (
    !path ||
    path.includes("\0") ||
    path.startsWith("/") ||
    path.startsWith("\\") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new GitPreparationError(
      "Operation paths must be workspace-relative.",
    );
  }
}

function parseOperationCommit(
  output: string,
  operationId: string,
):
  | {
      readonly revision: string;
      readonly digest: string | undefined;
      readonly result: string | undefined;
    }
  | undefined {
  for (const entry of output.split("\u001e")) {
    const [rawRevision, body] = entry.split("\u0000", 2);
    const revision = rawRevision?.trim();
    if (!revision || !body) continue;
    const foundId = /^Quest-Operation-Id: (.+)$/mu.exec(body)?.[1];
    if (foundId !== operationId) continue;
    return {
      revision,
      digest: /^Quest-Operation-Digest: ([a-f0-9]+)$/mu.exec(body)?.[1],
      result: /^Quest-Result-Revision: ([a-f0-9]+)$/mu.exec(body)?.[1],
    };
  }
  return undefined;
}

/**
 * OTSK-765: a read in some worktree. The variables a hook sets would answer
 * about another repository, and `status` would otherwise refresh the index.
 * Git is asked with fixed settings, so a read answers the same whatever the
 * project's fsmonitor says.
 */
async function worktreeRead(
  path: string,
  args: readonly string[],
  stdin?: string,
  exact = false,
): Promise<string> {
  const result = await git(
    path,
    ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
    {
      env: {
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_CONFIG: undefined,
        // A partial clone would fetch what it lacks. Git before 2.45 doesn't
        // know the first; the second then leaves no way to a remote.
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
      } as unknown as Record<string, string>,
      ...(stdin === undefined ? {} : { stdin }),
      exact,
    },
  );
  if (result.code !== 0)
    throw new GitPreparationError(result.stderr || "Git failed.");
  return result.stdout;
}

const filterSettingsCache = new Map<string, Promise<readonly string[]>>();

/**
 * OTSK-765: the `-c` settings that ask Git, with fixed settings, to leave the
 * project's content filters alone. `status` would otherwise start a clean
 * filter; with the settings fixed, a file that then counts as changed is
 * compared by its own bytes. A name that cannot be written safely as `-c`
 * rejects, so the caller names the worktree as unread.
 */
async function filterSettings(path: string): Promise<readonly string[]> {
  const known =
    filterSettingsCache.get(path) ??
    (async () => {
      // `--list` answers with exit 0 also when no filter is set.
      const listed = await worktreeRead(path, [
        "config",
        "--null",
        "--name-only",
        "--list",
      ]);
      const names = new Set<string>();
      for (const key of listed.split("\0")) {
        if (!key.startsWith("filter.")) continue;
        const rest = key.slice("filter.".length);
        const cut = rest.lastIndexOf(".");
        names.add(cut > 0 ? rest.slice(0, cut) : rest);
      }
      const settings: string[] = [];
      for (const name of names)
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name))
          throw new GitPreparationError(
            `the filter name ${JSON.stringify(name)} can't be given to Git`,
          );
        else
          settings.push(
            "-c",
            `filter.${name}.clean=`,
            "-c",
            `filter.${name}.process=`,
            "-c",
            `filter.${name}.required=false`,
          );
      return settings;
    })();
  filterSettingsCache.set(path, known);
  return known;
}

const nulList = (text: string) => text.split("\0").filter(Boolean);

/** One block of `git worktree list --porcelain`, one line per field. */
function parseWorktree(lines: readonly string[]): ListedWorktree {
  const value = (key: string) =>
    lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
  const head = value("HEAD");
  return {
    path: value("worktree") ?? "",
    head: head && !/^0+$/u.test(head) ? head : null,
    branch: value("branch")?.replace(/^refs\/heads\//u, "") ?? null,
    bare: lines.includes("bare"),
  };
}

export class LocalGitPort implements GitPort, WorktreeReadPort {
  async locate(path: string) {
    const [top = "", prefix = ""] = (
      await worktreeRead(path, [
        "rev-parse",
        "--show-toplevel",
        "--show-prefix",
      ])
    ).split("\n");
    return { top, prefix };
  }
  async worktreeDetails(path: string): Promise<readonly ListedWorktree[]> {
    // `-z` ends each line with NUL, so a path with a line break survives.
    const text = await worktreeRead(path, [
      "worktree",
      "list",
      "--porcelain",
      "-z",
    ]);
    const listed: ListedWorktree[] = [];
    let block: string[] = [];
    for (const line of text.split("\0")) {
      if (line !== "") {
        block.push(line);
        continue;
      }
      if (block.length > 0) listed.push(parseWorktree(block));
      block = [];
    }
    if (block.length > 0) listed.push(parseWorktree(block));
    return listed;
  }
  async commitOf(path: string, ref: string): Promise<string | null> {
    const result = await git(path, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    ]);
    return result.code === 0 ? result.stdout : null;
  }
  async refName(path: string, ref: string): Promise<string | null> {
    const result = await git(path, [
      "rev-parse",
      "--symbolic-full-name",
      "--quiet",
      ref,
    ]);
    // A plain commit answers "" with exit 0; a name Git doesn't know exits
    // non-zero. Both are "no branch" here.
    return result.code === 0 && result.stdout ? result.stdout : null;
  }
  async originHead(path: string): Promise<string | null> {
    const result = await git(path, [
      "symbolic-ref",
      "--quiet",
      "refs/remotes/origin/HEAD",
    ]);
    return result.code === 0 ? result.stdout : null;
  }
  async isShallow(path: string): Promise<boolean> {
    return (
      (await worktreeRead(path, ["rev-parse", "--is-shallow-repository"])) ===
      "true"
    );
  }
  async indexBlobs(
    worktree: string,
    paths: readonly string[],
  ): Promise<readonly PathBlob[]> {
    const text = await worktreeRead(worktree, [
      "ls-files",
      "--stage",
      "-z",
      "--",
      ...paths,
    ]);
    return nulList(text).map((line) => {
      const [meta = "", path = ""] = line.split("\t");
      return { path, oid: meta.split(" ")[1] ?? "" };
    });
  }
  async dirtyPaths(
    worktree: string,
    paths: readonly string[],
  ): Promise<readonly string[]> {
    const text = await worktreeRead(worktree, [
      ...(await filterSettings(worktree)),
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--ignored=traditional",
      // Git would run a second `status` there, with that repository's settings.
      "--ignore-submodules=all",
      "--no-renames",
      "--",
      ...paths,
    ]);
    // `?` and `!` have one field before the path, `1` has eight and `u` ten.
    const fields: Record<string, number> = { "?": 1, "!": 1, "1": 8, u: 10 };
    return nulList(text).flatMap((line) => {
      const skip = fields[line[0] ?? ""];
      return skip ? [line.split(" ").slice(skip).join(" ")] : [];
    });
  }
  async hashFiles(
    worktree: string,
    paths: readonly string[],
  ): Promise<readonly string[]> {
    if (paths.length === 0) return [];
    const text = await worktreeRead(
      worktree,
      [...(await filterSettings(worktree)), "hash-object", "--stdin-paths"],
      paths.map((path) => `${path}\n`).join(""),
    );
    return text.split("\n");
  }
  async historyBlobs(
    path: string,
    revision: string,
    paths: readonly string[],
  ): Promise<readonly PathBlob[]> {
    const text = await worktreeRead(path, [
      "log",
      revision,
      "--no-show-signature",
      "--full-history",
      "-m",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "-z",
      "--format=",
      "--",
      ...paths,
    ]);
    const parts = nulList(text);
    const found: PathBlob[] = [];
    for (let index = 0; index + 1 < parts.length; index++) {
      const change = /^\s*:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) [A-Z]$/u.exec(
        parts[index] as string,
      );
      if (!change) continue;
      const file = parts[++index] as string;
      for (const oid of [change[1], change[2]] as string[])
        if (!/^0+$/u.test(oid)) found.push({ path: file, oid });
    }
    return found;
  }
  async treeBlobs(
    path: string,
    revision: string,
    paths: readonly string[],
  ): Promise<readonly PathBlob[]> {
    if (paths.length === 0) return [];
    const text = await worktreeRead(path, [
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      revision,
      "--",
      ...paths,
    ]);
    return nulList(text).map((line) => {
      const tab = line.indexOf("\t");
      return {
        path: line.slice(tab + 1),
        oid: line.slice(0, tab).split(" ")[2] ?? "",
      };
    });
  }
  async blobTexts(
    repositoryPath: string,
    oids: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    const answers = new Map<string, string>();
    if (oids.length === 0) return answers;
    const text = await worktreeRead(
      repositoryPath,
      ["cat-file", "--batch"],
      `${oids.join("\n")}\n`,
      true,
    ).catch(() => "");
    // Each answer is `<oid> blob <size>\n` + that many bytes + one newline.
    // Anything else (missing, not a blob) answers no content.
    let at = 0;
    for (const oid of oids) {
      const end = text.indexOf("\n", at);
      if (end < 0) return answers;
      const size = /^[0-9a-f]+ blob (\d+)$/u.exec(text.slice(at, end))?.[1];
      at = end + 1;
      if (size === undefined) continue;
      const next = at + Number(size);
      if (next > text.length) return answers;
      answers.set(
        oid,
        Buffer.from(text.slice(at, next), "latin1").toString("utf8"),
      );
      at = next + 1;
    }
    return answers;
  }
  async readRevision(repositoryPath: string, ref: string): Promise<string> {
    return requiredGit(repositoryPath, ["rev-parse", "--verify", ref]);
  }

  /** QCLI-563: the content-addressed id of the tree at `<revision>:<path>`.
   *  `--verify` rejects an object that is absent (a pruned tree, a path that
   *  holds no tree), which the caller reads as "no cache key, so read it the
   *  normal way" rather than as a failure. */
  async treeHash(
    repositoryPath: string,
    revision: string,
    path: string,
  ): Promise<string> {
    return requiredGit(repositoryPath, [
      "rev-parse",
      "--verify",
      `${revision}:${path}`,
    ]);
  }

  /** QCLI-563 (F10): many object probes in one `git cat-file --batch-check`.
   *  `--batch-check` echoes each input line in order and answers either
   *  `<oid> <type> <size>`, `<input> missing`, or `<input> ambiguous`. Only an
   *  EXACT `${spec} missing` line means "absent" (mapped to null). An ambiguous
   *  or unparseable line is left OUT of the map -- the port contract is that
   *  "unanswerable" is absent, so the caller falls back to a per-spec probe
   *  rather than mistaking a refusal for a missing object. Any line/spec
   *  misalignment (including extra lines), or a spec carrying a newline, returns
   *  an EMPTY map for the same reason. */
  async batchCheck(
    repositoryPath: string,
    specs: readonly string[],
  ): Promise<ReadonlyMap<string, string | null>> {
    const answers = new Map<string, string | null>();
    if (specs.length === 0) return answers;
    if (specs.some((spec) => spec.includes("\n") || spec.includes("\r")))
      return answers;
    const result = await git(repositoryPath, ["cat-file", "--batch-check"], {
      stdin: `${specs.join("\n")}\n`,
    });
    if (result.code !== 0) return answers;
    const lines = result.stdout.split("\n");
    if (lines.length !== specs.length) return answers;
    for (const [index, spec] of specs.entries()) {
      const line = lines[index] ?? "";
      if (line === `${spec} missing`) {
        answers.set(spec, null);
        continue;
      }
      const oid = line.split(/\s+/u)[0] ?? "";
      // Present objects are `<oid> <type> <size>`; anything else (including
      // `<spec> ambiguous`) is left unanswered.
      if (/^[0-9a-f]{40}$/u.test(oid) && line.split(/\s+/u).length === 3)
        answers.set(spec, oid);
    }
    return answers;
  }

  async readBlob(
    repositoryPath: string,
    revision: string,
    path: string,
  ): Promise<string | null> {
    const result = await git(repositoryPath, [
      "cat-file",
      "blob",
      `${revision}:${path}`,
    ]);
    return result.code === 0 ? result.stdout : null;
  }

  async listFiles(
    repositoryPath: string,
    revision: string,
    prefix: string,
  ): Promise<readonly string[]> {
    const result = await git(repositoryPath, [
      "ls-tree",
      "-r",
      "--name-only",
      revision,
      prefix,
    ]);
    if (result.code !== 0) return [];
    return result.stdout.split("\n").filter((line) => line.length > 0);
  }

  /** QCLI-417: the strict variant -- a refused listing throws instead of
   *  answering `[]`. An absent prefix still answers `[]`, because Git exits 0
   *  for one. */
  async listFilesRequired(
    repositoryPath: string,
    revision: string,
    prefix: string,
  ): Promise<readonly string[]> {
    const output = await requiredGit(repositoryPath, [
      "ls-tree",
      "-r",
      "--name-only",
      revision,
      prefix,
    ]);
    return output.split("\n").filter((line) => line.length > 0);
  }

  /** QCLI-563: the strict listing with each path's blob oid, which `ls-tree`
   *  already reports (`<mode> <type> <oid>\t<path>`). One process, no per-path
   *  hash. An absent prefix answers `[]`; a refused listing throws. */
  async listBlobsRequired(
    repositoryPath: string,
    revision: string,
    prefix: string,
  ): Promise<readonly { readonly path: string; readonly oid: string }[]> {
    const output = await requiredGit(repositoryPath, [
      "ls-tree",
      "-r",
      revision,
      prefix,
    ]);
    return parseBlobListing(output, `git ls-tree -r ${revision} ${prefix}`);
  }

  async mergeBase(
    repositoryPath: string,
    a: string,
    b: string,
  ): Promise<string> {
    // requiredGit, not the defensive `[]`/null shape listFiles and readBlob
    // keep: a caller asking for a merge base needs to hear that there is none,
    // and the two failures behind this exit (an unresolvable ref, unrelated
    // histories) are the check's own two reportable inputs.
    return requiredGit(repositoryPath, ["merge-base", a, b]);
  }

  async listRefs(repositoryPath: string): Promise<readonly string[]> {
    const result = await git(repositoryPath, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads",
      "refs/remotes",
    ]);
    if (result.code !== 0) return [];
    return result.stdout.split("\n").filter((line) => line.length > 0);
  }

  async listWorktrees(repositoryPath: string): Promise<readonly string[]> {
    const result = await git(repositoryPath, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    if (result.code !== 0) return [];
    return result.stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length).trim())
      .filter((path) => path.length > 0);
  }

  async currentBranch(repositoryPath: string): Promise<string | null> {
    const result = await git(repositoryPath, [
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    if (result.code !== 0) return null;
    const name = result.stdout.trim();
    // `--abbrev-ref` answers the literal "HEAD" on a detached checkout. That
    // is not a branch name, and returning it would have the listing claim to
    // be scoped to a branch called HEAD.
    return name === "" || name === "HEAD" ? null : name;
  }

  /**
   * QCLI-417. `ls-remote` is a read of the remote's advertised refs and writes
   * nothing local; a non-zero exit is a remote that could not be reached, not
   * an absent ref, so it throws rather than answering null.
   */
  async remoteRevision(
    repositoryPath: string,
    remote: string,
    ref: string,
  ): Promise<string | null> {
    const output = await remoteGit(repositoryPath, ["ls-remote", remote, ref]);
    for (const line of output.split("\n")) {
      const [sha, name] = line.split("\t");
      if (name === ref && sha && /^[0-9a-f]{40}$/.test(sha)) return sha;
    }
    return null;
  }

  /**
   * QCLI-417. A bare refspec (`<ref>`, never `<ref>:<dest>`) plus `--refmap=`
   * so the fetch writes FETCH_HEAD and objects and moves NO ref: without the
   * empty refmap, Git's opportunistic update still moves
   * `refs/remotes/<remote>/<branch>` for a branch refspec, measured here as
   * `refs/remotes/origin/dev` jumping from the stale local tip to the remote's
   * one and changing a later QCLI-316 `scope` answer. `--no-tags` keeps an
   * unrelated tag fetch out of a read-only listing.
   */
  async fetchRef(
    repositoryPath: string,
    remote: string,
    ref: string,
  ): Promise<void> {
    await remoteGit(repositoryPath, [
      "fetch",
      "--no-tags",
      "--refmap=",
      remote,
      ref,
    ]);
  }

  async hasRevision(
    repositoryPath: string,
    revision: string,
  ): Promise<boolean> {
    // `^{commit}` peels a tag or an annotated ref to the commit it names and
    // fails for a revision that only names a tree or blob, so this answers
    // "can I read a commit's tree here" rather than "does some object with
    // this name exist".
    const result = await git(repositoryPath, [
      "cat-file",
      "-e",
      `${revision}^{commit}`,
    ]);
    return result.code === 0;
  }

  /** QCLI-417. A missing remote is an `absent` answer, not a throw: "there is
   * no origin here" is one of the view's own reportable outcomes. The address
   * itself stays in this file. */
  async remoteForge(
    repositoryPath: string,
    remote: string,
  ): Promise<OriginRemote> {
    const result = await git(repositoryPath, ["remote", "get-url", remote]);
    if (result.code !== 0 || result.stdout.length === 0)
      return { kind: "absent" };
    const slug = githubSlug(result.stdout);
    return slug === null ? { kind: "unsupported" } : { kind: "github", slug };
  }

  async commit(operation: GitOperation): Promise<GitOperationResult> {
    this.assertOperationScope(operation);
    const prepared = await this.withPreparationLock(
      operation.repositoryPath,
      async (): Promise<
        | GitOperationResult
        | {
            readonly prepared: true;
            readonly revision: string;
            readonly recovered?: boolean;
          }
      > => {
        const existing = await this.findOperation(
          operation.repositoryPath,
          operation.targetRef,
          operation.operationId,
        );
        const expectedDigest = operationDigest(operation);
        if (existing) {
          if (existing.digest === expectedDigest) {
            return {
              prepared: true,
              revision: existing.revision,
              recovered: true,
            };
          }
          return this.operationConflict(operation, existing.revision);
        }

        const current = await this.readRevision(
          operation.repositoryPath,
          operation.targetRef,
        );
        if (current !== operation.expectedRevision)
          return this.casConflict(operation, current);

        const indexPath = join(
          await this.commonDirectory(operation.repositoryPath),
          `quest-operation-${crypto.randomUUID()}.index`,
        );
        try {
          await requiredGit(
            operation.repositoryPath,
            ["read-tree", operation.expectedRevision],
            {
              env: { GIT_INDEX_FILE: indexPath },
            },
          );
          for (const change of operation.changes) {
            if (change.content === null) {
              await requiredGit(
                operation.repositoryPath,
                ["update-index", "--force-remove", "--", change.path],
                {
                  env: { GIT_INDEX_FILE: indexPath },
                },
              );
              continue;
            }
            const blob = await requiredGit(
              operation.repositoryPath,
              ["hash-object", "-w", "--stdin"],
              {
                stdin: change.content,
              },
            );
            await requiredGit(
              operation.repositoryPath,
              [
                "update-index",
                "--add",
                "--cacheinfo",
                `100644,${blob},${change.path}`,
              ],
              {
                env: { GIT_INDEX_FILE: indexPath },
              },
            );
          }
          const tree = await requiredGit(
            operation.repositoryPath,
            ["write-tree"],
            {
              env: { GIT_INDEX_FILE: indexPath },
            },
          );
          await operation.checkpoint?.("staged");
          const revision = await requiredGit(
            operation.repositoryPath,
            ["commit-tree", tree, "-p", operation.expectedRevision],
            { stdin: this.message(operation, expectedDigest) },
          );
          await this.recordJournal(
            operation.repositoryPath,
            operation.operationId,
            revision,
          );
          await operation.checkpoint?.("committed");
          return { prepared: true, revision };
        } finally {
          await rm(indexPath, { force: true });
        }
      },
    );
    return "prepared" in prepared
      ? this.updateRef(
          operation,
          prepared.revision,
          operation.checkpoint,
          prepared.recovered ?? false,
        )
      : prepared;
  }

  async synchronize(
    operation: GitSynchronization,
  ): Promise<GitOperationResult> {
    for (const namespace of operation.sharedNamespaces ?? [])
      assertSafePath(namespace);
    const prepared = await this.withPreparationLock(
      operation.repositoryPath,
      async (): Promise<
        | GitOperationResult
        | {
            readonly prepared: true;
            readonly revision: string;
            readonly recovered?: boolean;
          }
      > => {
        const existing = await this.findOperation(
          operation.repositoryPath,
          operation.targetRef,
          operation.operationId,
        );
        const expectedDigest = operationDigest(operation);
        if (existing) {
          if (existing.digest === expectedDigest) {
            const intended = existing.result ?? existing.revision;
            const current = await this.readRevision(
              operation.repositoryPath,
              operation.targetRef,
            );
            if (current === intended)
              return { kind: "success", revision: intended, recovered: true };
            if (current !== operation.expectedRevision)
              return this.casConflict(operation, current);
            return { prepared: true, revision: intended, recovered: true };
          }
          return this.operationConflict(operation, existing.revision);
        }
        const current = await this.readRevision(
          operation.repositoryPath,
          operation.targetRef,
        );
        if (current !== operation.expectedRevision)
          return this.casConflict(operation, current);
        if (operation.sourceRevision === current)
          return this.recordSynchronizationNoop(operation, current);
        const base = await requiredGit(operation.repositoryPath, [
          "merge-base",
          current,
          operation.sourceRevision,
        ]);
        if (base === operation.sourceRevision)
          return this.recordSynchronizationNoop(operation, current);
        if (base === current) {
          await this.recordSynchronizationNoop(
            operation,
            operation.sourceRevision,
          );
          return { prepared: true, revision: operation.sourceRevision };
        }

        const targetChanges = await this.changedPaths(
          operation.repositoryPath,
          base,
          current,
        );
        const sourceChanges = await this.changedPaths(
          operation.repositoryPath,
          base,
          operation.sourceRevision,
        );
        const conflicts = [...targetChanges]
          .filter(
            (path) =>
              sourceChanges.has(path) ||
              (operation.sharedNamespaces ?? []).some(
                (prefix) =>
                  isPrefix(prefix, path) &&
                  [...sourceChanges].some((other) => isPrefix(prefix, other)),
              ),
          )
          .sort();
        if (conflicts.length)
          return this.integrationConflict(operation, current, conflicts);

        const merged = await git(operation.repositoryPath, [
          "merge-tree",
          "--write-tree",
          current,
          operation.sourceRevision,
        ]);
        if (merged.code !== 0)
          return this.integrationConflict(
            operation,
            current,
            [...targetChanges, ...sourceChanges].sort(),
          );
        const revision = await requiredGit(
          operation.repositoryPath,
          [
            "commit-tree",
            merged.stdout,
            "-p",
            current,
            "-p",
            operation.sourceRevision,
          ],
          {
            stdin: this.message(operation, expectedDigest),
          },
        );
        await this.recordJournal(
          operation.repositoryPath,
          operation.operationId,
          revision,
        );
        return { prepared: true, revision };
      },
    );
    return "prepared" in prepared
      ? this.updateRef(
          operation,
          prepared.revision,
          operation.checkpoint,
          prepared.recovered ?? false,
        )
      : prepared;
  }

  async push(operation: GitPush): Promise<GitOperationResult> {
    const expectedRevision = await this.readRevision(
      operation.repositoryPath,
      operation.sourceRef,
    );
    const result = await git(operation.repositoryPath, [
      "push",
      "--porcelain",
      operation.remote,
      `${operation.sourceRef}:${operation.targetRef}`,
    ]);
    if (result.code === 0)
      return { kind: "success", revision: expectedRevision, recovered: false };
    const remote = await git(operation.repositoryPath, [
      "ls-remote",
      operation.remote,
      operation.targetRef,
    ]);
    const actualRevision = remote.stdout.split(/\s/u)[0] || "";
    return {
      kind: "conflict",
      code: "push_rejected",
      expectedRevision,
      actualRevision,
      paths: [],
    };
  }

  /** QCLI-563: the common directory every worktree of this clone shares, made
   *  public so the across-refs cache can live under it. */
  async commonDirectory(repositoryPath: string): Promise<string> {
    const value = await requiredGit(repositoryPath, [
      "rev-parse",
      "--git-common-dir",
    ]);
    return resolve(repositoryPath, value);
  }

  private assertOperationScope(operation: GitOperation): void {
    if (!operation.ownedPaths.length)
      throw new GitPreparationError("An operation must own at least one path.");
    const owned = new Set<string>();
    const changed = new Set<string>();
    for (const path of operation.ownedPaths) {
      assertSafePath(path);
      if (owned.has(path))
        throw new GitPreparationError("Operation-owned paths must be unique.");
      owned.add(path);
    }
    for (const change of operation.changes) {
      assertSafePath(change.path);
      if (!owned.has(change.path) || changed.has(change.path))
        throw new GitPreparationError(
          "Changes must exactly match predeclared operation-owned paths.",
        );
      changed.add(change.path);
    }
    if (changed.size !== owned.size)
      throw new GitPreparationError(
        "Changes must exactly match predeclared operation-owned paths.",
      );
  }

  private async withPreparationLock<T>(
    repositoryPath: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const commonDirectory = await this.commonDirectory(repositoryPath);
    const previous =
      preparationQueues.get(commonDirectory) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => next);
    preparationQueues.set(commonDirectory, queued);
    await previous;
    const lockDirectory = join(
      commonDirectory,
      "quest-operation-preparation.lock",
    );
    let acquired = false;
    try {
      await this.acquirePreparationLock(lockDirectory);
      acquired = true;
      return await action();
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") {
        throw new GitPreparationError(
          "Another local process is preparing a Git operation.",
        );
      }
      throw error;
    } finally {
      if (acquired) await rm(lockDirectory, { recursive: true, force: true });
      release();
      if (preparationQueues.get(commonDirectory) === queued)
        preparationQueues.delete(commonDirectory);
    }
  }

  /** A directory creation is cross-process atomic; dead owners are reclaimed. */
  private async acquirePreparationLock(lockDirectory: string): Promise<void> {
    for (;;) {
      try {
        await mkdir(lockDirectory);
        await writeFile(
          join(lockDirectory, "owner.json"),
          JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
          "utf8",
        );
        return;
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") throw error;
        if (await this.lockOwnerIsDead(lockDirectory)) {
          await rm(lockDirectory, { recursive: true, force: true });
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  }

  private async lockOwnerIsDead(lockDirectory: string): Promise<boolean> {
    try {
      const owner = JSON.parse(
        await readFile(join(lockDirectory, "owner.json"), "utf8"),
      ) as { pid?: unknown };
      if (typeof owner.pid !== "number" || !Number.isInteger(owner.pid))
        return true;
      try {
        process.kill(owner.pid, 0);
        return false;
      } catch {
        return true;
      }
    } catch {
      try {
        return Date.now() - (await stat(lockDirectory)).mtimeMs > 100;
      } catch {
        return true;
      }
    }
  }

  private async findOperation(
    repositoryPath: string,
    ref: string,
    operationId: string,
  ) {
    // OTSK-769: fixed settings for this read, whatever the repository's are.
    const journal = await git(repositoryPath, [
      "log",
      "--no-show-signature",
      "--format=%H%x00%B%x1e",
      this.journalRef(operationId),
    ]);
    if (journal.code === 0) {
      const found = parseOperationCommit(journal.stdout, operationId);
      if (found) return found;
    }
    const result = await git(repositoryPath, [
      "log",
      "--no-show-signature",
      "--format=%H%x00%B%x1e",
      ref,
    ]);
    return result.code === 0
      ? parseOperationCommit(result.stdout, operationId)
      : undefined;
  }

  private journalRef(operationId: string): string {
    return `refs/quest/operations/${digest(operationId)}`;
  }

  private async recordJournal(
    repositoryPath: string,
    operationId: string,
    revision: string,
  ): Promise<void> {
    await requiredGit(repositoryPath, [
      "update-ref",
      this.journalRef(operationId),
      revision,
    ]);
  }

  private async recordSynchronizationNoop(
    operation: GitSynchronization,
    revision: string,
  ): Promise<GitOperationResult> {
    const tree = await requiredGit(operation.repositoryPath, [
      "rev-parse",
      `${revision}^{tree}`,
    ]);
    const journal = await requiredGit(
      operation.repositoryPath,
      ["commit-tree", tree, "-p", revision],
      {
        stdin: `${this.message(operation, operationDigest(operation))}Quest-Result-Revision: ${revision}\n`,
      },
    );
    await this.recordJournal(
      operation.repositoryPath,
      operation.operationId,
      journal,
    );
    return { kind: "success", revision, recovered: false };
  }

  private async changedPaths(
    repositoryPath: string,
    base: string,
    revision: string,
  ): Promise<Set<string>> {
    const output = await requiredGit(repositoryPath, [
      "diff",
      "--name-only",
      base,
      revision,
    ]);
    return new Set(output ? output.split("\n") : []);
  }

  private message(
    operation: GitOperation | GitSynchronization,
    operationDigest: string,
  ): string {
    return `${operation.message}\n\nQuest-Operation-Id: ${operation.operationId}\nQuest-Operation-Digest: ${operationDigest}\n`;
  }

  private async updateRef(
    operation: GitOperation | GitSynchronization,
    revision: string,
    checkpoint?: (
      phase: "staged" | "committed" | "cas",
    ) => void | Promise<void>,
    recovered = false,
  ): Promise<GitOperationResult> {
    await checkpoint?.("cas");
    const result = await git(operation.repositoryPath, [
      "update-ref",
      operation.targetRef,
      revision,
      operation.expectedRevision,
    ]);
    if (result.code === 0) return { kind: "success", revision, recovered };
    return this.casConflict(
      operation,
      await this.readRevision(operation.repositoryPath, operation.targetRef),
    );
  }

  private casConflict(
    operation: GitOperation | GitSynchronization,
    actualRevision: string,
  ): GitOperationConflict {
    return {
      kind: "conflict",
      code: "cas_conflict",
      expectedRevision: operation.expectedRevision,
      actualRevision,
      paths: [],
    };
  }

  private operationConflict(
    operation: GitOperation | GitSynchronization,
    actualRevision: string,
  ): GitOperationConflict {
    return {
      kind: "conflict",
      code: "operation_conflict",
      expectedRevision: operation.expectedRevision,
      actualRevision,
      paths: [],
    };
  }

  private integrationConflict(
    operation: GitSynchronization,
    actualRevision: string,
    paths: readonly string[],
  ): GitOperationConflict {
    return {
      kind: "conflict",
      code: "integration_conflict",
      expectedRevision: operation.expectedRevision,
      actualRevision,
      paths,
    };
  }
}

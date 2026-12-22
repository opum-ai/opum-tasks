import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import {
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
} from "../../domain/data-directory.ts";
import {
  legacyClaudeQuestSkillPath,
  legacyCodexQuestSkillPath,
  questSkillMarker,
} from "../agents/agent-instructions.ts";

/**
 * OTSK-602 / DEC-317 Q3 and ADR section 11: `opum tasks migrate` moves the
 * legacy `.quest/` directory to `.opum/tasks/`, rewrites every `$schema` path
 * and the managed instruction blocks, and nothing else. No backup (git is the
 * backup), never a commit, and it refuses rather than merge.
 *
 * Three orderings are load-bearing. Content is rewritten BEFORE the directory
 * moves, and every step that fails is undone, so a failure leaves the workspace
 * exactly as it was. A `.quest` that is a symbolic link is refused rather than
 * followed. And a `$schema` value is rewritten by resolving the file it points
 * at, never by substituting the directory name: the data directory gets one
 * level deeper, so `.quest/tasks/x.json` holding `../../.quest/s` must come out
 * as `../../../.opum/tasks/s`, not `../../.opum/tasks/s`.
 */

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;
/** Global on purpose: a file carrying two managed blocks is malformed (and
 * `agents --check` reports it), but migrate still rewrites every block it
 * finds rather than silently leaving the second one pointing at `.quest/`. */
const BLOCK =
  /(<!-- quest:agent-instructions:begin -->)([\s\S]*?)(<!-- quest:agent-instructions:end -->)/gu;
/** Skill directories the pre-rename release wrote; migrate only reports them.
 * The two paths are the exporter's own constants, not a second copy of them.
 * Presence alone is not enough: a file at one of these paths is ours only when
 * it carries the generated marker (DEC-329 (a1)), so a user's own skill is
 * never reported as a leftover. */
const LEGACY_SKILL_PATHS = [
  legacyClaudeQuestSkillPath,
  legacyCodexQuestSkillPath,
] as const;
const REWRITABLE = /\.(json|toml|md|ya?ml)$/u;

export type MigrationRewriteKind = "schema-path" | "instruction-block";

export interface MigrationRewrite {
  /** Path in the migrated layout (relative to the workspace root). */
  readonly path: string;
  readonly kind: MigrationRewriteKind;
}

export interface MigrationReport {
  /**
   * DEC-329 rule 1: a dry run's report says `planned` -- it never claims
   * `migrated`, because nothing moved. The other three outcomes keep their
   * meaning, and a dry run with nothing to migrate still reports those.
   */
  readonly outcome:
    | "planned"
    | "migrated"
    | "already-migrated"
    | "nothing-to-migrate";
  readonly dryRun: boolean;
  readonly from: string;
  readonly to: string;
  readonly moves: readonly { readonly from: string; readonly to: string }[];
  readonly rewrites: readonly MigrationRewrite[];
  /**
   * DEC-329 rule 1: the uncommitted entries under the paths migrate would
   * touch, as git names them. A dry run returns them and still exits 5; a real
   * run refuses before writing anything. Empty on a clean tree, outside a git
   * worktree, or when there is nothing to migrate.
   */
  readonly dirty: readonly string[];
  /** True when the move and rewrites were staged with git (a worktree). */
  readonly staged: boolean;
  readonly leftovers: readonly string[];
  readonly message: string;
}

/** A refusal that maps to exit 5 (conflict): nothing was written. */
export class MigrationConflict extends Error {}

/** The workspace is migrated on disk but its git index still records the old
 * location (staging them did not, or an earlier run was killed between the
 * move and the index update), or git could not be asked. Maps to exit 6
 * (drift): the next run detects the stale index and names the same git command
 * rather than reporting already-migrated, so the remedy is the command the
 * message names, not a retry. */
export class MigrationStagingFailure extends Error {}

/** `.quest` -> `.opum/tasks` in a path value: `scheme://` and a bare fragment
 * are not paths, so they are returned untouched even when they mention the
 * legacy directory. */
const URL_OR_FRAGMENT = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|#)/u;
/** An absolute filesystem path, POSIX or Windows (`C:/...`), after separators
 * are normalized. */
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:\/)/u;

/** What a schema rewrite needs to place one value: the workspace root the two
 * data directories live under, and the rewriting file's own directory before
 * and after the move. */
export interface SchemaRewriteLocation {
  readonly root: string;
  readonly from: string;
  readonly to: string;
}

const slashed = (value: string): string => value.replaceAll("\\", "/");

/** One path value, mapped onto the new layout.
 *
 * The data directory gets one level DEEPER (`.quest/` -> `.opum/tasks/`), so a
 * relative value cannot be rewritten by substitution: `../../.quest/x` written
 * into `.opum/tasks/tasks/` would resolve to `.opum/.opum/tasks/x`. What must
 * be preserved is the FILE the value pointed at, so the old value is resolved
 * against the file's old directory, mapped into the new directory when it lived
 * under the legacy one, and expressed relative to the file's new directory. A
 * relative value that never mentioned `.quest/` still shifts by the same level.
 * An absolute path under the legacy directory maps directly and stays absolute,
 * and a URL is left exactly as it was. */
export function rewriteSchemaPathValue(
  value: string,
  location: SchemaRewriteLocation,
): string {
  const text = value.trim();
  if (text === "" || URL_OR_FRAGMENT.test(text)) return value;
  const windows = text.includes("\\");
  const normalized = slashed(text);
  const legacyRoot = posix.join(slashed(location.root), LEGACY_DATA_DIRECTORY);
  const newRoot = posix.join(slashed(location.root), NEW_DATA_DIRECTORY);
  const absolute = ABSOLUTE_PATH.test(normalized);
  const target = posix.normalize(
    absolute ? normalized : posix.join(slashed(location.from), normalized),
  );
  const mapped =
    target === legacyRoot || target.startsWith(`${legacyRoot}/`)
      ? posix.join(newRoot, posix.relative(legacyRoot, target))
      : target;
  const next = absolute
    ? mapped
    : posix.relative(slashed(location.to), mapped) || ".";
  return windows ? next.replaceAll("/", "\\") : next;
}

/** `.quest/` -> `.opum/tasks/` inside `$schema` values only. */
export function rewriteSchemaPaths(
  text: string,
  location: SchemaRewriteLocation,
): string {
  return text
    .replace(
      /("\$schema"\s*:\s*")((?:[^"\\]|\\.)*)(")/gu,
      (_all, open: string, raw: string, close: string) => {
        // The captured bytes are JSON-escaped (`\\` for one backslash), so the
        // value is decoded before the path maths and re-encoded afterwards. A
        // value this cannot decode is left as it stands.
        const value = unescapeJson(raw);
        if (value === null) return `${open}${raw}${close}`;
        const next = rewriteSchemaPathValue(value, location);
        return `${open}${next === value ? raw : escapeJson(next)}${close}`;
      },
    )
    .replace(
      /(\$schema=)(\S*)/gu,
      (_all, key: string, value: string) =>
        `${key}${rewriteSchemaPathValue(value, location)}`,
    );
}

function unescapeJson(raw: string): string | null {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return null;
  }
}

function escapeJson(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

/** `.quest/` -> `.opum/tasks/` between the managed markers, and only there.
 * Those paths are repository-root relative, so only the directory name moves. */
export function rewriteManagedBlock(text: string): string {
  return text.replace(
    BLOCK,
    (_all, open: string, body: string, close: string) =>
      `${open}${rewritePathValue(body)}${close}`,
  );
}

/** The rewrite migrate applies to one file outside the moving folder -- the
 * instruction files its plan walks -- or null when the path is not one it
 * rewrites or the text would not change. Used by the plan and by the post-kill
 * certainty check, so both rewrite the same bytes the same way. */
function rewriteInstructionText(path: string, text: string): string | null {
  if (!(INSTRUCTION_FILES as readonly string[]).includes(path)) return null;
  const after = rewriteManagedBlock(text);
  return after === text ? null : after;
}

/** CRLF and LF are equal when asking whether the disk holds exactly migrate's
 * rewrite: git can keep a file on disk with different line endings from the
 * blob its index holds (`core.autocrlf`). */
function lineEndingsEqual(a: string, b: string): boolean {
  return a.replaceAll("\r\n", "\n") === b.replaceAll("\r\n", "\n");
}

/** A repo-root-relative `.quest/` mention in prose, and nothing else. */
function rewritePathValue(value: string): string {
  return value
    .split(`${LEGACY_DATA_DIRECTORY}/`)
    .join(`${NEW_DATA_DIRECTORY}/`)
    .replace(/\.quest(?=\\)/gu, NEW_DATA_DIRECTORY);
}

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string | null;
}

/** Large enough for `ls-files` and `diff` on a very large index; a run past
 * it reports an error and is handled as "could not ask git", never as clean. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function git(root: string, args: readonly string[]): GitResult {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ? result.error.message : null,
  };
}

function gitFailureReason(result: GitResult): string {
  const stderr = result.stderr.trim();
  if (stderr.length > 0) return stderr;
  if (result.error !== null) return result.error;
  return `git exited with status ${result.code}`;
}

/** The nearest `.git` entry at or above `root`, as an absolute path, or null
 * when there is none. A linked worktree has a `.git` FILE and a workspace
 * below the repository top has it at an ancestor, so existence -- never
 * directory-ness -- is the test. That difference is also how "no repository
 * here" is told apart from "a repository is here but git failed": when no
 * `.git` entry exists at or above the root there is nothing to ask, so a
 * repository-free folder needs no git executable at all. */
function findGitEntry(root: string): string | null {
  let current = resolve(root);
  for (;;) {
    const candidate = join(current, ".git");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Whether git lists any path under the legacy folder in the index, as an
 * index-backed check rather than a worktree scan. NUL separated, so a path is
 * never split on spaces or decoded through a locale. */
function indexedLegacyPaths(root: string, gitEntry: string): readonly string[] {
  const result = git(root, ["ls-files", "-z", "--", LEGACY_DATA_DIRECTORY]);
  if (result.code !== 0)
    throw new MigrationStagingFailure(
      `Could not ask git whether ${LEGACY_DATA_DIRECTORY}/ is still in the index: a .git entry exists at ${gitEntry}, but git ls-files failed: ${gitFailureReason(result)}. Nothing was written.`,
    );
  return result.stdout.split("\0").filter((path) => path.length > 0);
}

/** The index lock's path for this worktree, or null when git cannot say. */
function indexLockPath(root: string): string | null {
  const result = git(root, ["rev-parse", "--git-path", "index.lock"]);
  if (result.code !== 0) return null;
  const value = result.stdout.trim();
  if (value === "") return null;
  return isAbsolute(value) ? value : resolve(root, value);
}

/** A sentence naming a lock that is actually present, or empty text. */
function lockNotice(root: string): string {
  const lock = indexLockPath(root);
  if (lock === null || !existsSync(lock)) return "";
  return `A git index lock is present at ${lock}: remove it only when no git process is running, then run the command named below.`;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+,-]+$/u.test(value)) return value;
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("$", "\\$")
    .replaceAll("`", "\\`");
  return `"${escaped}"`;
}

/** The one git command text both staging gaps name. The old folder is named
 * only when the index still lists it: `git add` fails on a pathspec git does
 * not know, and the deletion of the old paths belongs to this command. */
function stagingCommand(
  oldFolderIndexed: boolean,
  paths: readonly string[],
): string {
  const named = [
    ...(oldFolderIndexed ? [LEGACY_DATA_DIRECTORY] : []),
    ...paths.filter((path) => path !== LEGACY_DATA_DIRECTORY),
  ];
  return `git add -A -- ${named.map(shellQuote).join(" ")}`;
}

function migrationFailureMessage(parts: readonly string[]): string {
  return parts.filter((part) => part.length > 0).join(" ");
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** True only for a symbolic link. `stat` follows one, so the classification
 * above cannot tell a real `.quest/` from a link pointing anywhere. */
async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether anything at all is at `path`, a link included. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** The file's text, or null when its bytes are not UTF-8. A file migrate cannot
 * decode is moved unchanged rather than decoded and re-encoded: rewriting it
 * would replace every byte outside ASCII, and no `$schema` value needs that.
 * `ignoreBOM` keeps a BOM as U+FEFF, so a file that has one keeps it. */
async function readUtf8(path: string): Promise<string | null> {
  const bytes = await readFile(path);
  try {
    return new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
  } catch {
    return null;
  }
}

/** The pre-rename skill files still on disk that are Quest's own: present AND
 * carrying the generated marker (DEC-329 (a1), the predicate opum-context's
 * `leftoverSkillPaths` applies). A file at a legacy path without the marker is
 * the user's own and is never reported as ours; an unreadable one cannot be
 * proven ours, so it is not reported either. */
async function leftoverSkillPaths(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const path of LEGACY_SKILL_PATHS) {
    const file = join(root, path);
    if (!existsSync(file)) continue;
    let text: string | null;
    try {
      text = await readUtf8(file);
    } catch {
      continue;
    }
    if (text !== null && text.includes(questSkillMarker)) found.push(path);
  }
  return found;
}

async function walk(directory: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

interface OutsideRewriteState {
  /** Files whose disk text is exactly the rewrite of their indexed text. */
  readonly certain: readonly string[];
  /** Files whose indexed text migrate would rewrite but whose disk text holds
   * more than that, so migrate cannot tell its own work from the user's. */
  readonly uncertain: readonly string[];
}

/** Which instruction files outside the moving folder migrate certainly
 * rewrote, and which differ in a way migrate cannot attribute to itself. No
 * journal exists: the indexed text is rewritten with the plan's own function
 * and compared with the disk (line endings made equal), and only files that
 * differ between the index and the disk are read, so an unrelated edit can
 * neither be named nor trigger the drift condition. */
async function checkOutsideRewrites(
  root: string,
  gitEntry: string,
): Promise<OutsideRewriteState> {
  const diff = git(root, [
    "diff",
    "--name-only",
    "-z",
    "--relative",
    "--",
    ...INSTRUCTION_FILES,
  ]);
  if (diff.code !== 0)
    throw new MigrationStagingFailure(
      `Could not ask git which rewritten files differ from the index: a .git entry exists at ${gitEntry}, but git diff failed: ${gitFailureReason(diff)}. Nothing was written.`,
    );
  const changed = diff.stdout.split("\0").filter((path) => path.length > 0);
  if (changed.length === 0) return { certain: [], uncertain: [] };
  const prefixResult = git(root, ["rev-parse", "--show-prefix"]);
  if (prefixResult.code !== 0)
    throw new MigrationStagingFailure(
      `Could not ask git for this workspace's path in the repository: a .git entry exists at ${gitEntry}, but git rev-parse failed: ${gitFailureReason(prefixResult)}. Nothing was written.`,
    );
  const prefix = prefixResult.stdout.trim();
  const certain: string[] = [];
  const uncertain: string[] = [];
  for (const path of changed) {
    const show = git(root, ["show", `:${prefix}${path}`]);
    if (show.code !== 0)
      throw new MigrationStagingFailure(
        `Could not ask git for the indexed copy of ${path}: a .git entry exists at ${gitEntry}, but git show failed: ${gitFailureReason(show)}. Nothing was written.`,
      );
    const rewritten = rewriteInstructionText(path, show.stdout);
    if (rewritten === null) continue;
    let disk: string | null = null;
    try {
      disk = await readUtf8(join(root, path));
    } catch {
      disk = null;
    }
    if (disk !== null && lineEndingsEqual(disk, rewritten))
      certain.push(path);
    else uncertain.push(path);
  }
  return { certain, uncertain };
}

/** One sentence naming the outside files whose disk text holds more than
 * migrate's rewrite: at most five by name, then the rest by count. */
function uncertainRewriteNotice(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  const shown = paths.slice(0, 5);
  const rest = paths.length - shown.length;
  const named = shown.map(shellQuote).join(", ");
  const list = rest > 0 ? `${named}, and ${rest} more` : named;
  return `These files hold other changes too, so migrate cannot tell which part is its own: look at \`git status\` and add them yourself: ${list}.`;
}

export async function migrateDataDirectory(
  root: string,
  options: { readonly dryRun: boolean },
): Promise<MigrationReport> {
  const legacyPath = join(root, LEGACY_DATA_DIRECTORY);
  const newPath = join(root, NEW_DATA_DIRECTORY);
  const [hasLegacy, hasNew] = await Promise.all([
    isDirectory(legacyPath),
    isDirectory(newPath),
  ]);
  const leftovers = await leftoverSkillPaths(root);
  const base = {
    dryRun: options.dryRun,
    from: `${LEGACY_DATA_DIRECTORY}/`,
    to: `${NEW_DATA_DIRECTORY}/`,
    moves: [],
    rewrites: [],
    dirty: [],
    staged: false,
    leftovers,
  } as const;

  if (await isSymlink(legacyPath))
    throw new MigrationConflict(
      `${LEGACY_DATA_DIRECTORY} in this workspace is a symbolic link, and migrate will not follow it: moving the link would either move its target or leave the records behind, and nothing on disk says which the workspace meant. Replace it with a real directory, or move the records by hand; nothing was written.`,
    );
  if (hasLegacy && hasNew)
    throw new MigrationConflict(
      `Both ${LEGACY_DATA_DIRECTORY}/ and ${NEW_DATA_DIRECTORY}/ exist, so migrate will not merge them. Reconcile the two into ${NEW_DATA_DIRECTORY}/ by hand; nothing was written.`,
    );
  if (!hasLegacy) {
    if (!hasNew)
      return {
        ...base,
        outcome: "nothing-to-migrate",
        message: `Nothing to migrate: neither ${LEGACY_DATA_DIRECTORY}/ nor ${NEW_DATA_DIRECTORY}/ exists. Nothing was written.`,
      };
    // The new directory is in place and the old one is gone, so the move
    // happened on disk. A kill (or a failed staging) can leave the old paths
    // in the git index; that is not "already migrated" until the index says so.
    const gitEntry = findGitEntry(root);
    if (gitEntry !== null) {
      const oldPaths = indexedLegacyPaths(root, gitEntry);
      const outside = await checkOutsideRewrites(root, gitEntry);
      if (oldPaths.length > 0) {
        const count = oldPaths.length;
        const command = stagingCommand(true, [
          NEW_DATA_DIRECTORY,
          ...outside.certain,
        ]);
        throw new MigrationStagingFailure(
          migrationFailureMessage([
            `A previous migrate moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ on disk, but the git index still lists ${count} ${count === 1 ? "path" : "paths"} under ${LEGACY_DATA_DIRECTORY}/. Nothing was written.`,
            uncertainRewriteNotice(outside.uncertain),
            lockNotice(root),
            `Run: ${command}`,
          ]),
        );
      }
      if (outside.certain.length > 0) {
        const count = outside.certain.length;
        const command = stagingCommand(false, outside.certain);
        throw new MigrationStagingFailure(
          migrationFailureMessage([
            `A previous migrate rewrote ${count} ${count === 1 ? "file" : "files"} outside ${LEGACY_DATA_DIRECTORY}/ before moving it, but the git index does not include ${count === 1 ? "that rewrite" : "those rewrites"}. Nothing was written.`,
            uncertainRewriteNotice(outside.uncertain),
            lockNotice(root),
            `Run: ${command}`,
          ]),
        );
      }
    }
    return {
      ...base,
      outcome: "already-migrated",
      message: `Already migrated: ${NEW_DATA_DIRECTORY}/ is the data directory and ${LEGACY_DATA_DIRECTORY}/ is absent. Nothing was written.`,
    };
  }

  // The plan: which files change, and where each one is written BEFORE the
  // move. `write` is the file's current (legacy) path; `report` is the path it
  // will have afterwards, which is what the report names.
  const rewrites: MigrationRewrite[] = [];
  const edits: {
    readonly write: string;
    readonly before: string;
    readonly content: string;
  }[] = [];
  for (const file of await walk(legacyPath)) {
    if (!REWRITABLE.test(file)) continue;
    const before = await readUtf8(file);
    if (before === null) continue;
    const migrated = join(NEW_DATA_DIRECTORY, relative(legacyPath, file));
    const after = rewriteSchemaPaths(before, {
      root,
      from: dirname(file),
      to: dirname(join(root, migrated)),
    });
    if (after === before) continue;
    const path = migrated.replaceAll("\\", "/");
    rewrites.push({ path, kind: "schema-path" });
    edits.push({ write: file, before, content: after });
  }
  for (const name of INSTRUCTION_FILES) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    const before = await readUtf8(file);
    if (before === null) continue;
    const after = rewriteInstructionText(name, before);
    if (after === null) continue;
    rewrites.push({ path: name, kind: "instruction-block" });
    edits.push({ write: file, before, content: after });
  }

  const gitEntry = findGitEntry(root);
  let inWorktree = false;
  if (gitEntry !== null) {
    const probe = git(root, ["rev-parse", "--is-inside-work-tree"]);
    if (probe.code !== 0)
      throw new MigrationStagingFailure(
        `Could not ask git about this workspace: a .git entry exists at ${gitEntry}, but git rev-parse failed: ${gitFailureReason(probe)}. Nothing was written.`,
      );
    inWorktree = probe.stdout.trim() === "true";
  }
  const touched = [
    LEGACY_DATA_DIRECTORY,
    ...rewrites
      .filter((r) => r.kind === "instruction-block")
      .map((r) => r.path),
  ];
  let dirty: string[] = [];
  if (inWorktree) {
    const status = git(root, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--",
      ...touched,
    ]);
    if (status.code !== 0)
      throw new MigrationStagingFailure(
        `Could not ask git whether the tree is clean: a .git entry exists at ${gitEntry ?? join(root, ".git")}, but git status failed: ${gitFailureReason(status)}. Nothing was written.`,
      );
    dirty = status.stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => line.slice(3));
    // DEC-329 rule 1: the refusal survives the preview. A dry run reports the
    // plan and the dirty entries and lets the caller exit 5; only a real run
    // refuses here, before anything is written.
    if (dirty.length > 0 && !options.dryRun)
      throw new MigrationConflict(
        `The tree has uncommitted changes under the paths migrate would touch (${touched.join(", ")}): ${dirty.join(", ")}. Commit or stash them first; nothing was written.`,
      );
  }

  const moves = [
    { from: `${LEGACY_DATA_DIRECTORY}/`, to: `${NEW_DATA_DIRECTORY}/` },
  ];
  const planned = {
    ...base,
    moves,
    rewrites,
    dirty,
    staged: inWorktree,
  };
  if (options.dryRun)
    return {
      ...planned,
      outcome: "planned",
      message:
        dirty.length === 0
          ? `Dry run: would move ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrite ${rewrites.length} file(s)${inWorktree ? ", staging with git and never committing" : ""}. Nothing was written.`
          : `Dry run: would move ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrite ${rewrites.length} file(s). Nothing was written. The tree has uncommitted changes under the paths migrate would touch (${touched.join(", ")}): ${dirty.join(", ")}; a real run refuses until they are committed or stashed, so this dry run exits 5.`,
    };

  // OTSK-602 review findings: every content write lands BEFORE the move, and
  // the whole sequence -- writes, the directory that holds the new path, and
  // the move itself -- is undone on a throw. A failure (a read-only file, a
  // read-only parent, a racing `.opum/tasks`) therefore leaves the workspace
  // exactly as it was: not a moved directory whose rewrites never ran, and not
  // a legacy tree migrate itself made dirty, which the next run would refuse.
  const newParent = dirname(newPath);
  const parentExisted = await pathExists(newParent);
  const written: { readonly path: string; readonly before: string }[] = [];
  let moved = false;
  try {
    for (const edit of edits) {
      await writeFile(edit.write, edit.content, "utf8");
      written.push({ path: edit.write, before: edit.before });
    }
    await mkdir(newParent, { recursive: true });
    if (inWorktree) {
      const result = git(root, [
        "mv",
        LEGACY_DATA_DIRECTORY,
        NEW_DATA_DIRECTORY,
      ]);
      moved = result.code === 0;
    }
    // Outside a worktree, or when the directory is not tracked by git at all.
    if (!moved) await rename(legacyPath, newPath);
  } catch (error) {
    const unrestored: string[] = [];
    for (const undo of written.reverse()) {
      try {
        await writeFile(undo.path, undo.before, "utf8");
      } catch {
        unrestored.push(relative(root, undo.path).replaceAll("\\", "/"));
      }
    }
    // The parent directory is migrate's own (`<root>/.opum`), so when this run
    // created it and it is still empty it goes too; a non-empty one is left.
    if (!parentExisted)
      try {
        await rm(newParent, { recursive: false });
      } catch {
        // Not empty, or not ours to remove: leaving it changes nothing.
      }
    if (unrestored.length > 0)
      throw new MigrationConflict(
        `A rewrite failed (${error instanceof Error ? error.message : String(error)}) and ${unrestored.join(", ")} could not be put back, so the workspace is partly rewritten. Nothing was moved. Restore those files from git, then re-run.`,
      );
    throw error;
  }
  if (inWorktree && gitEntry !== null) {
    // `git mv` already staged the move of every tracked file; the rewrites and
    // an untracked directory moved by plain rename still need adding. When
    // `git mv` failed and the plain rename succeeded, the index still lists the
    // old folder, so the very same `git add` must name it too or the old paths
    // stay indexed while the run reports that everything was staged.
    const oldFolderIndexed = indexedLegacyPaths(root, gitEntry).length > 0;
    const paths = [
      ...(oldFolderIndexed ? [LEGACY_DATA_DIRECTORY] : []),
      ...rewrites.map((r) => r.path),
      ...(moved ? [] : [NEW_DATA_DIRECTORY]),
    ];
    const add =
      paths.length === 0 ? null : git(root, ["add", "-A", "--", ...paths]);
    if (add !== null && add.code !== 0) {
      // Deliberately NOT rolled back: the workspace is migrated and correct on
      // disk, and undoing it to leave only the index consistent would be the
      // worse of the two states. Exit 6 (drift): the next run detects a stale
      // index (the old paths still listed, a still-unstaged outside rewrite,
      // or a lock blocking staging) and names this same command rather than
      // reporting already-migrated; the remedy is the git command named here,
      // after removing any lock it names.
      const command = stagingCommand(oldFolderIndexed, paths);
      throw new MigrationStagingFailure(
        migrationFailureMessage([
          `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s), but staging them failed: ${gitFailureReason(add)}`,
          lockNotice(root),
          `Run: ${command}`,
        ]),
      );
    }
  }
  return {
    ...planned,
    outcome: "migrated",
    message: `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s)${inWorktree ? "; staged with git, not committed" : ""}.`,
  };
}

/** The line a consumer sees when a legacy skill file is still on disk (DEC-317
 * (a3)): migrate only prints it, and never deletes the file. */
export function leftoverSkillLines(report: MigrationReport): string[] {
  return report.leftovers.map(
    (path) =>
      `Leftover: ${path} is from the pre-rename release and is not removed by migrate. Regenerate the skill, then delete ${dirname(path)}/ by hand.`,
  );
}

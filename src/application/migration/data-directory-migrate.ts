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
import { dirname, join, posix, relative } from "node:path";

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

/** The move and the rewrites succeeded, but staging them did not. Maps to exit
 * 6 (drift): the workspace changed, and re-running migrate reports it as
 * already migrated rather than repairing the index, so the remedy is the git
 * command the message names, not a retry. */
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

/** A repo-root-relative `.quest/` mention in prose, and nothing else. */
function rewritePathValue(value: string): string {
  return value
    .split(`${LEGACY_DATA_DIRECTORY}/`)
    .join(`${NEW_DATA_DIRECTORY}/`)
    .replace(/\.quest(?=\\)/gu, NEW_DATA_DIRECTORY);
}

function git(
  root: string,
  args: readonly string[],
): { code: number; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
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
  if (!hasLegacy)
    return {
      ...base,
      outcome: hasNew ? "already-migrated" : "nothing-to-migrate",
      message: hasNew
        ? `Already migrated: ${NEW_DATA_DIRECTORY}/ is the data directory and ${LEGACY_DATA_DIRECTORY}/ is absent. Nothing was written.`
        : `Nothing to migrate: neither ${LEGACY_DATA_DIRECTORY}/ nor ${NEW_DATA_DIRECTORY}/ exists. Nothing was written.`,
    };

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
    const after = rewriteManagedBlock(before);
    if (after === before) continue;
    rewrites.push({ path: name, kind: "instruction-block" });
    edits.push({ write: file, before, content: after });
  }

  const inWorktree =
    git(root, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true";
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
      throw new MigrationConflict(
        `git status failed, so a clean tree cannot be confirmed: ${status.stderr.trim()}`,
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
  // exactly as it was: not a moved directory whose rewrites never ran, which
  // `already-migrated` would report as finished and never repair, and not a
  // legacy tree migrate itself made dirty, which the next run would refuse.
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
  if (inWorktree) {
    // `git mv` already staged the move of every tracked file; the rewrites and
    // an untracked directory moved by plain rename still need adding.
    const paths = [
      ...rewrites.map((r) => r.path),
      ...(moved ? [] : [NEW_DATA_DIRECTORY]),
    ];
    const add =
      paths.length === 0 ? null : git(root, ["add", "-A", "--", ...paths]);
    if (add !== null && add.code !== 0)
      // Deliberately NOT rolled back: the workspace is migrated and correct on
      // disk, and undoing it to leave only the index consistent would be the
      // worse of the two states. Exit 6 (drift) because a retry reports this as
      // already migrated and would never repair the index; the remedy is the
      // git command named here.
      throw new MigrationStagingFailure(
        `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s), but staging them failed: ${add.stderr.trim()} Run: git add -A -- ${paths.join(" ")}`,
      );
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

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import {
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
} from "../../domain/data-directory.ts";
import {
  legacyClaudeQuestSkillPath,
  legacyCodexQuestSkillPath,
} from "../agents/agent-instructions.ts";

/**
 * OTSK-602 / DEC-317 Q3 and ADR section 11: `opum tasks migrate` moves the
 * legacy `.quest/` directory to `.opum/tasks/`, rewrites every `$schema` path
 * and the managed instruction blocks, and nothing else. No backup (git is the
 * backup), never a commit, and it refuses rather than merge.
 *
 * Three orderings are load-bearing. Content is rewritten BEFORE the directory
 * moves, and a rewrite that throws is rolled back, so a failure leaves the
 * workspace exactly as it was. And a `.quest` that is a symbolic link is
 * refused rather than followed.
 */

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;
/** Global on purpose: a file carrying two managed blocks is malformed (and
 * `agents --check` reports it), but migrate still rewrites every block it
 * finds rather than silently leaving the second one pointing at `.quest/`. */
const BLOCK =
  /(<!-- quest:agent-instructions:begin -->)([\s\S]*?)(<!-- quest:agent-instructions:end -->)/gu;
/** Skill directories the pre-rename release wrote; migrate only reports them.
 * The two paths are the exporter's own constants, not a second copy of them. */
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
  readonly outcome: "migrated" | "already-migrated" | "nothing-to-migrate";
  readonly dryRun: boolean;
  readonly from: string;
  readonly to: string;
  readonly moves: readonly { readonly from: string; readonly to: string }[];
  readonly rewrites: readonly MigrationRewrite[];
  /** True when the move and rewrites were staged with git (a worktree). */
  readonly staged: boolean;
  readonly leftovers: readonly string[];
  readonly message: string;
}

/** A refusal that maps to exit 5 (conflict): nothing was written. */
export class MigrationConflict extends Error {}

/** One path value: the legacy directory becomes the new one, whichever
 * separator the value uses. A Windows-style value keeps its own backslash, so a
 * JSON string's escaped `\\` stays exactly as escaped as it was. */
function rewritePathValue(value: string): string {
  return value
    .split(`${LEGACY_DATA_DIRECTORY}/`)
    .join(`${NEW_DATA_DIRECTORY}/`)
    .replace(/\.quest(?=\\)/gu, NEW_DATA_DIRECTORY);
}

/** `.quest/` -> `.opum/tasks/` inside `$schema` values only. */
export function rewriteSchemaPaths(text: string): string {
  return text
    .replace(
      /("\$schema"\s*:\s*")([^"]*)(")/gu,
      (_all, open: string, value: string, close: string) =>
        `${open}${rewritePathValue(value)}${close}`,
    )
    .replace(
      /(\$schema=)(\S*)/gu,
      (_all, key: string, value: string) => `${key}${rewritePathValue(value)}`,
    );
}

/** `.quest/` -> `.opum/tasks/` between the managed markers, and only there. */
export function rewriteManagedBlock(text: string): string {
  return text.replace(
    BLOCK,
    (_all, open: string, body: string, close: string) =>
      `${open}${rewritePathValue(body)}${close}`,
  );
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
  const leftovers = LEGACY_SKILL_PATHS.filter((path) =>
    existsSync(join(root, path)),
  );
  const base = {
    dryRun: options.dryRun,
    from: `${LEGACY_DATA_DIRECTORY}/`,
    to: `${NEW_DATA_DIRECTORY}/`,
    moves: [],
    rewrites: [],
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
    const after = rewriteSchemaPaths(before);
    if (after === before) continue;
    const path = join(
      NEW_DATA_DIRECTORY,
      relative(legacyPath, file),
    ).replaceAll("\\", "/");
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
    const dirty = status.stdout.split("\n").filter((line) => line.length > 0);
    if (dirty.length > 0)
      throw new MigrationConflict(
        `The tree has uncommitted changes under the paths migrate would touch (${touched.join(", ")}): ${dirty
          .map((line) => line.slice(3))
          .join(", ")}. Commit or stash them first; nothing was written.`,
      );
  }

  const moves = [
    { from: `${LEGACY_DATA_DIRECTORY}/`, to: `${NEW_DATA_DIRECTORY}/` },
  ];
  const planned = {
    ...base,
    moves,
    rewrites,
    staged: inWorktree,
  };
  if (options.dryRun)
    return {
      ...planned,
      outcome: "migrated",
      message: `Dry run: would move ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrite ${rewrites.length} file(s)${inWorktree ? ", staging with git and never committing" : ""}. Nothing was written.`,
    };

  // OTSK-602 reviewer finding: every content write lands BEFORE the move, and a
  // write that fails part way is undone. A throw here (a read-only file is the
  // easy case) therefore leaves the workspace exactly as it was -- rather than
  // a moved directory whose rewrites never ran, which `already-migrated` would
  // report as finished and never repair, or a legacy tree migrate itself made
  // dirty, which the next run would refuse.
  const written: { readonly path: string; readonly before: string }[] = [];
  try {
    for (const edit of edits) {
      await writeFile(edit.write, edit.content, "utf8");
      written.push({ path: edit.write, before: edit.before });
    }
  } catch (error) {
    const unrestored: string[] = [];
    for (const undo of written.reverse()) {
      try {
        await writeFile(undo.path, undo.before, "utf8");
      } catch {
        unrestored.push(relative(root, undo.path).replaceAll("\\", "/"));
      }
    }
    if (unrestored.length > 0)
      throw new MigrationConflict(
        `A rewrite failed (${error instanceof Error ? error.message : String(error)}) and ${unrestored.join(", ")} could not be put back, so the workspace is partly rewritten. Nothing was moved. Restore those files from git, then re-run.`,
      );
    throw error;
  }

  await mkdir(dirname(newPath), { recursive: true });
  let moved = false;
  if (inWorktree) {
    const result = git(root, ["mv", LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY]);
    moved = result.code === 0;
  }
  // Outside a worktree, or when the directory is not tracked by git at all.
  if (!moved) await rename(legacyPath, newPath);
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
      throw new Error(`git add failed after the move: ${add.stderr.trim()}`);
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

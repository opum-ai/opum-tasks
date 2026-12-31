import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";

import * as yaml from "js-yaml";

import {
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
  ONE_FOLDER_SENTENCE,
} from "../../domain/data-directory.ts";
import { COMMAND_NAME } from "../../domain/command-name.ts";
import { shellQuote, unlinkInstruction } from "../../domain/shell-quote.ts";
import { bothFoldersRefusal, sameFolder } from "../both-folders.ts";
import {
  MinimumVersionError,
  type MinimumProblem,
  minimumVersionMessage,
} from "../minimum-version.ts";
import {
  legacyClaudeQuestSkillPath,
  legacyCodexQuestSkillPath,
  questSkillMarker,
} from "../agents/agent-instructions.ts";
import { cleanAddresses } from "../../domain/clean-addresses.ts";
import { withoutByteOrderMark } from "../../domain/records.ts";
import {
  assertNoneNewer,
  newerRecordMessage,
  newerRecordsIn,
} from "../record-newer.ts";
import { replaceFile } from "../../ports/files.ts";
import { GIT_FIXED, planStart } from "../../ports/process/start-program.ts";

/**
 * OTSK-602 / DEC-317 Q3 and ADR section 11: `opum tasks migrate` moves the
 * legacy `.quest/` directory to `.opum/tasks/`, rewrites every `$schema` path
 * and the managed instruction blocks, and nothing else. No backup (git is the
 * backup), never a commit, and it refuses rather than merge.
 *
 * Four orderings are load-bearing. Content is rewritten BEFORE the directory
 * moves, and every step that fails is undone, so a failure leaves the workspace
 * exactly as it was. The index is updated LAST and by ONE git command, so a
 * move is recorded in it or it is not (OTSK-713). A `.quest` that is a symbolic
 * link is refused rather than followed. And a `$schema` value is rewritten by
 * resolving the file it points at, never by substituting the directory name:
 * the data directory gets one level deeper, so `.quest/tasks/x.json` holding
 * `../../.quest/s` must come out as `../../../.opum/tasks/s`, not
 * `../../.opum/tasks/s`.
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

/** The points a run passes, in order; a test stops the program at one. */
export type MigrationStep = "rewrite" | "rewritten" | "renamed" | "indexed";

/** A refusal that maps to exit 5 (conflict): nothing was written. */
export class MigrationConflict extends Error {
  constructor(
    message: string,
    readonly details?: {
      readonly hint: string;
      readonly input: Readonly<Record<string, unknown>>;
    },
  ) {
    super(message);
  }
}

/** The workspace is migrated on disk but its git index still records the old
 * location (the index step failed, or an earlier run was killed before it),
 * git ignores the new location, or git could not be asked. Maps to exit 6
 * (drift): a retry does not report already-migrated while the index lists the
 * old folder, so the remedy is the one the message names. */
export class MigrationStagingFailure extends Error {}

/** A hook name that neither the `-c` argument form nor a GIT_CONFIG_KEY entry
 * can carry to the command. Maps to exit 5 like any {@link MigrationConflict};
 * the reading after the move catches it and puts the name into its own
 * message, because by then the move was written. OTSK-769. */
export class HookNameRefusal extends MigrationConflict {
  constructor(readonly hookName: string) {
    super(
      `The name of a Git hook setting has a character that can't be passed on: ${JSON.stringify(hookName)}. Nothing was written. Rename or remove it in the Git settings, then run migrate again.`,
    );
  }
}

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

/** `.quest/` -> `.opum/tasks/` in the values of `"$schema"` keys only. In valid
 * JSON a text that quotes such a key holds `\"$schema\"`, which never matches. */
export function rewriteSchemaKeys(
  text: string,
  location: SchemaRewriteLocation,
): string {
  return text.replace(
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
  );
}

/** The same, and the path of a `$schema=` comment line. Never for a JSON file:
 * JSON has no comments, so there such a line is a record's own text. */
export function rewriteSchemaPaths(
  text: string,
  location: SchemaRewriteLocation,
): string {
  return rewriteSchemaKeys(text, location).replace(
    /(\$schema=)(\S*)/gu,
    (_all, key: string, value: string) =>
      `${key}${rewriteSchemaPathValue(value, location)}`,
  );
}

/** The same, for a .toml, .yaml or .yml file: the `$schema=` rule runs only on
 * a comment line (the line's first non-blank character is `#`). A VALUE that
 * quotes such a line -- a project name in workspace.toml -- is the file's own
 * text, not a schema comment to rewrite. The `"$schema"` key rule is unchanged. */
export function rewriteSchemaCommentLines(
  text: string,
  location: SchemaRewriteLocation,
): string {
  return rewriteSchemaKeys(text, location).replace(
    /^([ \t]*#[^\r\n]*?)(\$schema=)(\S*)/gmu,
    (_all, before: string, key: string, value: string) =>
      `${before}${key}${rewriteSchemaPathValue(value, location)}`,
  );
}

/** What is wrong with the rewrite of one JSON file, or null. The expected
 * content comes from the parsed file, not from the rules above, so a fault in
 * them is found: only the values of `$schema` keys may differ. */
export function rewriteProblem(
  before: string,
  after: string,
  location: SchemaRewriteLocation,
): "unreadable" | "changed" | null {
  let expected: string;
  try {
    expected = JSON.stringify(
      JSON.parse(withoutByteOrderMark(before), (key, value: unknown) =>
        key === "$schema" && typeof value === "string"
          ? rewriteSchemaPathValue(value, location)
          : value,
      ),
    );
  } catch {
    return "unreadable";
  }
  try {
    return JSON.stringify(JSON.parse(withoutByteOrderMark(after))) === expected
      ? null
      : "changed";
  } catch {
    return "changed";
  }
}

/** The parsed content the rewrite may leave: as before, except that the value of
 * a `$schema` key may be the rewritten path. The text rule only knows the
 * double-quoted form, so in every other form the old value stays and is right. */
function expectedParsedSchema(
  value: unknown,
  actual: unknown,
  location: SchemaRewriteLocation,
): unknown {
  const inside = (key: string | number): unknown =>
    actual !== null && typeof actual === "object"
      ? (actual as Record<string | number, unknown>)[key]
      : undefined;
  if (Array.isArray(value))
    return value.map((item, index) =>
      expectedParsedSchema(item, inside(index), location),
    );
  if (
    value !== null &&
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  ) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value))
      out[key] =
        key === "$schema" && typeof item === "string" && inside(key) !== item
          ? rewriteSchemaPathValue(item, location)
          : expectedParsedSchema(item, inside(key), location);
    return out;
  }
  return value;
}

/** Whether a TOML or YAML rewrite changes the parsed content; null when a
 * text cannot be parsed, which is handled as before this check. */
function parsedRewriteChanged(
  path: string,
  before: string,
  after: string,
  location: SchemaRewriteLocation,
): boolean | null {
  const parse = path.endsWith(".toml")
    ? (text: string) => [Bun.TOML.parse(withoutByteOrderMark(text))]
    : (text: string) => Array.from(yaml.loadAll(withoutByteOrderMark(text)));
  let expected: unknown;
  let actual: unknown;
  try {
    actual = parse(after);
    expected = expectedParsedSchema(parse(before), actual, location);
  } catch {
    return null;
  }
  return !Bun.deepEquals(expected, actual, true);
}

/** 1-based line numbers where two texts differ. */
function changedLines(before: string, after: string): number[] {
  const left = before.split(/\r?\n/u);
  const right = after.split(/\r?\n/u);
  const lines: number[] = [];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1)
    if (left[index] !== right[index]) lines.push(index + 1);
  return lines;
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

/** `.quest/x` -> `.opum/tasks/x`. */
function twin(path: string): string {
  return `${NEW_DATA_DIRECTORY}${path.slice(LEGACY_DATA_DIRECTORY.length)}`;
}

/** Where the file at `path` (relative to the root) lies before and after. */
function schemaLocation(root: string, path: string): SchemaRewriteLocation {
  return {
    root,
    from: dirname(join(root, path)),
    to: dirname(join(root, twin(path))),
  };
}

/** The rewrite migrate applies to the file at `path` (relative to the root,
 * before the move), or null when it would not change the text. The plan and the
 * certainty checks share it, so both rewrite the same bytes the same way. */
function migratedText(root: string, path: string, text: string): string | null {
  let after = text;
  if ((INSTRUCTION_FILES as readonly string[]).includes(path))
    after = rewriteManagedBlock(text);
  else if (
    path.startsWith(`${LEGACY_DATA_DIRECTORY}/`) &&
    REWRITABLE.test(path)
  ) {
    const rewrite: typeof rewriteSchemaKeys = path.endsWith(".json")
      ? rewriteSchemaKeys
      : /\.(?:toml|ya?ml)$/u.test(path)
        ? rewriteSchemaCommentLines
        : rewriteSchemaPaths;
    after = rewrite(text, schemaLocation(root, path));
  }
  return after === text ? null : after;
}

/** git can keep a file on disk with other line endings than the blob its index
 * holds (`core.autocrlf`), so CRLF and LF are equal in every comparison. */
const lf = (value: string): string => value.replaceAll("\r\n", "\n");

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string | null;
}

/** Large enough for `ls-files` and `diff` on a very large index; a run past
 * it reports an error and is handled as "could not ask git", never as clean. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export function git(
  root: string,
  args: readonly string[],
  input?: string,
  maxBuffer = GIT_MAX_BUFFER,
  /** `key`/`value` pairs added as GIT_CONFIG_COUNT/KEY/VALUE entries, after
   * the entries the environment already holds, never in place of them. */
  configEnv: ReadonlyArray<readonly [string, string]> = [],
): GitResult {
  let planned: ReturnType<typeof planStart>;
  try {
    planned = planStart("git", [
      "-C",
      root,
      ...GIT_FIXED,
      "-c",
      "core.hooksPath=/dev/null",
      // Reads that refresh the index then skip writing it, so no
      // post-index-change hook runs; `diff` does not heed this option and can
      // still write the index, so that read gets the switched-off hooks too,
      // like the one `git add` below. The repository's content filters stay
      // on: the person starts migrate, and without them files in Git LFS
      // would be staged wrongly or show as changed.
      "--no-optional-locks",
      ...args,
    ]);
  } catch (error) {
    return {
      code: -1,
      stdout: "",
      stderr: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  // GIT_*_PATHSPECS change what a path argument matches, and some commands
  // then fail or answer with nothing. GIT_CONFIG changes which file
  // `git config` reads, so the hook names would come from another file.
  for (const key of Object.keys(planned.env))
    if (
      /^GIT_(GLOB|NOGLOB|ICASE|LITERAL)_PATHSPECS$/iu.test(key) ||
      key.toLowerCase() === "git_config"
    )
      delete planned.env[key];
  if (configEnv.length > 0) {
    const countKey =
      Object.keys(planned.env).find(
        (key) => key.toLowerCase() === "git_config_count",
      ) ?? "GIT_CONFIG_COUNT";
    const existing = Number.parseInt(planned.env[countKey] ?? "0", 10);
    const at = Number.isInteger(existing) && existing >= 0 ? existing : 0;
    for (const [index, [key, value]] of configEnv.entries()) {
      planned.env[`GIT_CONFIG_KEY_${at + index}`] = key;
      planned.env[`GIT_CONFIG_VALUE_${at + index}`] = value;
    }
    planned.env[countKey] = String(at + configEnv.length);
  }
  const result = spawnSync(planned.argv[0] ?? "git", planned.argv.slice(1), {
    encoding: "utf8",
    maxBuffer,
    input,
    env: planned.env,
    ...(planned.windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
  });
  return {
    // A killed git has no status; 1 would read as an answer to `check-ignore`.
    code: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: cleanAddresses(result.stderr ?? ""),
    error: result.error
      ? result.error.message
      : result.signal
        ? `git was killed by ${result.signal}`
        : null,
  };
}

export function gitFailureReason(result: GitResult): string {
  // Every message goes on after the reason, so its own full stop goes.
  const stderr = result.stderr.trim().replace(/\.$/u, "");
  if (stderr.length > 0) return stderr;
  if (result.error !== null) return result.error.replace(/\.$/u, "");
  return `git exited with status ${result.code}`;
}

/** The nearest `.git` entry at or above `root`, as an absolute path, or null
 * when there is none. A linked worktree has a `.git` FILE and a workspace
 * below the repository top has it at an ancestor, so existence -- never
 * directory-ness -- is the test. That difference is also how "no repository
 * here" is told apart from "a repository is here but git failed": when no
 * `.git` entry exists at or above the root there is nothing to ask, so a
 * repository-free folder needs no git executable at all. */
export function findGitEntry(root: string): string | null {
  let current = resolve(root);
  for (;;) {
    const candidate = join(current, ".git");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function cannotAsk(
  root: string,
  command: string,
  result: GitResult,
): MigrationStagingFailure {
  return new MigrationStagingFailure(
    `Could not ask git about this workspace: a .git entry exists at ${findGitEntry(root)}, but git ${command} failed: ${gitFailureReason(result)}. Nothing was written.`,
  );
}

/** git's output, or the refusal that names git's own reason. */
function ask(
  root: string,
  args: readonly string[],
  maxBuffer?: number,
): string {
  const result = git(root, args, undefined, maxBuffer);
  if (result.code !== 0) throw cannotAsk(root, args[0] ?? "", result);
  return result.stdout;
}

/** NUL separated, so a path is never split on spaces or decoded by a locale. */
function askList(
  root: string,
  args: readonly string[],
  maxBuffer?: number,
): string[] {
  return ask(root, args, maxBuffer)
    .split("\0")
    .filter((entry) => entry.length > 0);
}

/** For a caller that found no Git repository: where a `.git` entry says there
 * is one, git's own reason is the answer, not "there is none". */
export function assertGitReadable(directory: string): void {
  if (findGitEntry(directory) !== null)
    ask(directory, ["rev-parse", "--show-toplevel"]);
}

interface IndexEntry {
  readonly mode: string;
  readonly path: string;
  readonly blob: string;
}

/** The index mode of a submodule. */
const GITLINK = "160000";

/** The index mode of a symbolic link, whose blob names a target, not content. */
const SYMLINK = "120000";

/** One `ls-files -s` record. */
function indexEntry(record: string): IndexEntry {
  const tab = record.indexOf("\t");
  const [mode = "", blob = ""] = record.slice(0, tab).split(" ");
  return { mode, path: record.slice(tab + 1), blob };
}

/** The index entries under `paths`: what git records, not a worktree scan. */
function indexed(root: string, paths: readonly string[]): IndexEntry[] {
  return askList(root, ["ls-files", "-s", "-z", "--", ...paths]).map(
    indexEntry,
  );
}

/** Which rewritten instruction files the index does not hold as migrate wrote
 * them, or null when it holds them all. `git add` exits 0 on a file it was told
 * not to look at. Git's filters decide the bytes, except that `git add` leaves
 * CRLF alone where the index already had it, so the written bytes count too. */
function unstagedRewrites(
  root: string,
  wrote: ReadonlyMap<string, string>,
): string | null {
  if (wrote.size === 0) return null;
  const listed = git(root, ["ls-files", "-s", "-z", "--", ...wrote.keys()]);
  if (listed.code !== 0) return gitFailureReason(listed);
  const blobs = new Map(
    listed.stdout
      .split("\0")
      .filter((record) => record.length > 0)
      .map(indexEntry)
      .map((entry) => [entry.path, entry.blob]),
  );
  const wrong: string[] = [];
  for (const [path, content] of wrote) {
    const hashed = git(
      root,
      ["hash-object", `--path=${path}`, "--stdin"],
      content,
    );
    if (hashed.code !== 0) return gitFailureReason(hashed);
    const blob = blobs.get(path) ?? "";
    const raw = Buffer.from(content, "utf8").toString("latin1");
    if (blob !== hashed.stdout.trim() && blob !== objectId(raw, blob))
      wrong.push(path);
  }
  return wrong.length === 0
    ? null
    : `the index does not hold what migrate wrote in ${nameList(wrong)}`;
}

/** An index path of the data folder. The entry of that name counts too: a
 * submodule, a link or a file. */
const inDataFolder = (path: string): boolean =>
  path === LEGACY_DATA_DIRECTORY ||
  path.startsWith(`${LEGACY_DATA_DIRECTORY}/`);

/** The key under which a disk that ignores case holds one name; Unicode form
 * is no difference either. */
export const fold = (path: string): string =>
  path.normalize("NFC").toLowerCase();

/** A temporary name beside `path` that is not in use. */
function freeName(
  path: string,
  mark: string,
  taken: (name: string) => boolean,
): string {
  let name = `${path}${mark}tmp`;
  for (let at = 2; taken(name); at += 1) name = `${path}${mark}tmp${at}`;
  return name;
}

/** The two `git mv` commands that change the spelling of one name; in one step
 * a disk that ignores case would see no change. */
export function renameCommands(
  cwd: string,
  root: string,
  from: string,
  to: string,
  folder: boolean,
  taken: (name: string) => boolean,
): string[] {
  const parked = freeName(from, folder ? "-" : ".", taken);
  return [
    [from, parked],
    [parked, to],
  ].map((pair) =>
    gitCommand(cwd, root, ["mv", ...pair.map((name) => shellQuote(name))]),
  );
}

/** Every entry below `folder`, spelled exactly as the directory lists it. */
export async function listNames(
  root: string,
  folder: string,
): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(join(root, folder), { withFileTypes: true });
  // With `.quest/` and `.Quest/` side by side, each keeps its own name.
  const alone =
    entries.filter(({ name }) => fold(name) === LEGACY_DATA_DIRECTORY)
      .length === 1;
  for (const entry of entries) {
    const path = posix.join(folder, entry.name);
    out.push(path);
    if (!entry.isDirectory()) continue;
    // Below the data folder its own spelling is not repeated in every name.
    if (folder !== "") out.push(...(await listNames(root, path)));
    else if (fold(path) === LEGACY_DATA_DIRECTORY)
      for (const below of await listNames(root, path))
        out.push(
          alone ? `${LEGACY_DATA_DIRECTORY}${below.slice(path.length)}` : below,
        );
  }
  return out;
}

const ignoresCase = (root: string): boolean =>
  ask(root, [
    "config",
    "--bool",
    "--default",
    "false",
    "core.ignorecase",
  ]).trim() === "true";

/** Whether each folder of `path` is listed under exactly this name. */
export async function listedExactly(
  top: string,
  path: string,
): Promise<boolean> {
  let at = top;
  for (const part of path.split("/").filter(Boolean)) {
    const names = await readdir(at).catch(() => []);
    if (!names.some((name) => name.normalize("NFC") === part.normalize("NFC")))
      return false;
    at = join(at, part);
  }
  return true;
}

/** `path` and each folder on the way to it: `a`, `a/b`, `a/b/c`. */
const along = (path: string): string[] =>
  path
    .split("/")
    .filter(Boolean)
    .map((_, at, parts) => parts.slice(0, at + 1).join("/"));

/** OTSK-723: compares every folder and name on the way along a path with those
 * on the way to the `wanted` paths, and returns the first that is one of them
 * in another upper/lower case. */
function otherSpelling(
  wanted: readonly string[],
): (path: string) => { found: string; wanted: string } | undefined {
  const names = new Map(
    wanted.flatMap(along).map((name) => [fold(name), name.normalize("NFC")]),
  );
  return (path) => {
    for (const found of along(path)) {
      const name = names.get(fold(found));
      if (name !== undefined && name !== found.normalize("NFC"))
        return { found, wanted: name };
    }
    return undefined;
  };
}

/** OTSK-723: refuses where Git (`tracked`, paths from `root`) or the disk
 * already spells a folder or file that migrate writes in another way. Only
 * where the two names are one: a disk that ignores case, or core.ignorecase. */
async function assertTargetSpelling(
  root: string,
  targets: readonly string[],
  tracked: readonly string[],
  caseIgnored: boolean,
): Promise<void> {
  const names = await readdir(root);
  // `.quest` is here, so a disk that ignores case answers to `.QUEST` too.
  const probe = LEGACY_DATA_DIRECTORY.toUpperCase();
  if (
    !caseIgnored &&
    (names.includes(probe) || !(await pathExists(join(root, probe))))
  )
    return;
  const other = otherSpelling(targets);
  let where = "The disk";
  let hit: ReturnType<typeof other>;
  for (const folder of along(NEW_DATA_DIRECTORY)) {
    const parent = posix.dirname(folder);
    for (const name of await readdir(join(root, parent)).catch(() => []))
      hit ??= other(posix.join(parent, name));
    if (hit) break;
  }
  if (hit === undefined) {
    where = "Git";
    for (const path of tracked) {
      hit = other(path);
      if (hit) break;
    }
  }
  if (hit === undefined) return;
  // A folder is told apart from a file by what migrate writes there.
  const slash =
    hit.wanted === NEW_DATA_DIRECTORY ||
    targets.some((path) => path.startsWith(`${hit.wanted}/`))
      ? "/"
      : "";
  const found = shellQuote(`${hit.found}${slash}`);
  const wanted = shellQuote(`${hit.wanted}${slash}`);
  throw new MigrationConflict(
    `${where} has ${found} and migrate writes ${wanted}: the two differ only in upper/lower case, so records could end up where a clone does not look. Nothing was written. Rename it to that spelling through a temporary name (for what Git tracks, \`git mv\` twice, or \`git rm --cached\` for a file you no longer need; then commit), then run migrate again.`,
  );
}

/** The index below `root`, with paths from there. It is read whole from the
 * repository's top: no pattern, and Git's own match of the folder `root` is in
 * would distinguish case. OTSK-723: refuses where Git also spells that folder,
 * or one above it, in another way. No command is printed: the folder holds the
 * user's other files, and renaming it is not migrate's to suggest. */
async function indexBelow(root: string): Promise<IndexEntry[]> {
  const line = (flag: string) =>
    ask(root, ["rev-parse", flag]).replace(/\r?\n$/u, "");
  const top = line("--show-toplevel");
  const prefix = line("--show-prefix");
  const all = askList(
    top,
    ["ls-files", "-s", "-z"],
    Number.POSITIVE_INFINITY,
  ).map(indexEntry);
  if (prefix === "") return all;
  const depth = prefix.split("/").length - 1;
  const below: IndexEntry[] = [];
  const others = new Set<string>();
  const other = otherSpelling([prefix]);
  // Under core.ignorecase `git add` takes a folder's spelling from any entry.
  const caseIgnored = ignoresCase(root);
  for (const entry of all) {
    const parts = entry.path.split("/");
    const head = `${parts.slice(0, depth).join("/")}/`;
    if (head.normalize("NFC") === prefix.normalize("NFC")) {
      below.push({ ...entry, path: parts.slice(depth).join("/") });
      continue;
    }
    const hit = other(parts.slice(0, -1).join("/"));
    if (hit === undefined) continue;
    // Else only what migrate reads or writes there counts.
    const name = fold(parts[depth] ?? "");
    const file = INSTRUCTION_FILES.find((each) => fold(each) === name);
    if (
      caseIgnored ||
      (fold(head) === fold(prefix) &&
        (name === LEGACY_DATA_DIRECTORY ||
          (file !== undefined && existsSync(join(root, file)))))
    )
      others.add(`${hit.found}/`);
  }
  // Another folder of its own, which Git tells apart, is left alone.
  for (const found of others)
    if (caseIgnored || !(await listedExactly(top, found)))
      throw new MigrationConflict(
        `Git tracks files under ${shellQuote(found)} and this workspace is in ${shellQuote(prefix)}: the two differ only in upper/lower case, so the move would leave records out of Git. Nothing was written. Give the folder one spelling (for example with \`git rm --cached\` on the files under one of the two, or \`git mv\` through a temporary name), commit what that changes in Git, then run migrate again.`,
      );
  return below;
}

/** OTSK-723: refuses, before anything is written, where Git and the disk spell
 * a path differently in upper/lower case. The move would leave such a record out
 * of the index. Migrate renames nothing itself: it prints the `git mv` pairs.
 * `entries` is the index below `root`; names are picked from it in any case. */
export async function assertSameSpelling(
  root: string,
  cwd: string,
  entries: readonly IndexEntry[],
): Promise<void> {
  const tracked: string[] = [];
  for (const { path } of entries) {
    const file = INSTRUCTION_FILES.find((name) => fold(name) === fold(path));
    if (fold(path.split("/")[0] ?? "") === LEGACY_DATA_DIRECTORY)
      tracked.push(path);
    else if (file !== undefined && existsSync(join(root, file))) {
      const text = await readUtf8(join(root, file));
      if (text !== null && migratedText(root, file, text) !== null)
        tracked.push(path);
    }
  }
  if (tracked.length === 0) return;
  const disk = new Set<string>();
  const onDisk = new Map<string, string[]>();
  for (const path of await listNames(root, "")) {
    disk.add(path.normalize("NFC"));
    const same = onDisk.get(fold(path));
    if (same) same.push(path);
    else onDisk.set(fold(path), [path]);
  }
  // Every folder and file Git tracks, with one tracked path that is in it.
  const inGit = new Map<string, Map<string, string>>();
  for (const path of tracked) {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = parts.slice(0, depth).join("/");
      const spellings = inGit.get(fold(prefix)) ?? new Map<string, string>();
      inGit.set(fold(prefix), spellings);
      if (!spellings.has(prefix.normalize("NFC")))
        spellings.set(prefix.normalize("NFC"), path);
    }
  }
  const refuse = (text: string) =>
    new MigrationConflict(`${text} Nothing was written.`);
  const taken = (name: string) =>
    onDisk.has(fold(name)) ||
    entries.some(({ path }) => `${fold(path)}/`.startsWith(`${fold(name)}/`));
  const differing: { git: string; disk: string; to: string }[] = [];
  const seen = new Set<string>();
  for (const [key, spellings] of inGit) {
    const found = onDisk.get(key) ?? [];
    const exact = [...spellings.keys()].filter((name) => disk.has(name));
    const [git = "", second] = spellings.keys();
    if (second !== undefined) {
      // Two spellings stand only where the disk has both and Git tells them
      // apart.
      const whole = exact.length === spellings.size;
      if (whole && !ignoresCase(root)) continue;
      throw refuse(
        `Git holds one folder or file in two spellings, ${[...spellings.values()].map(shellQuote).join(" and ")}, and ${whole ? "core.ignorecase is true" : "the disk does not have each of them"}. Make them one spelling (for example with \`git rm --cached\` on one of the two), commit, then run migrate again.`,
      );
    }
    const other = found.find((name) => name.normalize("NFC") !== git);
    if (exact.length > 0 && other !== undefined) {
      if (ignoresCase(root))
        throw refuse(
          `core.ignorecase is true but this disk distinguishes case, so \`git status\` hides ${shellQuote(other)}, which lies beside the tracked ${shellQuote(git)}. Move one of the two away, or set core.ignorecase to false and commit what you keep, then run migrate again.`,
        );
    }
    // Git's spelling is the one to restore, except for the data folder's own
    // name. A data folder that only the disk spells differently is fine.
    const top = key === LEGACY_DATA_DIRECTORY;
    const to = top ? LEGACY_DATA_DIRECTORY : git;
    // Two data folders on disk: a rename of one onto the other cannot work.
    if (top && git !== to && found.length > 1)
      throw refuse(
        `The disk has more than one data folder, ${found.map((name) => shellQuote(`${name}/`)).join(" and ")}, and Git tracks ${shellQuote(`${git}/`)}. Keep the records in ${to}/ only, commit them under that name, then run migrate again.`,
      );
    const wrong = top ? git !== to && found.length === 1 : exact.length === 0;
    // Only where the disk reaches the entry by Git's name can `git mv` fix it;
    // a path below a differing folder is fixed with that folder.
    const [spelled] = found;
    if (
      wrong &&
      spelled !== undefined &&
      // lstat: a link whose target is missing is there all the same.
      (await pathExists(join(root, git))) &&
      !key
        .split("/")
        .some((_, i, parts) => seen.has(parts.slice(0, i).join("/")))
    ) {
      seen.add(key);
      differing.push({ git, disk: spelled, to });
    }
  }
  if (differing.length === 0) return;
  const named = differing.slice(0, 5);
  const commands: string[] = [];
  for (const { git, disk: spelled, to } of named) {
    const folder = (await lstat(join(root, spelled))).isDirectory();
    commands.push(...renameCommands(cwd, root, git, to, folder, taken));
  }
  const commit = named.some(({ git, to }) => git !== to);
  const list = named
    .map((p) => `${shellQuote(p.git)} (on disk: ${shellQuote(p.disk)})`)
    .join(", ");
  // Commands last and one a line: sh, PowerShell and cmd all read that.
  throw new MigrationConflict(
    `Git and the disk spell ${differing.length} ${differing.length === 1 ? "name" : "names"} differently (upper/lower case), so the move would leave records out of Git: ${list}. Nothing was written.${differing.length > 5 ? " The commands are for the first five; migrate names the next ones after that." : ""} Run these commands one by one${commit ? ", commit" : ""}, then run migrate again. Run: ${commands.join("\n")}`,
  );
}

/** What the index still gets wrong after the move was recorded, or null when it
 * lists nothing under the old folder and every new path that had an old one.
 * The exit code of `git add` alone proves neither: it skips entries flagged
 * assume-unchanged, and a sparse checkout refuses new paths. */
function unrecorded(root: string, old: readonly IndexEntry[]): string | null {
  const listed = git(root, [
    "ls-files",
    "-z",
    "--",
    LEGACY_DATA_DIRECTORY,
    NEW_DATA_DIRECTORY,
  ]);
  if (listed.code !== 0) return gitFailureReason(listed);
  const paths = new Set(listed.stdout.split("\0"));
  const stale = old.filter((entry) => paths.has(entry.path)).length;
  const missing = old
    .map((entry) => twin(entry.path))
    .filter((path) => !paths.has(path));
  return stale === 0 && missing.length === 0
    ? null
    : `the index still lists ${stale} of the old paths and lacks ${missing.length} of the new ones${missing.length > 0 ? `: ${nameList(missing)}` : ""}`;
}

/** Refuses, before anything is written, what a plain rename and one `git add`
 * cannot record: a sparse checkout without the new folder, and entries under
 * the old folder, or `instructions` files migrate rewrites, that git was told
 * not to look at. */
function assertNothingHidden(
  root: string,
  cwd: string,
  old: readonly IndexEntry[],
  instructions: readonly string[],
): void {
  const sparse =
    old.length > 0 &&
    git(root, ["config", "--bool", "core.sparseCheckout"]).stdout.trim() ===
      "true";
  let widen = "";
  if (sparse) {
    const line = (args: readonly string[]) =>
      ask(root, args).replace(/\r?\n$/u, "");
    const top = line(["rev-parse", "--show-toplevel"]);
    const prefix = line(["rev-parse", "--show-prefix"]);
    widen = gitCommand(cwd, top, [
      "sparse-checkout",
      "add",
      shellQuote(`${prefix}${LEGACY_DATA_DIRECTORY}`),
      shellQuote(`${prefix}${NEW_DATA_DIRECTORY}`),
    ]);
    const wanted = old.map((entry) => `${prefix}${twin(entry.path)}`);
    // git before 2.41 has no check-rules, so the question stays unanswered.
    const rules = git(
      top,
      ["sparse-checkout", "check-rules", "-z"],
      `${wanted.join("\0")}\0`,
    );
    const inside = new Set(rules.stdout.split("\0"));
    if (rules.code !== 0)
      throw new MigrationStagingFailure(
        `This is a sparse checkout, and git cannot say whether it includes ${NEW_DATA_DIRECTORY}/: ${gitFailureReason(rules)}. Nothing was written. End the sparse checkout, then run migrate again. Run: ${gitCommand(cwd, top, ["sparse-checkout", "disable"])}`,
      );
    if (wanted.some((path) => !inside.has(path)))
      throw new MigrationStagingFailure(
        `This sparse checkout does not include ${NEW_DATA_DIRECTORY}/, so git would not record the new paths. Nothing was written. Add the folder, then run migrate again. Run: ${widen}`,
      );
  }
  const asked = [
    ...(old.length > 0 ? [LEGACY_DATA_DIRECTORY] : []),
    ...instructions,
  ];
  // No path at all would list the whole repository.
  if (asked.length === 0) return;
  const entries = askList(root, ["ls-files", "-v", "-z", "--", ...asked]).map(
    (line) => ({ tag: line.slice(0, 1), path: line.slice(2) }),
  );
  const assumed = entries.filter(({ tag }) => tag !== tag.toUpperCase());
  const skipped = entries.filter(({ tag }) => tag.toUpperCase() === "S");
  const hidden = [...new Set([...assumed, ...skipped])].map((e) => e.path);
  if (hidden.length === 0) return;
  const moved = (path: string) => path.startsWith(`${LEGACY_DATA_DIRECTORY}/`);
  const outside = hidden.filter((path) => !moved(path));
  // Both halves go through a pipe, so no number of files makes a long command.
  const listed = [
    ...(hidden.some(moved) ? [LEGACY_DATA_DIRECTORY] : []),
    ...outside,
  ];
  const unflag = (flag: string) =>
    `${gitCommand(cwd, root, ["ls-files", "--", ...listed])} | ${gitCommand(cwd, root, ["update-index", flag, "--stdin"])}`;
  const commands =
    sparse && skipped.some(({ path }) => moved(path))
      ? [widen]
      : [
          ...(assumed.length > 0 ? [unflag("--no-assume-unchanged")] : []),
          ...(skipped.length > 0 ? [unflag("--no-skip-worktree")] : []),
        ];
  throw new MigrationStagingFailure(
    `git was told not to look at ${hidden.length} ${hidden.length === 1 ? "file" : "files"} ${outside.length === 0 ? `under ${LEGACY_DATA_DIRECTORY}/` : "that migrate moves or rewrites"} (assume-unchanged or skip-worktree), so the move cannot be recorded correctly and local edits may be hidden:${nameList(hidden)}. Nothing was written. Clear the flag, look at \`git status\`, then run migrate again. Run: ${commands.join(" && ")}`,
  );
}

/** A plain rename breaks a submodule's link to its repository; `git mv` does
 * not, so the user moves it out first. */
function assertNoSubmodule(
  root: string,
  cwd: string,
  old: readonly IndexEntry[],
): void {
  const paths = old.filter((e) => e.mode === GITLINK).map((e) => e.path);
  const [first] = paths;
  if (first === undefined) return;
  throw new MigrationStagingFailure(
    `A submodule is inside ${LEGACY_DATA_DIRECTORY}/, and moving the folder would break it: ${nameList(paths)}. Nothing was written. Move it out of ${LEGACY_DATA_DIRECTORY}/, commit, then run migrate again. Run: ${gitCommand(cwd, root, ["mv", shellQuote(first), shellQuote(posix.basename(first))])}`,
  );
}

/** A rule that ignores the new folder would keep the move out of the index, so
 * it is named and no `git add` is printed. */
function assertNewNotIgnored(root: string): void {
  const target = `${NEW_DATA_DIRECTORY}/`;
  const probe = git(root, ["check-ignore", "-q", "--", target]);
  if (probe.code === 1) return;
  if (probe.code !== 0) throw cannotAsk(root, "check-ignore", probe);
  const rule = ask(root, ["check-ignore", "-v", "--", target]).split("\t")[0];
  throw new MigrationStagingFailure(
    `git ignores ${target}, so the move from ${LEGACY_DATA_DIRECTORY}/ cannot be recorded. The matching rule, as file:line:pattern, is ${rule}. Change that rule first, then run migrate again. Nothing was written.`,
  );
}

/** A .gitattributes pattern that names one path: quoted where Git's parser
 * needs it. */
function gitattributesPattern(path: string): string {
  return /[\s"\\]/u.test(path) || /^[#!]/u.test(path)
    ? JSON.stringify(path)
    : path;
}

/** Refuses before anything is written when moving the folder would lose a
 * content filter: a tracked file has a filter now and its new path would not.
 * Git is asked once, in a temporary worktree holding the attributes files at
 * both the old and moved locations, so a `.gitattributes` inside the moved
 * folder counts for the new paths too. */
async function assertContentFilters(
  root: string,
  old: readonly IndexEntry[],
  afterMove: boolean,
): Promise<void> {
  if (old.length === 0) return;
  const line = (flag: string) =>
    ask(root, ["rev-parse", flag]).replace(/\r?\n$/u, "");
  const top = line("--show-toplevel");
  const prefix = line("--show-prefix");
  const gitDir = line("--absolute-git-dir");
  const oldFolder = `${prefix}${LEGACY_DATA_DIRECTORY}`;
  const newFolder = `${prefix}${NEW_DATA_DIRECTORY}`;
  const paths = old.flatMap((entry) => [
    `${prefix}${entry.path}`,
    `${prefix}${twin(entry.path)}`,
  ]);
  const attrs = new Set<string>();
  for (const path of paths) {
    let at = posix.dirname(path);
    for (;;) {
      attrs.add(at === "." ? ".gitattributes" : `${at}/.gitattributes`);
      if (at === "." || at === "") break;
      at = posix.dirname(at);
    }
  }
  const pair = (dir: string): string | null => {
    if (dir === oldFolder || dir.startsWith(`${oldFolder}/`))
      return `${newFolder}${dir.slice(oldFolder.length)}`;
    if (dir === newFolder || dir.startsWith(`${newFolder}/`))
      return `${oldFolder}${dir.slice(newFolder.length)}`;
    return null;
  };
  const values = await (async (): Promise<Map<string, string>> => {
    const mirror = await mkdtemp(join(tmpdir(), "opum-tasks-attrs-"));
    try {
      for (const relativeAttr of attrs) {
        const dir = posix.dirname(relativeAttr);
        const key = dir === "." ? "" : dir;
        const candidates = [join(top, relativeAttr)];
        const other = pair(key);
        if (other !== null)
          candidates.push(
            join(top, `${other === "" ? "" : `${other}/`}.gitattributes`),
          );
        let bytes: Buffer | null = null;
        for (const candidate of candidates) {
          bytes = await readFile(candidate).catch(() => null);
          if (bytes !== null) break;
        }
        if (bytes === null) continue;
        const target = join(mirror, relativeAttr);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
      }
      const result = git(
        mirror,
        [
          "--git-dir",
          gitDir,
          "--work-tree",
          mirror,
          "check-attr",
          "-z",
          "--stdin",
          "filter",
        ],
        `${paths.join("\0")}\0`,
      );
      if (result.code !== 0) throw cannotAsk(root, "check-attr", result);
      const records = result.stdout.split("\0");
      const found = new Map<string, string>();
      for (let index = 0; index + 2 < records.length; index += 3)
        found.set(records[index] as string, records[index + 2] as string);
      return found;
    } finally {
      await rm(mirror, { recursive: true, force: true }).catch(() => undefined);
    }
  })();
  const filterAt = (path: string): string | null => {
    const value = values.get(path);
    return value === undefined || value === "unset" || value === "unspecified"
      ? null
      : value;
  };
  const affected = old.flatMap((entry) => {
    const filter = filterAt(`${prefix}${entry.path}`);
    return filter !== null &&
      filterAt(`${prefix}${twin(entry.path)}`) !== filter
      ? [{ path: entry.path, filter }]
      : [];
  });
  if (affected.length === 0) return;
  const attributesFile = `${prefix}.gitattributes`;
  const written = afterMove ? "" : " Nothing was written.";
  const count = affected.length;
  const files = `${count} tracked ${count === 1 ? "file" : "files"}`;
  const first = old[0] as IndexEntry;
  const uniformFilter = filterAt(`${prefix}${first.path}`);
  const uniform =
    uniformFilter !== null &&
    old.every((entry) => filterAt(`${prefix}${entry.path}`) === uniformFilter);
  if (uniform) {
    const lineText = `.opum/tasks/** filter=${uniformFilter} diff=${uniformFilter}`;
    throw new MigrationConflict(
      `Git would lose the content filter ${JSON.stringify(uniformFilter)} for ${files} under ${LEGACY_DATA_DIRECTORY}/ when migrate moves the folder: ${nameList(affected.map((entry) => entry.path))} would be staged without it.${written} Add this line to ${attributesFile} and commit it, then run migrate again: ${lineText}`,
    );
  }
  const filters = [...new Set(affected.map((entry) => entry.filter))];
  const named =
    filters.length === 1
      ? `the content filter ${JSON.stringify(filters[0])}`
      : `the content filters ${filters.map((filter) => JSON.stringify(filter)).join(", ")}`;
  const lines = affected.map(
    ({ path, filter }) =>
      `${gitattributesPattern(twin(path))} filter=${filter} diff=${filter}`,
  );
  throw new MigrationConflict(
    `Git would lose ${named} for ${files} under ${LEGACY_DATA_DIRECTORY}/ when migrate moves the folder: ${nameList(affected.map((entry) => entry.path))} would be staged without it.${written} Add the exact line for each affected file, listed under "input.lines" in this error, to ${attributesFile} and commit it, then run migrate again.`,
    {
      hint: `Add the lines from "input.lines" to ${attributesFile} and commit it, then run migrate again.`,
      input: { lines },
    },
  );
}

/** One file's indexed text, whatever its size: a limit here would make migrate
 * call its own rewrite of a large file the user's change. */
function blobText(root: string, object: string): GitResult {
  return git(
    root,
    ["cat-file", "blob", object],
    undefined,
    Number.POSITIVE_INFINITY,
  );
}

/** Which files among `paths` that differ from the index hold exactly migrate's
 * rewrite of their indexed text, and which hold something migrate cannot
 * attribute to itself (unmerged and unreadable ones included). No journal
 * exists: this comparison is how a killed run's work is recognised. */
async function rewriteState(
  root: string,
  paths: readonly string[],
): Promise<{ certain: string[]; uncertain: string[] }> {
  // `diff` can still write the index when it refreshes it, so it gets the
  // repository's post-index-change hooks switched off like the `add`. Read
  // directly before it; a name that cannot be named refuses here, before the
  // first write. OTSK-769.
  const hookOff = disabledHookSettings(root);
  const diff = git(
    root,
    [
      ...hookOff.args,
      "diff",
      "--name-only",
      "-z",
      "--relative",
      "--",
      ...paths,
    ],
    undefined,
    GIT_MAX_BUFFER,
    hookOff.configEnv,
  );
  if (diff.code !== 0) throw cannotAsk(root, "diff", diff);
  const changed = diff.stdout.split("\0").filter((entry) => entry.length > 0);
  const certain: string[] = [];
  const uncertain: string[] = [];
  for (const path of new Set(changed)) {
    const show = blobText(root, `:./${path}`);
    if (show.code !== 0) {
      uncertain.push(path);
      continue;
    }
    const rewritten = migratedText(root, path, show.stdout);
    if (rewritten === null) continue;
    const disk = await readUtf8(join(root, path)).catch(() => null);
    // An interrupted run's damage is not migrate's to carry on with.
    const sound =
      !path.endsWith(".json") ||
      rewriteProblem(show.stdout, rewritten, schemaLocation(root, path)) ===
        null;
    if (sound && disk !== null && lf(disk) === lf(rewritten))
      certain.push(path);
    else uncertain.push(path);
  }
  return { certain, uncertain };
}

/** The new-folder paths of moved files that hold more than the old index text
 * or migrate's rewrite of it. Unchanged files are recognised by their object id,
 * so only the others cost a git call. */
async function editedSince(
  root: string,
  entries: readonly IndexEntry[],
): Promise<string[]> {
  const edited: string[] = [];
  for (const { mode, path, blob } of entries) {
    // A submodule's entry names a commit, which has no file text to compare.
    if (mode === GITLINK) continue;
    const moved = twin(path);
    const bytes = await readFile(join(root, moved)).catch(() => null);
    if (bytes !== null) {
      const disk = bytes.toString("latin1");
      if (objectId(disk, blob) === blob || objectId(lf(disk), blob) === blob)
        continue;
      const text = blobText(root, blob);
      if (text.code !== 0) throw cannotAsk(root, "cat-file", text);
      const rewritten = migratedText(root, path, text.stdout);
      if (rewritten !== null && lf(rewritten) === lf(bytes.toString("utf8")))
        continue;
    }
    edited.push(moved);
  }
  return edited;
}

/** The id git gives these bytes, in the hash the index entry `like` uses. */
function objectId(latin1: string, like: string): string {
  const bytes = Buffer.from(latin1, "latin1");
  return createHash(like.length === 64 ? "sha256" : "sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

/** Files migrate did not move, as entries to leave out: a whole folder where no
 * moved file is inside it, else the file. */
function collapse(
  extras: readonly string[],
  twins: ReadonlySet<string>,
): string[] {
  const holding = new Set<string>();
  for (const path of twins)
    for (let at = posix.dirname(path); at !== "."; at = posix.dirname(at))
      holding.add(at);
  const entries = extras.map((extra) => {
    const parts = extra.replace(/\/$/u, "").split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      const folder = parts.slice(0, depth).join("/");
      if (!holding.has(folder)) return folder;
    }
    return parts.join("/");
  });
  return [...new Set(entries)];
}

/** A sentence naming a lock that is actually present, or empty text. */
function lockNotice(root: string): string {
  const result = git(root, ["rev-parse", "--git-path", "index.lock"]);
  const value = result.stdout.trim();
  if (result.code !== 0 || value === "") return "";
  const lock = isAbsolute(value) ? value : resolve(root, value);
  if (!existsSync(lock)) return "";
  return `A git index lock is present at ${lock}: remove it only when no git process is running, then run the command named below.`;
}

/** One argument of the printed command: git reads `*`, `?`, `[` and a leading
 * `:` as patterns unless told the path is literal. */
function pathspec(path: string, ...magic: string[]): string {
  if (/[*?[]|^:/u.test(path)) magic.push("literal");
  return shellQuote(magic.length > 0 ? `:(${magic.join(",")})${path}` : path);
}

/** At most five paths by name, then the rest by count. */
export function nameList(paths: readonly string[]): string {
  const named = paths.slice(0, 5).map(shellQuote).join(", ");
  const rest = paths.length - 5;
  return rest > 0 ? `${named}, and ${rest} more` : named;
}

function realOrGiven(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** `git ...` as the user runs it from `cwd`; `args` are already quoted. */
export function gitCommand(
  cwd: string,
  root: string,
  args: readonly string[],
): string {
  const at =
    realOrGiven(cwd) === realOrGiven(root)
      ? []
      : ["-C", shellQuote(process.platform === "win32" ? slashed(root) : root)];
  return ["git", ...at, ...args].join(" ");
}

/** The sentences and the one `git add` command that record what migrate changed
 * and nothing else: the old folder's entries, the new folder without what had no
 * old path, and the outside files that certainly hold only migrate's rewrite.
 * The command comes last, after `Run: `. */
async function remedy(
  root: string,
  cwd: string,
  old: readonly IndexEntry[],
): Promise<string[]> {
  const outside = await rewriteState(root, INSTRUCTION_FILES);
  const spec: string[] = [];
  let excluded: string[] = [];
  let edited: string[] = [];
  let force = false;
  if (old.length > 0) {
    const twins = new Set(old.map((entry) => twin(entry.path)));
    const inNew = (...flags: string[]) =>
      askList(root, ["ls-files", "-z", ...flags, "--", NEW_DATA_DIRECTORY]);
    // A tracked file the new location's rules ignore is only added with -f,
    // and then every file without an old path has to be left out by name.
    force = inNew("--others", "--ignored", "--exclude-standard").some((path) =>
      twins.has(path),
    );
    const others = force
      ? inNew("--others")
      : inNew("--others", "--exclude-standard");
    excluded = collapse(
      others.filter((path) => !twins.has(path)),
      twins,
    );
    edited = await editedSince(root, old);
    // git refuses a pathspec that matches nothing.
    if (indexed(root, [LEGACY_DATA_DIRECTORY]).length > 0)
      spec.push(LEGACY_DATA_DIRECTORY);
    if (force || inNew("--cached", "--others", "--exclude-standard").length > 0)
      spec.push(NEW_DATA_DIRECTORY);
  }
  spec.push(...outside.certain);
  const command = gitCommand(cwd, root, [
    "add",
    "-A",
    ...(force ? ["-f"] : []),
    "--",
    ...spec.map((path) => pathspec(path)),
    ...excluded.map((path) => pathspec(path, "exclude")),
  ]);
  return [
    excluded.length === 0
      ? ""
      : `Left out of the command, because git had no old path for them: ${nameList(excluded)}. Look at them before you commit; a task record must be in Git.`,
    edited.length === 0
      ? ""
      : `These moved files were edited since, and the command adds them as they are now: ${nameList(edited)}. Compare them with \`git show :./<old path>\` first.`,
    outside.uncertain.length === 0
      ? ""
      : `These files hold other changes too, or are unmerged, so migrate cannot tell which part is its own: look at \`git status\` and add them yourself: ${nameList(outside.uncertain)}.`,
    lockNotice(root),
    spec.length === 0 ? "" : `Run: ${command}`,
  ];
}

/** The sentence for what git ignored under the old folder and does not ignore
 * under the new one (a rule that names `.quest/`), or empty text. */
function noLongerIgnored(
  root: string,
  before: readonly string[],
  old: readonly IndexEntry[],
): string {
  if (before.length === 0) return "";
  const moved = before.map(twin);
  const probe = git(
    root,
    ["check-ignore", "-z", "--stdin"],
    `${moved.join("\0")}\0`,
  );
  // 1 means that none of them is ignored; anything else is no answer.
  if (probe.code !== 0 && probe.code !== 1) return "";
  const still = new Set(probe.stdout.split("\0"));
  // A folder is named whole only when no tracked file is inside it.
  const holding = new Set(
    old.length > 0
      ? [
          ...old.map((entry) => twin(entry.path)),
          `${NEW_DATA_DIRECTORY}/workspace.toml`,
        ]
      : [`${dirname(NEW_DATA_DIRECTORY)}/x`],
  );
  const names = collapse(
    moved.filter((path) => !still.has(path)),
    holding,
  );
  if (names.length === 0) return "";
  // Only a folder kept private as a whole is advised for .gitignore: a line
  // for something inside the data folder can hide task records.
  return `git ignored these under ${LEGACY_DATA_DIRECTORY}/ and does not ignore them under ${NEW_DATA_DIRECTORY}/: ${nameList(names)}.${old.length > 0 ? "" : " Add them to .gitignore if git should not see them."}`;
}

function sentences(parts: readonly string[]): string {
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

/** The symbolic links below `.quest/` that the move would leave pointing into
 * nothing: a relative link whose target lies outside the data directory, or an
 * absolute link whose target lies inside it, or a link whose spelled target
 * resolves elsewhere than the link itself (a folder link changes what `..`
 * names). Moving the folder one level deeper changes what such a link names;
 * the target stays where it was, or is moved with the folder, while the
 * link's own path does not follow it. A relative link to a target inside the
 * folder and an absolute link to a target outside it keep working, and a link
 * that points to nothing today loses nothing, so none of those is listed.
 * OTSK-769. */
async function linksThatLeave(root: string): Promise<string[]> {
  const out: string[] = [];
  const from = resolve(root, LEGACY_DATA_DIRECTORY);
  const to = resolve(root, NEW_DATA_DIRECTORY);
  const realFrom = await realpath(from);
  const below = (folder: string, path: string): string | null => {
    const rest = relative(folder, path);
    return rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest)
      ? null
      : rest;
  };
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!entry.isSymbolicLink()) continue;
      // A link that points to nothing today loses nothing.
      const end = await realpath(path).catch(() => null);
      if (end === null) continue;
      const target = await readlink(path);
      const now = resolve(directory, target);
      const rest = below(from, now);
      const breaks =
        (await realpath(now).catch(() => null)) !== end ||
        (isAbsolute(target)
          ? rest !== null || below(realFrom, end) !== null
          : resolve(to, relative(from, directory), target) !==
            (rest === null ? now : resolve(to, rest)));
      if (breaks) out.push(slashed(relative(root, path)));
    }
  };
  await visit(from);
  return out;
}

/** How one git command of a run turns off the repository's hooks that Git
 * would run because the index changes: each hook named in the settings gets
 * `hook.<name>.enabled=false`, as a `-c` argument, or -- when the name holds
 * `=` and cannot be passed that way -- as GIT_CONFIG_KEY/VALUE entries. A
 * name is picked from `hook.<name>.command` and from `hook.<name>.event`
 * alike, because an event without a command makes Git refuse `add` all the
 * same. A name with a line break or bytes that are not text is refused here,
 * before anything is written, because neither form can carry it. The names
 * are read from a full `git config --list`, which starts nothing and lists a
 * name whose bytes a pattern would not match. OTSK-769. */
function disabledHookSettings(root: string): {
  readonly args: string[];
  readonly configEnv: [string, string][];
} {
  const listed = git(root, ["config", "-z", "--name-only", "--list"]);
  // Any failure cannot be trusted to be complete, so it is refused before
  // anything is written.
  if (listed.code !== 0) throw cannotAsk(root, "config", listed);
  const args: string[] = [];
  const configEnv: [string, string][] = [];
  const seen = new Set<string>();
  for (const key of listed.stdout.split("\0")) {
    // The read returns whole keys; the switch that turns a hook off is
    // `hook.<name>.enabled`, with the same name. `[\s\S]` and not `.`,
    // because a name can hold a line break, which is exactly what the
    // refusal below is for.
    const friendly = /^hook\.([\s\S]*)\.(?:command|event)$/u.exec(key)?.[1];
    if (friendly === undefined || seen.has(friendly)) continue;
    seen.add(friendly);
    const setting = `hook.${friendly}.enabled`;
    if (/[\n\r\uFFFD]/u.test(friendly)) throw new HookNameRefusal(friendly);
    if (friendly.includes("=")) configEnv.push([setting, "false"]);
    else args.push("-c", `${setting}=false`);
  }
  return { args, configEnv };
}

/** The truthful part of a refused second reading, for the message after the
 * move: by then the move was written, so a clause that says nothing was
 * written would not be true. */
function hookRefusalAfterMove(error: unknown): string {
  if (error instanceof HookNameRefusal)
    return error.message.replace(" Nothing was written.", "");
  return error instanceof Error
    ? error.message.replace(/ Nothing was written\.$/u, "")
    : String(error);
}

/** The remedy lines of a message after the move, or none when the reads the
 * remedy needs refuse: the refused hook name the message already names makes
 * its `diff` refuse all the same, and by then the move was written, so a
 * refusal that says nothing was written would not be true. OTSK-769. */
async function remedyAfterMove(
  root: string,
  cwd: string,
  old: readonly IndexEntry[],
): Promise<string[]> {
  try {
    return await remedy(root, cwd, old);
  } catch {
    return [];
  }
}

export async function migrateDataDirectory(
  root: string,
  options: {
    readonly dryRun: boolean;
    /** Where the user's shell is; a printed command names the root from
     * anywhere else. */
    readonly cwd?: string;
    readonly onStep?: (step: MigrationStep) => void;
    /** OTSK-741: what the project's minimum version says of this one. */
    readonly minimumVersion?: () => Promise<MinimumProblem | undefined>;
    /** A test replaces the rewrite with a damaging one. */
    readonly rewrite?: typeof migratedText;
  },
): Promise<MigrationReport> {
  const cwd = options.cwd ?? process.cwd();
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

  const oneFolder = hasLegacy && hasNew && (await sameFolder(root));
  if (!oneFolder && (await isSymlink(legacyPath)))
    throw new MigrationConflict(
      `${LEGACY_DATA_DIRECTORY} in this workspace is a symbolic link, and migrate will not follow it: moving the link would either move its target or leave the records behind, and nothing on disk says which the workspace meant. Replace it with a real directory, or move the records by hand; nothing was written.`,
    );
  // `.opum/Tasks/` answers to the new path: name the two, not "both exist".
  if (hasLegacy && hasNew)
    await assertTargetSpelling(root, [NEW_DATA_DIRECTORY], [], false);
  if (hasLegacy && hasNew && !oneFolder) {
    const { message, ...details } = await bothFoldersRefusal(
      root,
      "migrate will not merge them and writes nothing",
    );
    throw new MigrationConflict(message, details);
  }
  if (hasLegacy && hasNew)
    throw new MigrationConflict(
      `both ${LEGACY_DATA_DIRECTORY}/ and ${NEW_DATA_DIRECTORY}/ exist, so migrate will not merge them and writes nothing. ${ONE_FOLDER_SENTENCE}`,
    );
  const gitEntry = findGitEntry(root);
  if (!hasLegacy) {
    if (!hasNew)
      return {
        ...base,
        outcome: "nothing-to-migrate",
        message: `Nothing to migrate: neither ${LEGACY_DATA_DIRECTORY}/ nor ${NEW_DATA_DIRECTORY}/ exists. Nothing was written.`,
      };
    // The move happened on disk. Its one index step was made or was not, and
    // the old paths in the index say which.
    const old = gitEntry === null ? [] : indexed(root, [LEGACY_DATA_DIRECTORY]);
    if (old.length > 0) {
      assertNewNotIgnored(root);
      // The files whose indexed text migrate would rewrite: `git diff` hides a
      // flagged one, so the command below would leave it out without a word.
      const unrewritten = indexed(root, INSTRUCTION_FILES).filter(
        ({ mode, path, blob }) =>
          mode !== SYMLINK &&
          migratedText(root, path, blobText(root, blob).stdout) !== null,
      );
      assertNothingHidden(
        root,
        cwd,
        old,
        unrewritten.map((entry) => entry.path),
      );
      await assertContentFilters(root, old, true);
      const count = new Set(old.map((entry) => entry.path)).size;
      throw new MigrationStagingFailure(
        sentences([
          `A previous migrate moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ on disk, but the git index still lists ${count} ${count === 1 ? "path" : "paths"} under ${LEGACY_DATA_DIRECTORY}/. Nothing was written.`,
          ...(await remedy(root, cwd, old)),
        ]),
      );
    }
    return {
      ...base,
      outcome: "already-migrated",
      message: `Already migrated: ${NEW_DATA_DIRECTORY}/ is the data directory and ${LEGACY_DATA_DIRECTORY}/ is absent. Nothing was written.`,
    };
  }

  // OTSK-741: the project's minimum version comes first. A dry run still runs,
  // and says below that migrate would refuse.
  const tooOld = await options.minimumVersion?.();
  if (tooOld && !options.dryRun) throw new MinimumVersionError(tooOld);

  // OTSK-740: a newer record is moved and rewritten by a newer version only, so
  // the refusal comes before anything moves, in a dry run too. An already
  // migrated project got its answer above. Under an unmet minimum, the dry run
  // names these records beside it instead.
  const newer = await newerRecordsIn(root, LEGACY_DATA_DIRECTORY);
  if (!tooOld) assertNoneNewer(newer);

  const inWorktree =
    gitEntry !== null &&
    ask(root, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  // One read of the index, so every later question sees the same entries.
  const listed = inWorktree ? await indexBelow(root) : [];
  if (inWorktree) await assertSameSpelling(root, cwd, listed);
  await assertTargetSpelling(
    root,
    [
      NEW_DATA_DIRECTORY,
      // Everything the folder holds moves, and Git's entries are added by name,
      // those the disk lacks too.
      ...[
        ...(await listNames(root, LEGACY_DATA_DIRECTORY)),
        ...listed.map(({ path }) => path).filter(inDataFolder),
      ].map(twin),
    ],
    listed.map(({ path }) => path),
    inWorktree && ignoresCase(root),
  );
  // A run killed before the move left its rewrites in the old folder's place:
  // they are not the user's changes, and are not rewritten a second time.
  const done = new Set(
    inWorktree
      ? (
          await rewriteState(root, [
            LEGACY_DATA_DIRECTORY,
            ...INSTRUCTION_FILES,
          ])
        ).certain
      : [],
  );

  // The plan: which files change, and where each one is written BEFORE the
  // move. `write` is the file's current (legacy) path; `report` is the path it
  // will have afterwards, which is what the report names.
  const rewrites: MigrationRewrite[] = [];
  const edits: {
    readonly write: string;
    readonly before: string;
    readonly content: string;
  }[] = [];
  /** The JSON files whose rewrite is refused below, and the TOML or YAML
   * files whose parsed content a rewrite would change. */
  const refused = {
    unreadable: [] as string[],
    changed: [] as string[],
    parsed: [] as { readonly path: string; readonly lines: number[] }[],
  };
  /** The text of each rewritten instruction file, keyed by the file written:
   * the link's real target when it is a link, and its own path otherwise. */
  const wrote = new Map<string, string>();
  const realRoot = await realpath(root);
  const movedFolder = await realpath(join(root, LEGACY_DATA_DIRECTORY)).catch(
    () => null,
  );
  const edited = new Set<string>();
  const files = (await walk(legacyPath)).map((file) =>
    slashed(relative(root, file)),
  );
  const instructionLinks: string[] = [];
  for (const path of [...files, ...INSTRUCTION_FILES]) {
    const instruction = !path.startsWith(`${LEGACY_DATA_DIRECTORY}/`);
    const file = join(root, path);
    if (instruction ? !existsSync(file) : !REWRITABLE.test(path)) continue;
    const write = await realpath(file);
    const inside = relative(realRoot, write);
    if (
      inside === ".." ||
      inside.startsWith(`..${sep}`) ||
      isAbsolute(inside)
    ) {
      const link = join(root, path);
      throw new MigrationConflict(
        `${path} is a symbolic link to a file outside this project. Nothing was written. Replace the link with a real file, commit the change, ${unlinkInstruction(write, link)}`,
      );
    }
    if (
      instruction &&
      movedFolder !== null &&
      (write === movedFolder || write.startsWith(`${movedFolder}${sep}`))
    ) {
      const link = join(root, path);
      throw new MigrationConflict(
        `${path} is a symbolic link to a file inside ${LEGACY_DATA_DIRECTORY}/, the folder migrate moves. Nothing was written. Replace the link with a real file, commit the change, ${unlinkInstruction(write, link)}`,
      );
    }
    const isLink = instruction && (await lstat(file)).isSymbolicLink();
    const realPath = isLink ? slashed(inside) : path;
    if (!done.has(path)) {
      const before = await readUtf8(file);
      if (before === null) continue;
      const content = (options.rewrite ?? migratedText)(root, path, before);
      if (content === null) continue;
      if (isLink) instructionLinks.push(path);
      if (path.endsWith(".json")) {
        const problem = rewriteProblem(
          before,
          content,
          schemaLocation(root, path),
        );
        if (problem !== null) refused[problem].push(path);
      } else if (
        /\.(?:toml|ya?ml)$/u.test(path) &&
        parsedRewriteChanged(
          path,
          before,
          content,
          schemaLocation(root, path),
        ) === true
      )
        refused.parsed.push({ path, lines: changedLines(before, content) });
      if (!edited.has(write)) {
        edited.add(write);
        edits.push({ write, before, content });
        rewrites.push(
          instruction
            ? { path: realPath, kind: "instruction-block" }
            : { path: twin(path), kind: "schema-path" },
        );
        if (instruction) wrote.set(realPath, content);
      }
    } else if (instruction) {
      if (isLink) instructionLinks.push(path);
      wrote.set(realPath, (await readUtf8(file)) ?? "");
      if (
        !rewrites.some(
          (rewrite) =>
            rewrite.kind === "instruction-block" && rewrite.path === realPath,
        )
      )
        rewrites.push({ path: realPath, kind: "instruction-block" });
    } else {
      rewrites.push({ path: twin(path), kind: "schema-path" });
    }
  }

  const touched = [
    LEGACY_DATA_DIRECTORY,
    ...rewrites
      .filter((r) => r.kind === "instruction-block")
      .map((r) => r.path),
    ...instructionLinks,
  ];
  let dirty: string[] = [];
  if (inWorktree) {
    const prefix = ask(root, ["rev-parse", "--show-prefix"]).replace(
      /\r?\n$/u,
      "",
    );
    dirty = askList(root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--",
      ...touched,
    ])
      .filter(
        (line) =>
          !(line.startsWith(" M") && done.has(line.slice(3 + prefix.length))),
      )
      .map((line) => line.slice(3));
    // DEC-329 rule 1: the refusal survives the preview. A dry run reports the
    // plan and the dirty entries and lets the caller exit 5; only a real run
    // refuses here, before anything is written.
    if (dirty.length > 0 && !options.dryRun)
      throw new MigrationConflict(
        `The tree has uncommitted changes under the paths migrate would touch (${touched.join(", ")}): ${dirty.join(", ")}. Commit or stash them first (a file that an interrupted run cut off or changed is restored with \`git restore\` instead); nothing was written.`,
      );
  }
  // Before the first write, in a dry run too. An uncommitted change comes first:
  // a dry run then still prints its plan, and `git restore` is the way out of an
  // interrupted run.
  if (dirty.length === 0 && refused.changed.length > 0)
    throw new MigrationConflict(
      `migrate would change more than the $schema paths in ${nameList(refused.changed)}, so it stopped. Nothing was written. This is a fault in Opum Tasks, not in your files: please report it.`,
    );
  if (dirty.length === 0 && refused.unreadable.length > 0)
    throw new MigrationConflict(
      `migrate would change the $schema path in ${nameList(refused.unreadable)}, but the file is not valid JSON (comments and trailing commas are not allowed), so the result cannot be checked. Nothing was written. Repair the file, commit it, then run migrate again.`,
    );
  if (dirty.length === 0 && refused.parsed.length > 0) {
    const named = refused.parsed.map(
      ({ path, lines }) =>
        `${path} at ${lines.length === 1 ? "line" : "lines"} ${lines.join(", ")}`,
    );
    throw new MigrationConflict(
      `migrate would change the parsed content of ${named.join(", ")}: a $schema= line inside a text value would be rewritten as a comment. Nothing was written. Change the path in that comment by hand, or move the text off that line, then run migrate again.`,
    );
  }
  // OTSK-769: before the first write, in a dry run too. A link that would
  // point into nothing after the move is named and nothing is written.
  const leaving = await linksThatLeave(root);
  if (leaving.length > 0)
    throw new MigrationConflict(
      leaving.length === 1
        ? `A symbolic link inside .quest/ would point to nothing after the move: ${leaving[0]}. Nothing was written. Replace the link with a copy of what it points to, commit, then run migrate again.`
        : `${leaving.length} symbolic links inside .quest/ would point to nothing after the move: ${nameList(leaving)}. Nothing was written. Replace each link with a copy of what it points to, commit, then run migrate again.`,
    );
  // What the one index step will name, read BEFORE anything is written.
  const old = listed.filter(({ path }) => inDataFolder(path));
  if (old.length > 0) {
    assertNewNotIgnored(root);
    assertNoSubmodule(root, cwd, old);
  }
  const entries = listed.filter(({ path }) =>
    (INSTRUCTION_FILES as readonly string[]).includes(path),
  );
  const tracked = new Set(listed.map((entry) => entry.path));
  assertNothingHidden(
    root,
    cwd,
    old,
    [...wrote.keys()].filter((path) => tracked.has(path)),
  );
  if (old.length > 0) await assertContentFilters(root, old, false);
  // A link's own entry does not change; its target is in this list by name.
  const links = new Set(
    entries.filter((e) => e.mode === SYMLINK).map((e) => e.path),
  );
  const staging = new Map(
    [...wrote].filter(([path]) => tracked.has(path) && !links.has(path)),
  );
  const ignored = inWorktree
    ? askList(root, [
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--",
        LEGACY_DATA_DIRECTORY,
      ])
    : [];
  const toIndex = [
    ...(old.length > 0
      ? [LEGACY_DATA_DIRECTORY, ...old.map((entry) => twin(entry.path))]
      : []),
    ...[...wrote.keys()].filter((path) => tracked.has(path)),
  ];
  // OTSK-769: the one `git add` below writes the index, and Git then runs the
  // repository's post-index-change hooks. The hooks named in the settings are
  // read now -- before the first write, in a dry run too -- so a setting that
  // cannot be named refuses here rather than after the move. The `add` reads
  // them once more, directly before it, because the move itself can bring a
  // setting in.
  if (toIndex.length > 0) disabledHookSettings(root);

  const moves = [
    { from: `${LEGACY_DATA_DIRECTORY}/`, to: `${NEW_DATA_DIRECTORY}/` },
  ];
  const plannedReport = {
    ...base,
    moves,
    rewrites,
    dirty,
  };
  if (options.dryRun)
    return {
      ...plannedReport,
      outcome: "planned",
      message: `${
        dirty.length === 0
          ? `Dry run: would move ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrite ${rewrites.length} file(s)${old.length > 0 ? ", staging with git and never committing" : inWorktree ? "; git does not track the folder, so the move would not be staged" : ""}. Nothing was written.`
          : `Dry run: would move ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrite ${rewrites.length} file(s). Nothing was written. The tree has uncommitted changes under the paths migrate would touch (${touched.join(", ")}): ${dirty.join(", ")}; a real run refuses until they are committed or stashed, so this dry run exits 5.`
      }${tooOld ? ` \`${COMMAND_NAME} migrate\` would refuse: ${newer.length > 0 ? `${minimumVersionMessage(tooOld).replace(/\.$/u, "")}. ${newerRecordMessage(newer, "It would write nothing")}` : minimumVersionMessage(tooOld)}` : ""}`,
    };

  // OTSK-602 review findings: every content write lands BEFORE the move, and
  // the whole sequence -- writes, the directory that holds the new path, and
  // the move itself -- is undone on a throw. A failure (a read-only file, a
  // read-only parent, a racing `.opum/tasks`) therefore leaves the workspace
  // exactly as it was: not a moved directory whose rewrites never ran, and not
  // a legacy tree migrate itself made dirty, which the next run would refuse.
  const newParent = dirname(newPath);
  const parentExisted = await pathExists(newParent);
  const written: {
    readonly path: string;
    readonly before: string;
    readonly content: string;
    readonly mode: number;
  }[] = [];
  try {
    for (const edit of edits) {
      const shown = relative(root, edit.write).replaceAll("\\", "/");
      let mode = 0;
      let current: string | null = null;
      try {
        mode = (await stat(edit.write)).mode & 0o7777;
        current = await readUtf8(edit.write);
      } catch {
        // A file that vanished or cannot be read is not the planned text.
      }
      if (current !== edit.before)
        throw new MigrationConflict(
          `${shown} changed while migrate was running, so migrate stopped. The files it had already rewritten are put back and the change in ${shown} is left as it is. Nothing was moved. Run migrate again: ${COMMAND_NAME} migrate`,
        );
      await replaceFile(edit.write, edit.content, mode);
      written.push({
        path: edit.write,
        before: edit.before,
        content: edit.content,
        mode,
      });
      options.onStep?.("rewrite");
    }
    options.onStep?.("rewritten");
    await mkdir(newParent, { recursive: true });
    await rename(legacyPath, newPath);
  } catch (error) {
    const unrestored: string[] = [];
    const changedElsewhere: string[] = [];
    for (const undo of written.reverse()) {
      const shown = relative(root, undo.path).replaceAll("\\", "/");
      let current: string | null = null;
      try {
        current = await readUtf8(undo.path);
      } catch {
        // An unreadable file cannot be put back safely.
      }
      if (current !== undo.content) {
        changedElsewhere.push(shown);
        continue;
      }
      try {
        await replaceFile(undo.path, undo.before, undo.mode);
      } catch {
        unrestored.push(shown);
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
    if (unrestored.length > 0 || changedElsewhere.length > 0) {
      const committed = new Set(listed.map((entry) => entry.path));
      const inGit = unrestored.filter((path) => committed.has(path));
      const onlyDisk = unrestored.filter((path) => !committed.has(path));
      const named = (paths: readonly string[]) =>
        paths.map(shellQuote).join(", ");
      const oldText =
        inGit.length > 0 ? ` The old text of ${named(inGit)} is in Git.` : "";
      // The message is printed as JSON, which escapes double quotes in the
      // command, so print the command only when it needs no quoting at all.
      const restoreCommand =
        inGit.length > 0
          ? gitCommand(cwd, root, [
              "restore",
              "--",
              ...inGit.map((path) => pathspec(path)),
            ])
          : "";
      const next =
        inGit.length > 0
          ? ` Restore ${named(inGit)} from Git${onlyDisk.length > 0 ? ` and ${named(onlyDisk)} from your copy` : ""}, then run migrate again.${restoreCommand.includes('"') ? "" : ` Run: ${restoreCommand}`}`
          : ` Restore ${named(onlyDisk)} from your copy, then run migrate again.`;
      const cause = error instanceof Error ? error.message : String(error);
      const parts: string[] = [];
      if (changedElsewhere.length > 0) {
        const foreign = named(changedElsewhere);
        parts.push(
          `${foreign} ${changedElsewhere.length === 1 ? "was" : "were"} changed by somebody else and ${changedElsewhere.length === 1 ? "was" : "were"} left as ${changedElsewhere.length === 1 ? "it is" : "they are"}.`,
        );
        if (unrestored.length === 0)
          parts.push(
            `A rewrite failed (${cause}). Nothing was moved. Run migrate again: ${COMMAND_NAME} migrate`,
          );
      }
      if (unrestored.length > 0)
        parts.push(
          `A rewrite failed (${cause}) and ${named(unrestored)} could not be put back, so the workspace is partly rewritten. Nothing was moved.${oldText}${next}`,
        );
      throw new MigrationConflict(parts.join(" "));
    }
    throw error;
  }
  options.onStep?.("renamed");
  if (toIndex.length > 0) {
    // The move can bring a hook setting in (a committed config include that
    // only now exists), so the names are read once more directly before the
    // `add`, and this answer is the one used. OTSK-769.
    let hookOff: { args: string[]; configEnv: [string, string][] };
    try {
      hookOff = disabledHookSettings(root);
    } catch (error) {
      throw new MigrationStagingFailure(
        sentences([
          `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s), but staging them failed: ${hookRefusalAfterMove(error)}.`,
          ...(await remedyAfterMove(root, cwd, old)),
        ]),
      );
    }
    // One command, so git replaces its index in one step. The paths go on
    // stdin and literally, so neither their number nor `[id].md` matters; -f,
    // because a tracked file stays tracked whatever the rules now say.
    const add = git(
      root,
      [
        "--literal-pathspecs",
        ...hookOff.args,
        "add",
        "-A",
        "-f",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      toIndex.join("\0"),
      GIT_MAX_BUFFER,
      hookOff.configEnv,
    );
    // Deliberately NOT rolled back: the workspace is migrated and correct on
    // disk, and undoing it to leave only the index consistent would be the
    // worse of the two states.
    const failure =
      add.code !== 0
        ? gitFailureReason(add)
        : ((old.length > 0 ? unrecorded(root, old) : null) ??
          unstagedRewrites(root, staging));
    if (failure !== null)
      throw new MigrationStagingFailure(
        sentences([
          `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s), but staging them failed: ${failure}.`,
          ...(await remedyAfterMove(root, cwd, old)),
        ]),
      );
    options.onStep?.("indexed");
  }
  // Only a tracked folder's move is in the index; the instruction files alone
  // being staged is not the move.
  const staged = old.length > 0;
  const outcome = staged
    ? "; staged with git, not committed."
    : inWorktree
      ? `. git does not track the moved folder, so the move is not staged.${staging.size > 0 ? " The rewritten instruction files are staged, not committed." : ""}`
      : ".";
  return {
    ...plannedReport,
    staged,
    outcome: "migrated",
    message: sentences([
      `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s)${outcome}`,
      noLongerIgnored(root, ignored, old),
    ]),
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

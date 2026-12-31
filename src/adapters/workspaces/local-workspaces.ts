import { realpathSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { COMMAND_NAME } from "../../domain/command-name.ts";
import {
  DATA_DIRECTORIES,
  type DataDirectoryKind,
  INITIALIZATION_DATA_DIRECTORY,
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
} from "../../domain/data-directory.ts";
import {
  type TaskVocabulary,
  vocabularyListProblem,
} from "../../domain/tasks/vocabulary.ts";
import {
  newerMarks,
  type RecordProblem,
  shownRecordPath,
} from "../../domain/records.ts";
import type {
  MinimumSetting,
  TomlCause,
} from "../../domain/minimum-version.ts";
import { resolveDataDirectory } from "./data-directory.ts";
import {
  editWorkspaceSettings,
  parseToml,
  withoutMultilineTexts,
} from "./toml-settings.ts";
import {
  WorkspaceError,
  type WorkspaceConfiguration,
  type WorkspaceIdentity,
  type WorkspacePort,
  type WorkspaceSettings,
} from "../../ports/workspaces.ts";
import { GIT_FIXED, planStart } from "../../ports/process/start-program.ts";

/** Reads one `key = "value"` line from the small, self-authored TOML subset
 * Quest writes; undefined when the key is absent, quoteless, or malformed. */
function tomlString(content: string, key: string): string | undefined {
  const match = content.match(
    new RegExp(`^${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*$`, "mu"),
  );
  return match
    ? match[1].replaceAll('\\"', '"').replaceAll("\\\\", "\\")
    : undefined;
}

/** Same as tomlString, scoped to a `[table]` section's body (up to the next
 * `[...]` header or EOF) so a same-named key outside the table never matches. */
function tomlTableString(
  content: string,
  table: string,
  key: string,
): string | undefined {
  const header = content.match(new RegExp(`^\\[${table}\\]\\s*$`, "mu"));
  if (!header || header.index === undefined) return undefined;
  const bodyStart = header.index + header[0].length;
  const rest = content.slice(bodyStart);
  const nextHeader = rest.match(/^\[.*\]\s*$/mu);
  const body =
    nextHeader && nextHeader.index !== undefined
      ? rest.slice(0, nextHeader.index)
      : rest;
  return tomlString(body, key);
}

/** The parsed document, or nothing for a file that does not parse. */
function parsedToml(content: string): unknown {
  try {
    return parseToml(content);
  } catch {
    return undefined;
  }
}

/** The string at `keys` of a parsed TOML document, if there is one. */
function tomlValue(
  document: unknown,
  ...keys: readonly string[]
): string | undefined {
  let value = document;
  for (const key of keys)
    value = (value as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * QCLI-330: the `[tasks]` table's `types` and `priorities` arrays. This is
 * the one table Quest reads through a real TOML parser, because the values
 * are arrays and the line-matching helpers above read only strings.
 *
 * Presence is decided from the PARSED document, never a line match
 * (reviewer finding 1): `[ tasks ]`, `["tasks"]`, an inline
 * `tasks = {...}` and dotted `tasks.priorities = [...]` are all valid TOML,
 * and all mean a table is configured. A malformed `[tasks]` throws
 * `invalid_task_vocabulary` -- the one error the CLI carries instead of
 * throwing -- so a declared table never silently reads as open, which is
 * what let `init --reconfigure` overwrite a configured set.
 *
 * The rest of the file keeps its lenient line-based reads, so an unrelated
 * TOML problem leaves the vocabulary open rather than being attributed to
 * `[tasks]` (reviewer finding 4). A file that does not parse at all fails
 * closed only when a `[tasks]`-looking section is present; otherwise the
 * vocabulary is open, exactly as it was before QCLI-330.
 *
 * A table that carries neither `types` nor `priorities` is refused too: it
 * declares nothing, and reading it as open would be the same silent trap.
 * Unknown keys beside a recognised one are ignored, the way `[agents]`
 * ignores keys it does not read, so a newer Quest can extend the table
 * without an older one failing on it.
 */
function tomlTaskVocabulary(
  content: string,
  file: string,
): TaskVocabulary | undefined {
  let parsed: unknown;
  try {
    parsed = parseToml(content);
  } catch {
    // The file does not parse, so presence is a best-effort line heuristic
    // that must recognise EVERY spelling a parsed file can carry -- a
    // bracketed section, an inline `tasks = {...}` or a dotted
    // `tasks.priorities = [...]` -- or a doubly-broken file would read as
    // open and be overwritten by `init --reconfigure`.
    if (!/^\s*(\[\s*"?tasks"?\s*\]|tasks\s*[.=])/mu.test(content))
      return undefined;
    throw new WorkspaceError(
      "invalid_task_vocabulary",
      `${file}: the [tasks] table could not be parsed as TOML.`,
    );
  }
  const table = (parsed as { tasks?: unknown }).tasks;
  if (table === undefined) return undefined;
  if (table === null || typeof table !== "object" || Array.isArray(table))
    throw new WorkspaceError(
      "invalid_task_vocabulary",
      `${file}: [tasks] must be a table.`,
    );
  const entries = table as Record<string, unknown>;
  if (entries.types === undefined && entries.priorities === undefined)
    throw new WorkspaceError(
      "invalid_task_vocabulary",
      `${file}: [tasks] declares neither "types" nor "priorities"; a table that configures nothing cannot be read as open, or \`${COMMAND_NAME} init --reconfigure\` would overwrite it. Remove the table to leave the fields open.`,
    );
  const vocabulary: {
    types?: readonly string[];
    priorities?: readonly string[];
  } = {};
  for (const key of ["types", "priorities"] as const) {
    const value = entries[key];
    if (value === undefined) continue;
    const problem = vocabularyListProblem(value);
    if (problem !== undefined)
      throw new WorkspaceError(
        "invalid_task_vocabulary",
        `${file}: tasks.${key} ${problem}.`,
      );
    vocabulary[key] = value as readonly string[];
  }
  return vocabulary;
}

function bareRepository(): WorkspaceError {
  return new WorkspaceError(
    "bare_repository",
    "Quest requires a non-bare Git worktree.",
  );
}

async function git(path: string, args: readonly string[]): Promise<string> {
  const planned = planStart("git", ["-C", path, ...GIT_FIXED, ...args]);
  const process = Bun.spawn(planned.argv, {
    stdout: "pipe",
    stderr: "pipe",
    env: planned.env,
    ...(planned.windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
  });
  const exitCode = await process.exited;
  if (exitCode !== 0) {
    // With the fixed settings Git refuses a bare repository itself, and names the setting.
    const refusal = await new Response(process.stderr).text();
    if (refusal.includes("safe.bareRepository")) throw bareRepository();
    throw new WorkspaceError("not_git_worktree", "Path is not a Git worktree.");
  }
  return (await new Response(process.stdout).text()).trim();
}

function contained(root: string, target: string): boolean {
  const path = relative(root, target);
  return (
    path === "" ||
    (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path))
  );
}

async function assertNoSymlinkEscape(
  root: string,
  target: string,
): Promise<void> {
  let current = root;
  for (const part of relative(root, target).split(sep)) {
    if (!part) continue;
    current = join(current, part);
    try {
      if (
        (await lstat(current)).isSymbolicLink() &&
        !contained(root, await realpath(current))
      ) {
        throw new WorkspaceError(
          "unsafe_path",
          "Workspace path escapes through a symlink.",
        );
      }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      break; // the remaining leaf will be created only after its parents are checked
    }
  }
}

/**
 * R9: canonicalise with the OS-NATIVE realpath. Bun's `fs/promises` realpath can
 * leave an 8.3 short name (`RUNNER~1`) on one call and the long name on another.
 * On NTFS those spellings are the SAME directory entry, so `open(wx)` on either
 * contends on one file and the advisory lock cannot be split by spelling.
 * What differs is STRING identity: two `commonDirectory` values compare unequal
 * (`enrollWorkspace`'s `toBe`), registry de-duplication can store the same clone
 * twice, the path printed in a note moves between runs, and any future
 * cache/reuse keyed on the string would miss. These three canonicalisation sites
 * feed EVERY `inspect()` caller -- `taskStoreRoot` (main.ts), the id-allocation
 * common directory, and composition's `repositoryId` -- not only `--across-refs`.
 * `realpathSync.native` asks the OS directly and is unchanged on the tested
 * Linux/macOS inputs.
 */
async function nativeRealpath(path: string): Promise<string> {
  return realpathSync.native(path);
}

const FORMAT = `(?:format|"format"|'format')`;
/** `[format]`, also without its closing bracket. */
const FORMAT_HEADER = new RegExp(`^\\s*\\[\\s*${FORMAT}\\s*(?:\\]|#|$)`, "u");
/** `format.minimum` or `format = {`. */
const FORMAT_KEY = new RegExp(
  `^\\s*${FORMAT}\\s*(?:\\.\\s*(?:minimum|"minimum"|'minimum')(?![A-Za-z0-9_-])|=\\s*\\{)`,
  "u",
);
const KEY = `(?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*')`;
/** A line that opens any table. */
const HEADER = new RegExp(
  `^\\s*\\[\\[?\\s*${KEY}(?:\\s*\\.\\s*${KEY})*\\s*(?:\\]\\]?)?\\s*(?:#.*)?$`,
  "u",
);

/** Whether a file that does not parse seems to set a minimum version. */
function seemsToSetMinimum(content: string): boolean {
  let beforeTables = true;
  for (const line of withoutMultilineTexts(content).split(/\r?\n/u)) {
    if (FORMAT_HEADER.test(line)) return true;
    if (HEADER.test(line)) beforeTables = false;
    else if (beforeTables && FORMAT_KEY.test(line)) return true;
  }
  return false;
}

/** An unquoted whole number of 16 digits or more, where a value can stand. */
const LONG_NUMBER = /(?<=[=[,]\s*)[+-]?\d(?:_?\d){15,}(?=\s*(?:[,\]}#]|$))/gmu;

/** Why a file that does not parse doesn't: whether it does once every whole
 * number beyond 2^53 is quoted. */
function tomlCause(content: string): TomlCause {
  const quoted = content.replace(LONG_NUMBER, (number) =>
    Number.isSafeInteger(Number(number.replaceAll("_", "")))
      ? number
      : `"${number}"`,
  );
  return quoted !== content && parsedToml(quoted) !== undefined
    ? "number"
    : "toml";
}

/** A configuration that is simply not there. */
function isAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export class LocalWorkspacePort implements WorkspacePort {
  /** OTSK-741: the configuration is read once, however many questions are
   * asked of it. Both writers forget it. */
  readonly #texts = new Map<string, Promise<string>>();

  #text(path: string): Promise<string> {
    let text = this.#texts.get(path);
    if (!text) {
      text = readFile(path, "utf8");
      this.#texts.set(path, text);
    }
    return text;
  }

  /** The configuration file in use: the new layout wins. */
  async #configurationFile(root: string): Promise<string> {
    const newTarget = resolve(root, NEW_DATA_DIRECTORY, "workspace.toml");
    return (await this.exists(newTarget))
      ? newTarget
      : resolve(root, LEGACY_DATA_DIRECTORY, "workspace.toml");
  }

  async inspect(path: string): Promise<WorkspaceIdentity> {
    const suppliedPath = await nativeRealpath(path);
    if (
      (await git(suppliedPath, ["rev-parse", "--is-bare-repository"])) ===
      "true"
    ) {
      // Git before 2.38 doesn't know the setting.
      throw bareRepository();
    }
    const worktreePath = await nativeRealpath(
      resolve(
        suppliedPath,
        await git(suppliedPath, ["rev-parse", "--show-toplevel"]),
      ),
    );
    const commonDirectory = await nativeRealpath(
      resolve(
        worktreePath,
        await git(worktreePath, ["rev-parse", "--git-common-dir"]),
      ),
    );
    return { commonDirectory, worktreePath };
  }

  async writeInitialization(path: string, content: string): Promise<void> {
    const root = await realpath(path);
    // OTSK-601: a fresh init creates the NEW layout (DEC-305 (11)).
    const target = resolve(
      root,
      INITIALIZATION_DATA_DIRECTORY,
      "workspace.toml",
    );
    if (!contained(root, target))
      throw new WorkspaceError(
        "unsafe_path",
        "Workspace path escapes its root.",
      );
    await assertNoSymlinkEscape(root, target);
    // OTSK-601: a LEGACY config also means already initialized. Init must not
    // add a new-layout config beside it -- that would manufacture the `both`
    // state DEC-317 (a9) makes every write refuse.
    for (const existing of [
      target,
      resolve(root, LEGACY_DATA_DIRECTORY, "workspace.toml"),
    ]) {
      try {
        await stat(existing);
        throw new WorkspaceError(
          "already_initialized",
          "Workspace is already initialized.",
        );
      } catch (error) {
        if (error instanceof WorkspaceError) throw error;
      }
    }
    const parent = dirname(target);
    await mkdir(parent, { recursive: true });
    await assertNoSymlinkEscape(root, target);
    this.#texts.clear();
    await writeFile(target, content, { encoding: "utf8", flag: "wx" });
  }

  async updateConfiguration(
    path: string,
    settings: WorkspaceSettings,
    whole: string,
  ): Promise<void> {
    const root = await realpath(path);
    // OTSK-601: reconfigure UPDATES the config the workspace already has, so a
    // legacy-only workspace keeps its file in place rather than being moved by
    // a configuration write. The new directory wins when both exist, and a
    // workspace with neither gets the new layout.
    const newTarget = resolve(root, NEW_DATA_DIRECTORY, "workspace.toml");
    const legacyTarget = resolve(root, LEGACY_DATA_DIRECTORY, "workspace.toml");
    const target =
      (await this.exists(newTarget)) || !(await this.exists(legacyTarget))
        ? newTarget
        : legacyTarget;
    if (!contained(root, target))
      throw new WorkspaceError(
        "unsafe_path",
        "Workspace path escapes its root.",
      );
    await assertNoSymlinkEscape(root, target);
    const parent = dirname(target);
    await mkdir(parent, { recursive: true });
    await assertNoSymlinkEscape(root, target);
    this.#texts.clear();
    let previous: Buffer;
    try {
      previous = await readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await writeFile(target, whole, "utf8");
      return;
    }
    const content = editWorkspaceSettings(
      previous,
      settings,
      relative(root, target),
    );
    if (content !== undefined) await writeFile(target, content, "utf8");
  }

  async hasOwnedContent(path: string): Promise<boolean> {
    const root = await realpath(path);
    // OTSK-601: either layout can own content -- a legacy-only workspace is
    // still "already initialized" territory, and a half-migrated one may hold
    // records in both.
    for (const dataDirectory of DATA_DIRECTORIES) {
      const directory = join(root, dataDirectory);
      if (await this.exists(join(directory, "planning.json"))) return true;
      for (const sub of [
        "tasks",
        "completed",
        "drafts",
        // QCLI-445: a workspace holding only question records owns content too.
        "questions",
        join("archive", "tasks"),
        join("archive", "drafts"),
      ]) {
        try {
          if ((await readdir(join(directory, sub))).length > 0) return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    return false;
  }

  async newerMarks(path: string): Promise<readonly RecordProblem[]> {
    const root = await realpath(path);
    const target = await this.#configurationFile(root);
    let content: string;
    try {
      content = await this.#text(target);
    } catch {
      // A file that can't be opened has no mark to read; see
      // unreadConfiguration.
      return [];
    }
    const document = parsedToml(content.replace(/^\uFEFF/u, "")) as
      | Readonly<Record<string, unknown>>
      | undefined;
    // Only the version: a `$schema` line here is not a record's mark.
    return document && Object.hasOwn(document, "schemaVersion")
      ? newerMarks(
          { schemaVersion: document.schemaVersion },
          shownRecordPath(target),
          null,
        )
      : [];
  }

  async formatMinimum(path: string): Promise<MinimumSetting | undefined> {
    // A store that does not exist yet sets nothing.
    const root = await realpath(path).catch(() => path);
    const target = await this.#configurationFile(root);
    const file = shownRecordPath(target);
    const unreadable = { file, minimum: null };
    let content: string;
    try {
      content = await this.#text(target);
    } catch {
      // Settings that can't be opened stop nothing.
      return undefined;
    }
    const document = parsedToml(content) as
      | Readonly<Record<string, unknown>>
      | undefined;
    if (document === undefined) {
      const text = content.replace(/^\uFEFF/u, "");
      return seemsToSetMinimum(text)
        ? { ...unreadable, cause: tomlCause(text) }
        : undefined;
    }
    const format = document.format;
    // A `format` that isn't a table is the project's own key.
    if (format === null || typeof format !== "object" || Array.isArray(format))
      return undefined;
    if (!Object.hasOwn(format, "minimum")) return undefined;
    const minimum = (format as { minimum?: unknown }).minimum;
    return { file, minimum: typeof minimum === "string" ? minimum : null };
  }

  async writtenSettings(path: string) {
    const root = await realpath(path).catch(() => path);
    const target = await this.#configurationFile(root);
    let content: string;
    try {
      content = await this.#text(target);
    } catch {
      return undefined;
    }
    // The same reads as readConfiguration, without its refusals.
    const document = parsedToml(content) as
      | { taskIdPrefix?: unknown; agents?: { skill_source?: unknown } }
      | undefined;
    return {
      file: shownRecordPath(target),
      taskIdPrefix:
        document?.taskIdPrefix ?? tomlString(content, "taskIdPrefix"),
      skillSource:
        document?.agents?.skill_source ??
        tomlTableString(content, "agents", "skill_source"),
    };
  }

  async unreadConfiguration(path: string) {
    const root = await realpath(path).catch(() => path);
    const target = await this.#configurationFile(root);
    const file = shownRecordPath(target);
    let content: string;
    try {
      content = await this.#text(target);
    } catch (error) {
      return isAbsent(error) ? undefined : { file, cause: "unopened" as const };
    }
    const text = content.replace(/^\uFEFF/u, "");
    // One that seems to set a minimum is formatMinimum's: it stops writing.
    return parsedToml(text) === undefined && !seemsToSetMinimum(text)
      ? { file, cause: tomlCause(text) }
      : undefined;
  }

  async readConfiguration(path: string): Promise<WorkspaceConfiguration> {
    const root = await realpath(path);
    // OTSK-601: prefer the new layout, fall back to the legacy one. A workspace
    // migrated in place keeps its config readable either way.
    const target = await this.#configurationFile(root);
    const file = relative(root, target);
    let content: string;
    try {
      content = await this.#text(target);
    } catch {
      return { schemaVersion: 1 };
    }
    // OTSK-739: the parsed value comes first, so a setting reconfigure changed
    // beside a comment or behind a quoted or dotted key is read back. The line
    // reads stay for everything they read before.
    const document = parsedToml(content);
    const name = tomlValue(document, "name") ?? tomlString(content, "name");
    const taskIdPrefix =
      tomlValue(document, "taskIdPrefix") ??
      tomlString(content, "taskIdPrefix");
    // QCLI-330: the vocabulary is computed BEFORE the skill_source check so
    // an unrelated configuration error can never mask a broken [tasks]
    // table into reading as open (reviewer finding 2, second pass).
    const taskVocabulary = tomlTaskVocabulary(content, file);
    const agentSkillSourceRaw =
      tomlValue(document, "agents", "skill_source") ??
      tomlTableString(content, "agents", "skill_source");
    if (
      agentSkillSourceRaw !== undefined &&
      agentSkillSourceRaw !== "repo" &&
      agentSkillSourceRaw !== "plugin" &&
      agentSkillSourceRaw !== "none"
    )
      throw new WorkspaceError(
        "invalid_configuration",
        `${file}: agents.skill_source must be "repo", "plugin", or "none", got "${agentSkillSourceRaw}".`,
      );
    return {
      schemaVersion: 1,
      ...(name ? { name } : {}),
      ...(taskIdPrefix ? { taskIdPrefix } : {}),
      ...(agentSkillSourceRaw ? { agentSkillSource: agentSkillSourceRaw } : {}),
      ...(taskVocabulary ? { taskVocabulary } : {}),
    };
  }

  async readRegistry(
    registryPath: string,
  ): Promise<readonly WorkspaceIdentity[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(registryPath, "utf8"));
      if (
        !Array.isArray(parsed) ||
        !parsed.every(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            typeof (entry as WorkspaceIdentity).commonDirectory === "string" &&
            typeof (entry as WorkspaceIdentity).worktreePath === "string",
        )
      ) {
        throw new WorkspaceError(
          "registry_invalid",
          "Workspace registry is invalid.",
        );
      }
      return parsed as WorkspaceIdentity[];
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError(
        "registry_invalid",
        "Workspace registry is invalid.",
      );
    }
  }

  async writeRegistry(
    registryPath: string,
    entries: readonly WorkspaceIdentity[],
  ): Promise<void> {
    await mkdir(dirname(registryPath), { recursive: true });
    await writeFile(
      registryPath,
      `${JSON.stringify(entries, null, 2)}\n`,
      "utf8",
    );
  }

  async exists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  }

  /** OTSK-661: directory presence only, never workspace.toml -- a `.quest/`
   * with no config is still the legacy layout (DEC-317 (a14)). */
  async dataDirectoryKind(path: string): Promise<DataDirectoryKind> {
    return resolveDataDirectory(await realpath(path));
  }
}

import { join } from "node:path";

import {
  DATA_DIRECTORIES,
  INITIALIZATION_DATA_DIRECTORY,
  LEGACY_DATA_DIRECTORY,
  LEGACY_UNCONFIGURED_MESSAGE,
  NEW_DATA_DIRECTORY,
} from "../../domain/data-directory.ts";
import {
  assertNoneNewer,
  canonicalIdPrefixPattern,
} from "../../domain/records.ts";
import {
  defaultTaskVocabulary,
  type TaskVocabulary,
} from "../../domain/tasks/vocabulary.ts";
import { assertMinimumVersion } from "../minimum-version.ts";
import {
  WorkspaceError,
  type AgentSkillSource,
  type WorkspaceConfiguration,
  type WorkspaceIdentity,
  type WorkspacePort,
} from "../../ports/workspaces.ts";

export {
  WorkspaceError,
  type AgentSkillSource,
  type WorkspaceConfiguration,
  type WorkspaceIdentity,
  type WorkspacePort,
} from "../../ports/workspaces.ts";

/** Re-exported for the CLI boundary, which may not import the domain layer
 * (see scripts/check-layers.mjs). */
export {
  activeDataDirectory,
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
} from "../../domain/data-directory.ts";

/** Re-exported for the CLI boundary, which may not reach into the domain
 * layer directly (see scripts/check-layers.mjs). */
export function isValidTaskIdPrefix(value: string): boolean {
  return canonicalIdPrefixPattern.test(value);
}

/** A setting's value as messages show it. Only plain text is shown: anything
 * else could be, or hide, an address with a login in it. */
export function shownSetting(value: unknown): string | null {
  if (typeof value !== "string")
    return typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : null;
  return /^[ -~]*$/u.test(value) && !/[:/@%]/u.test(value)
    ? value.slice(0, 80)
    : null;
}

/**
 * OTSK-739: why no new id can be made from the configured prefix, naming the
 * file it was read from and the way out; undefined when the prefix is valid.
 */
export async function taskIdPrefixProblem(
  port: WorkspacePort,
  path: string,
  prefix: string,
  command: string,
): Promise<string | undefined> {
  if (isValidTaskIdPrefix(prefix)) return undefined;
  const { worktreePath } = await port.inspect(path);
  // The same choice of file as readConfiguration: the new layout wins.
  const directory = (await port.exists(
    join(worktreePath, NEW_DATA_DIRECTORY, "workspace.toml"),
  ))
    ? NEW_DATA_DIRECTORY
    : LEGACY_DATA_DIRECTORY;
  const shown = shownSetting(prefix);
  const value =
    shown === null
      ? " (its value isn't shown here)"
      : `: taskIdPrefix = "${shown}"`;
  return `The task ID prefix in ${directory}/workspace.toml isn't valid${value}. It must start with a letter and contain only letters and digits. Correct the line, or run \`${command} init --reconfigure --task-id-prefix ABC\`.`;
}

export interface WorkspaceEntry extends WorkspaceIdentity {
  readonly state: "present" | "missing" | "invalid";
}

export interface WorkspaceInitializationInput {
  readonly name?: string;
  readonly taskIdPrefix?: string;
  readonly agentSkillSource?: AgentSkillSource;
  /** QCLI-330. `initializeWorkspace` and `reconfigureWorkspace` supply the
   * canonical default when this is absent; see each for exactly when. */
  readonly taskVocabulary?: TaskVocabulary;
}

/** OTSK-601: the path `init` writes. The new layout (DEC-305 (11)); a
 * workspace already carrying the legacy file is still "initialized", which is
 * what {@link configuredWorkspacePaths} answers. */
export const workspaceConfigurationPath = `${INITIALIZATION_DATA_DIRECTORY}/workspace.toml`;

/** Every layout's workspace-config path, newest first. Callers that only need
 * "is this workspace initialized?" must accept the legacy file too: a
 * legacy-only workspace is initialized and reads still work (DEC-317 Q3). */
export function configuredWorkspacePaths(
  worktreePath: string,
): readonly string[] {
  return DATA_DIRECTORIES.map((directory) =>
    join(worktreePath, directory, "workspace.toml"),
  );
}

async function hasConfiguration(
  port: WorkspacePort,
  worktreePath: string,
): Promise<boolean> {
  for (const candidate of configuredWorkspacePaths(worktreePath))
    if (await port.exists(candidate)) return true;
  return false;
}

/** OTSK-661 / DEC-317 (a14): a `.quest/` directory with no workspace.toml is
 * still `legacy`, because `.quest/` exists. Every refusal in that state names
 * `opum tasks migrate` and never `quest init`: an init would write
 * `.opum/tasks/workspace.toml` beside `.quest/` and manufacture the `both`
 * state every write refuses. `both` with no config anywhere is the same
 * directory fact (migrate then names the reconciliation). */
async function hasLegacyDirectory(
  port: WorkspacePort,
  worktreePath: string,
): Promise<boolean> {
  const kind = await port.dataDirectoryKind(worktreePath);
  return kind === "legacy" || kind === "both";
}

/** Escapes exactly the two TOML basic-string metacharacters; the values
 * Quest writes here are short operator-declared names, never raw input from
 * an external boundary. */
function tomlStringLiteral(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function serializeConfiguration(input: WorkspaceInitializationInput): string {
  const lines = ["schemaVersion = 1"];
  if (input.name) lines.push(`name = ${tomlStringLiteral(input.name)}`);
  if (input.taskIdPrefix)
    lines.push(`taskIdPrefix = ${tomlStringLiteral(input.taskIdPrefix)}`);
  if (input.agentSkillSource)
    lines.push(
      "",
      "[agents]",
      `skill_source = ${tomlStringLiteral(input.agentSkillSource)}`,
    );
  const vocabulary = input.taskVocabulary;
  if (vocabulary?.types !== undefined || vocabulary?.priorities !== undefined) {
    lines.push("", "[tasks]");
    if (vocabulary.types !== undefined)
      lines.push(`types = ${tomlStringArray(vocabulary.types)}`);
    if (vocabulary.priorities !== undefined)
      lines.push(`priorities = ${tomlStringArray(vocabulary.priorities)}`);
  }
  return `${lines.join("\n")}\n`;
}

function tomlStringArray(values: readonly string[]): string {
  return `[${values.map(tomlStringLiteral).join(", ")}]`;
}

/** Validates an operator-supplied relative Quest path before any write. */
export function assertSafeWorkspaceRelativePath(path: string): void {
  if (
    !path ||
    path.includes("\0") ||
    path.startsWith("/") ||
    path.startsWith("\\")
  ) {
    throw new WorkspaceError("unsafe_path", "Workspace path is not safe.");
  }
  const pieces = path.split(/[\\/]/u);
  if (pieces.some((piece) => !piece || piece === "." || piece === "..")) {
    throw new WorkspaceError("unsafe_path", "Workspace path is not safe.");
  }
  const keys = pieces.map((piece) =>
    piece.normalize("NFC").toLocaleLowerCase("en-US"),
  );
  if (new Set(keys).size !== keys.length) {
    throw new WorkspaceError(
      "unsafe_path",
      "Workspace path has a case collision.",
    );
  }
}

/** Creates precisely the declared authored configuration in a non-bare worktree. */
export async function initializeWorkspace(
  port: WorkspacePort,
  path: string,
  input: WorkspaceInitializationInput = {},
): Promise<WorkspaceIdentity> {
  assertSafeWorkspaceRelativePath(workspaceConfigurationPath);
  const identity = await port.inspect(path);
  const configured = await hasConfiguration(port, identity.worktreePath);
  // OTSK-661: a legacy `.quest/` directory is already the legacy layout even
  // with no workspace.toml, and init must not write `.opum/tasks/` beside it.
  if (!configured && (await hasLegacyDirectory(port, identity.worktreePath)))
    throw new WorkspaceError("not_initialized", LEGACY_UNCONFIGURED_MESSAGE);
  // A directory can hold real task records with no workspace.toml -- e.g.
  // something removed only the config file, or a caller is re-running init
  // against a directory `rm -rf .quest && quest init` already emptied of
  // config but not (yet) of content (QCLI-161). Absent config is not the
  // same fact as "nothing here": refuse rather than silently treat it as a
  // fresh workspace and orphan whatever is already on disk.
  if (!configured && (await port.hasOwnedContent(identity.worktreePath)))
    throw new WorkspaceError(
      "stray_content",
      "This directory holds Quest task records but no workspace.toml. Refusing to treat it as a fresh workspace.",
    );
  // QCLI-330: a fresh workspace starts on the canonical vocabulary.
  await port.writeInitialization(
    identity.worktreePath,
    serializeConfiguration({
      ...input,
      taskVocabulary: input.taskVocabulary ?? defaultTaskVocabulary,
    }),
  );
  return identity;
}

/**
 * Updates an existing workspace's declared name/taskIdPrefix without
 * deleting and recreating .quest/ -- the supported alternative to the
 * `rm -rf .quest && quest init` workaround that emptied opum-agent's
 * workspace of 26 tracked task records (QCLI-161). Fields not given keep
 * their current value. Also the recovery path for a workspace.toml that
 * went missing while its task records survived: it adopts them under the
 * newly declared configuration instead of requiring `quest init` to refuse.
 * A directory with neither existing config nor any owned content has
 * nothing to reconfigure -- that is what plain `quest init` is for.
 */
export async function reconfigureWorkspace(
  port: WorkspacePort,
  path: string,
  input: WorkspaceInitializationInput,
): Promise<WorkspaceIdentity> {
  assertSafeWorkspaceRelativePath(workspaceConfigurationPath);
  const identity = await port.inspect(path);
  const configured = await hasConfiguration(port, identity.worktreePath);
  // OTSK-661: reconfigure must not adopt a legacy `.quest/` workspace by
  // writing `.opum/tasks/workspace.toml` beside it -- that is the `both` state.
  if (!configured && (await hasLegacyDirectory(port, identity.worktreePath)))
    throw new WorkspaceError("not_initialized", LEGACY_UNCONFIGURED_MESSAGE);
  if (!configured && !(await port.hasOwnedContent(identity.worktreePath)))
    throw new WorkspaceError(
      "not_initialized",
      "Workspace is not initialized. Run `opum-tasks init` (or `opum tasks init`, or `quest init`), without --reconfigure, from a Git worktree.",
    );
  // OTSK-741: the project's minimum version, before the newer mark.
  await assertMinimumVersion(port, identity.worktreePath);
  // OTSK-740: a configuration of a newer version is not changed. The mark
  // blocks nothing else.
  assertNoneNewer((await port.newerMarks?.(identity.worktreePath)) ?? []);
  const current = configured
    ? await port.readConfiguration(identity.worktreePath)
    : ({ schemaVersion: 1 } as const);
  // QCLI-330: re-running init ADDS the canonical default to a workspace
  // that configures neither field, and never touches one that configures
  // either: a workspace that declared only `types` left `priorities` open
  // on purpose, and filling it in would overrule that.
  const next: WorkspaceInitializationInput = {
    name: input.name ?? current.name,
    taskIdPrefix: input.taskIdPrefix ?? current.taskIdPrefix,
    agentSkillSource: input.agentSkillSource ?? current.agentSkillSource,
    taskVocabulary:
      input.taskVocabulary ?? current.taskVocabulary ?? defaultTaskVocabulary,
  };
  // OTSK-739: an existing file is changed line by line, so only the settings
  // asked for are passed on. A bare reconfigure of a configured workspace
  // asks for none and writes nothing. `next` is the content for a workspace
  // with no file.
  await port.updateConfiguration(
    identity.worktreePath,
    {
      name: input.name,
      taskIdPrefix: input.taskIdPrefix,
      agentSkillSource: input.agentSkillSource,
      taskVocabulary:
        input.taskVocabulary ??
        (current.taskVocabulary ? undefined : defaultTaskVocabulary),
    },
    serializeConfiguration(next),
  );
  return identity;
}

/** Resolves a command's initialized worktree without creating tracker state. */
export async function resolveInitializedWorkspace(
  port: WorkspacePort,
  path: string,
): Promise<WorkspaceIdentity> {
  const identity = await port.inspect(path);
  if (!(await hasConfiguration(port, identity.worktreePath))) {
    // OTSK-661 / DEC-317 (a14): a legacy `.quest/` directory with no
    // workspace.toml is refused as legacy, naming migrate -- never init.
    throw new WorkspaceError(
      "not_initialized",
      (await hasLegacyDirectory(port, identity.worktreePath))
        ? LEGACY_UNCONFIGURED_MESSAGE
        : "Workspace is not initialized. Run `opum-tasks init` (or `opum tasks init`, or `quest init`) from a Git worktree.",
    );
  }
  return identity;
}

/** Reads the initialized workspace's declared configuration. name and
 * taskIdPrefix are absent for every workspace initialized before they
 * existed; callers apply their own default. */
export async function resolveWorkspaceConfiguration(
  port: WorkspacePort,
  path: string,
): Promise<WorkspaceConfiguration> {
  const identity = await resolveInitializedWorkspace(port, path);
  return port.readConfiguration(identity.worktreePath);
}

/** Explicit local enrollment.  A common Git directory may have many worktrees. */
export async function enrollWorkspace(
  port: WorkspacePort,
  registryPath: string,
  path: string,
): Promise<WorkspaceIdentity> {
  const identity = await port.inspect(path);
  const current = await port.readRegistry(registryPath);
  const normalized = identity.worktreePath
    .normalize("NFC")
    .toLocaleLowerCase("en-US");
  if (
    current.some(
      (entry) =>
        entry.worktreePath.normalize("NFC").toLocaleLowerCase("en-US") ===
        normalized,
    )
  ) {
    throw new WorkspaceError(
      "registry_conflict",
      "This worktree is already enrolled.",
    );
  }
  await port.writeRegistry(registryPath, [...current, identity]);
  return identity;
}

/** Read-only: preserves enrollment order and reports missing entries without repairing them. */
export async function discoverWorkspaces(
  port: WorkspacePort,
  registryPath: string,
): Promise<readonly WorkspaceEntry[]> {
  const entries = await port.readRegistry(registryPath);
  const result: WorkspaceEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = entry.worktreePath.normalize("NFC").toLocaleLowerCase("en-US");
    if (seen.has(key)) continue;
    seen.add(key);
    if (!(await port.exists(entry.worktreePath))) {
      result.push({ ...entry, state: "missing" });
      continue;
    }
    try {
      const observed = await port.inspect(entry.worktreePath);
      result.push({ ...observed, state: "present" });
    } catch {
      result.push({ ...entry, state: "invalid" });
    }
  }
  return result;
}

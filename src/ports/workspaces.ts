import type { DataDirectoryKind } from "../domain/data-directory.ts";
import type { MinimumSetting, TomlCause } from "../domain/minimum-version.ts";
import type { RecordProblem } from "../domain/records.ts";
import type { TaskVocabulary } from "../domain/tasks/vocabulary.ts";

/** Stable identity for a checkout. `commonDirectory` identifies the clone;
 * `worktreePath` identifies this particular worktree inside that clone. */
export interface WorkspaceIdentity {
  readonly commonDirectory: string;
  readonly worktreePath: string;
}

export type WorkspaceFailure =
  | "not_git_worktree"
  | "not_initialized"
  | "bare_repository"
  | "unsafe_path"
  | "already_initialized"
  | "stray_content"
  | "registry_conflict"
  | "registry_invalid"
  | "invalid_configuration"
  /**
   * QCLI-330: a `[tasks]` table that cannot be read. Kept distinct from
   * `invalid_configuration` so the CLI can carry it instead of throwing:
   * write paths refuse with it, reads carry on (see TaskVocabularyContext).
   */
  | "invalid_task_vocabulary";

export class WorkspaceError extends Error {
  constructor(
    readonly code: WorkspaceFailure,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

/** Where the quest Claude Code skill for this workspace comes from: "repo"
 * (default) generates the quest skill into this repository
 * (.agents/skills/tasks/SKILL.md for codex and antigravity,
 * .claude/skills/tasks/SKILL.md for claude);
 * "plugin" declares it ships instead from the opum-tasks Claude Code plugin,
 * so quest agents stops writing or proposing the per-repo copy; "none"
 * declares this workspace has no quest skill file at all and none is
 * provided from anywhere.
 *
 * "plugin" and "none" agree on every file operation and differ only in what
 * they assert. That distinction is the whole point of "none" (QCLI-309): a
 * workspace that does not use Claude Code had to declare "plugin" to stop a
 * Claude-provider file being written, which asserts a plugin ships the skill
 * -- something a Codex-only or Antigravity-only consumer does not have. An
 * opt-out should not require declaring something false. */
export type AgentSkillSource = "repo" | "plugin" | "none";

/** Optional operator-declared identity stored alongside schemaVersion.
 * All three fields are absent on every workspace initialized before they
 * existed. agentSkillSource is stored as an `[agents]` TOML table
 * (`skill_source = "..."`) so an older Quest reading this file simply does
 * not recognize the table and ignores it, rather than erroring. */
export interface WorkspaceConfiguration {
  readonly schemaVersion: 1;
  readonly name?: string;
  readonly taskIdPrefix?: string;
  readonly agentSkillSource?: AgentSkillSource;
  /** QCLI-330: the `[tasks]` table's `types`/`priorities`. Absent, or a
   * field absent within it, means that field is open. Stored as a TOML
   * table for the same reason `[agents]` is: an older Quest ignores it. */
  readonly taskVocabulary?: TaskVocabulary;
}

/** The settings one reconfigure sets. An absent one is left as it is. */
export interface WorkspaceSettings {
  readonly name?: string;
  readonly taskIdPrefix?: string;
  readonly agentSkillSource?: AgentSkillSource;
  readonly taskVocabulary?: TaskVocabulary;
}

export interface WorkspacePort {
  inspect(path: string): Promise<WorkspaceIdentity>;
  writeInitialization(path: string, content: string): Promise<void>;
  /** Reconfigures an existing workspace (or adopts one whose config file alone
   * was removed while its task records survived). Without a file, `whole` is
   * written. With one, only the lines of `settings` change (OTSK-739); a change
   * that would alter anything else throws `invalid_configuration` and writes
   * nothing. */
  updateConfiguration(
    path: string,
    settings: WorkspaceSettings,
    whole: string,
  ): Promise<void>;
  readConfiguration(path: string): Promise<WorkspaceConfiguration>;
  /** OTSK-740: `workspace.toml`'s newer version mark, if it has one. */
  newerMarks?(path: string): Promise<readonly RecordProblem[]>;
  /** OTSK-741: `[format] minimum` of the `workspace.toml` in use; nothing when
   * it sets none. */
  formatMinimum?(path: string): Promise<MinimumSetting | undefined>;
  /** OTSK-745: settings of the `workspace.toml` in use, as written. */
  writtenSettings?(path: string): Promise<
    | {
        readonly file: string;
        readonly taskIdPrefix?: unknown;
        readonly skillSource?: unknown;
      }
    | undefined
  >;
  /** OTSK-741: the `workspace.toml` in use, when its settings can't be read and
   * nothing in it stops a write: it can't be opened, or it isn't TOML and seems
   * to set no minimum. */
  unreadConfiguration?(path: string): Promise<
    | {
        readonly file: string;
        readonly cause: "unopened" | TomlCause;
      }
    | undefined
  >;
  /** True if the worktree holds any Quest-owned task/planning record, config
   * file aside -- used to tell a genuinely fresh directory apart from one
   * where only workspace.toml went missing. */
  hasOwnedContent(path: string): Promise<boolean>;
  readRegistry(registryPath: string): Promise<readonly WorkspaceIdentity[]>;
  writeRegistry(
    registryPath: string,
    entries: readonly WorkspaceIdentity[],
  ): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** OTSK-661: the data-directory classification by directory presence (DEC-317
   * Q3 / a14) -- `.quest/` alone is `legacy`, `.opum/tasks/` alone `new`, both
   * or neither the same. Read through the port so the application layer can
   * tell a legacy `.quest/` directory from an uninitialised workspace when no
   * workspace.toml exists; the classification itself is unchanged. */
  dataDirectoryKind(path: string): Promise<DataDirectoryKind>;
}

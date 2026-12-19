/**
 * OTSK-600 / DEC-305 (11) / DEC-317 Q3 and (a6) Q4: where a workspace's tracker
 * records live.
 *
 * The module's data directory is `.opum/tasks/`; the directory the product had
 * before the rename is `.quest/`. A workspace can hold either, both or neither,
 * and the rest of the module needs one answer to "which one is it":
 *
 *   - `new`:    only `.opum/tasks/` -- the migrated layout.
 *   - `legacy`: only `.quest/` -- not yet migrated. Reads keep working
 *               ((a6) Q4 (i)); a write refuses with the drift line below.
 *   - `both`:   the legacy directory reappeared beside the new one (DEC-317
 *               (a9)). Reads take the new directory and print one stderr line
 *               naming both; an ordinary write refuses, exit 6 `drift`, naming
 *               both paths; `opum tasks migrate` refuses with exit 5 (Q3).
 *   - `none`:   neither -- an uninitialised workspace.
 *
 * Pure on purpose: the filesystem probe lives in the adapter, so the policy is
 * testable without a directory.
 */
export const NEW_DATA_DIRECTORY = ".opum/tasks";
export const LEGACY_DATA_DIRECTORY = ".quest";

export type DataDirectoryKind = "new" | "legacy" | "both" | "none";

export function classifyDataDirectory(presence: {
  readonly hasNew: boolean;
  readonly hasLegacy: boolean;
}): DataDirectoryKind {
  if (presence.hasNew) return presence.hasLegacy ? "both" : "new";
  return presence.hasLegacy ? "legacy" : "none";
}

/** The directory a command uses for a classification (a write on `both`
 * refuses). `legacy` resolves to the legacy directory so a not-yet-migrated
 * workspace keeps reading its records. `none` resolves to the NEW directory:
 * OTSK-601's writers now create the new layout, so the very first write to an
 * uninitialised workspace starts it correctly rather than creating `.quest`
 * and then tripping the legacy-only write refusal on the next command. */
export function activeDataDirectory(kind: DataDirectoryKind): string {
  return kind === "legacy" ? LEGACY_DATA_DIRECTORY : NEW_DATA_DIRECTORY;
}

/** Declared data directories, newest first, for callers that must inspect both
 * without a resolved classification (a ref tree, a workspace-config lookup).
 * The order is the preference {@link activeDataDirectory} applies. */
export const DATA_DIRECTORIES = [NEW_DATA_DIRECTORY, LEGACY_DATA_DIRECTORY];

/** The directory `init` creates on a workspace that has neither: the new
 * layout (DEC-305 (11)). */
export const INITIALIZATION_DATA_DIRECTORY = NEW_DATA_DIRECTORY;

/** The one line a write command prints on a legacy-only directory, naming the
 * one command to run (DEC-317 Q3). Exit 6, error_type `drift`.
 * DEC-317 Ruling 8, correcting (a40)'s example: all three spellings are named
 * -- `opum-tasks migrate` (the only bin on a plain `@opum-ai/tasks` install),
 * `opum tasks migrate` (the Opum Core dispatcher) and `quest migrate` (the
 * alias package) -- so the hint names a command that works on every install
 * path. */
export const LEGACY_ONLY_WRITE_MESSAGE =
  "This workspace still uses the legacy .quest/ directory, and this command writes. Run `opum-tasks migrate` (or `opum tasks migrate`, or `quest migrate`) to move it to .opum/tasks/.";

/** OTSK-661 / DEC-317 (a14): the refusal for a workspace that carries the
 * legacy `.quest/` directory but no `workspace.toml` in either layout. The
 * classification stays `legacy` -- `.quest/` exists -- and the hint names
 * `opum tasks migrate`, never `quest init`: an init would write
 * `.opum/tasks/workspace.toml` beside `.quest/` and manufacture the `both`
 * state every write refuses, so following the old hint broke the repository.
 * The one text every output path prints in this state.
 * DEC-317 Ruling 8, correcting (a40)'s example: it names `opum-tasks migrate`,
 * `opum tasks migrate` and `quest migrate`, so the hint works on every install
 * path (the plain package, the dispatcher or the alias). */
export const LEGACY_UNCONFIGURED_MESSAGE =
  "This workspace has a legacy .quest/ directory but no workspace.toml. Run `opum-tasks migrate` (or `opum tasks migrate`, or `quest migrate`) to move it to .opum/tasks/.";

/** DEC-317 (a9): an ordinary write when both directories exist. Exit 6, error_type
 * `drift` -- not exit 5, because no retry resolves this state. */
export const BOTH_PRESENT_WRITE_MESSAGE =
  "Both the legacy .quest/ directory and the new .opum/tasks/ directory exist, so this command writes nothing. Reconcile the two into .opum/tasks/ by hand; migrate and any write will not run until only .opum/tasks/ remains.";

/** DEC-317 (a9): what a read prints on stderr (never stdout) when both exist. */
export const BOTH_PRESENT_READ_NOTICE =
  "Warning: both the legacy .quest/ directory and the new .opum/tasks/ directory exist; reading .opum/tasks/. Reconcile the two by hand.";

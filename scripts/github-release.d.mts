// Types for the GitHub Release step (QCLI-398). The implementation is plain
// ESM so it runs with node, in the terminal an operator promotes from.

export const RELEASE_REPOSITORY: "github.com/opum-ai/opum-tasks";

export function changelogSection(
  changelog: string,
  version: string,
): { heading: string; body: string } | null;

/** Every non-fenced `## <version>` heading line, in file order (OTSK-514). */
export function changelogVersionHeadings(
  changelog: string,
  version: string,
): string[];

/**
 * The one OTSK-770 comment rule: LF lines with every line inside an HTML
 * comment block blanked, so surviving lines keep their indices.
 */
export function blankCommentLines(lines: readonly string[]): string[];

export function releaseTitle(version: string, heading?: string): string;

/** QCLI-410: the recorded reason a legacy release's stored body is kept, or undefined. */
export function recordedLegacyReason(version: string): string | undefined;

/** QCLI-410: every version in the recorded table, ascending. */
export function recordedLegacyVersions(): string[];

export type ExecFile = (
  file: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr?: string }>;

export interface ReleaseOutcome {
  readonly ok: boolean;
  readonly action:
    | "created"
    | "exists"
    | "marked-latest"
    | "would-create"
    | "would-mark-latest"
    // QCLI-410: the release exists and its stored body differs from the
    // tagged section by a recorded decision -- reported with its reason,
    // never repaired and never marked latest.
    | "recorded-exception"
    // OTSK-771: every failure names the step that failed, so the repair
    // hint can name the command for that step.
    | "read-failed"
    | "not-published"
    | "notes-differ"
    | "mark-failed"
    | "create-failed";
  readonly detail: string;
}

export function ensureGitHubRelease(options: {
  version: string;
  notes: string;
  title?: string;
  latest?: boolean;
  dryRun?: boolean;
  execFile?: ExecFile;
}): Promise<ReleaseOutcome>;

/** QCLI-515: a descendant of the tag commit, CHANGELOG.md plus .quest/ only (DEC-204 (3a)), that notes may be read from. */
export function notesCommitFrom(
  sha: string,
  tagCommit: string,
  options?: { execFile?: ExecFile },
): Promise<
  | { ok: true; commit: string; tagCommit: string }
  | { ok: false; detail: string }
>;

export function changelogAt(
  commit: string,
  options?: { execFile?: ExecFile },
): Promise<{ text: string | null; commit: string; error: string | null }>;

export function releaseNotesFor(
  version: string,
  options?: { commit: string; execFile?: ExecFile },
): Promise<
  | { ok: true; notes: string; title: string; heading: string }
  | { ok: false; detail: string }
>;

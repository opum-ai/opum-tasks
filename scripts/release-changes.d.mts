// Types for the OTSK-770 release changes list gate: changes/<version>.json
// lists every task whose change touches src/ since the previous release,
// each with its changelog line or a reason why it is not for users. The
// implementation is plain ESM so the gate and the local publisher both run
// it without a build step.

/** The task ids a commit subject carries, once each. */
export function taskIds(subject: string): string[];

export type ReleaseChangesRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly missing?: boolean; readonly error?: string };

export type ReleaseCommitsRead =
  | {
      readonly ok: true;
      readonly commits: readonly {
        readonly hash: string;
        readonly subject: string;
      }[];
    }
  | { readonly ok: false; readonly error: string };

export type ReleaseChangesVerdict =
  | {
      readonly ok: true;
      readonly problem: null;
      readonly message: string;
      readonly previous: { readonly tag: string; readonly version: string };
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly problem: string;
      readonly message: null;
      readonly previous: {
        readonly tag: string;
        readonly version: string;
      } | null;
      readonly warnings: readonly string[];
    };

import type {
  ChangelogRead,
  ReleaseTagRead,
} from "./publish-release.d.mts";

export function checkReleaseChanges(facts: {
  version: string;
  commit: string;
  tagsRead: ReleaseTagRead | null | undefined;
  changesRead: ReleaseChangesRead | null | undefined;
  commitsRead: ReleaseCommitsRead | null | undefined;
  changelogRead: ChangelogRead | null | undefined;
  previous?: { readonly tag: string; readonly version: string } | null;
  skippedTags?: readonly { readonly tag: string; readonly reason: string }[];
}): ReleaseChangesVerdict;

type Run = (
  command: string,
  args: readonly string[],
  options?: object,
) => Promise<{ stdout: string; stderr?: string }>;

export function readReleaseChangesFile(
  version: string,
  commit: string,
  options?: { execFile?: Run; cwd?: string },
): Promise<ReleaseChangesRead>;

export function readReleaseCommits(
  previousTag: string,
  commit: string,
  options?: { execFile?: Run; cwd?: string },
): Promise<ReleaseCommitsRead>;

export function requireReleaseChanges(options?: {
  version: string;
  commit: string;
  cwd?: string;
  readTags?: () => Promise<ReleaseTagRead>;
  readChangelog?: () => Promise<ChangelogRead>;
  readChanges?: () => Promise<ReleaseChangesRead>;
  readCommits?: (
    previous: { readonly tag: string; readonly version: string },
  ) => Promise<ReleaseCommitsRead>;
  readTagCommit?: (
    tag: string,
  ) => Promise<{ readonly ok: true; readonly commit: string } | { readonly ok: false; readonly error: string }>;
  readChangesAt?: (version: string, commit: string) => Promise<ReleaseChangesRead>;
  readChangelogAtCommit?: (commit: string) => Promise<ChangelogRead>;
  readCommitsFrom?: (
    previousTag: string,
    commit: string,
  ) => Promise<ReleaseCommitsRead>;
}): Promise<ReleaseChangesVerdict>;

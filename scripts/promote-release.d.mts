// Types for the `latest` promotion step (QCLI-385). The implementation is
// plain ESM so it runs with node, in the terminal an operator publishes from.

export const PROMOTE_TAG: "latest";
export const RECORD_KIND: "quest.promotion-record.v1";
export const RELEASE_PACKAGES: readonly string[];

/** QCLI-399: the one non-staging publish, the final X launcher onto latest. */
export function launcherPublishArgs(
  tarball: string,
  options?: { otp?: string },
): string[];

export type DistTags = Readonly<Record<string, string>>;
export type ReadTags = (name: string) => Promise<DistTags>;
export type SetTag = (name: string, version: string, tag: string) => Promise<unknown>;

export interface PromotionRecord {
  readonly schemaVersion: 1;
  readonly kind: "quest.promotion-record.v1";
  readonly version: string;
  readonly recordedAt: string;
  readonly packages: readonly { readonly name: string; readonly priorLatest: string }[];
}

export function readDistTags(
  name: string,
  options?: { fetchFn?: typeof fetch },
): Promise<DistTags>;

export function planPromotion(options: {
  version: string;
  launcherVersion?: string;
  /** OTSK-684 N1 / DEC-317 (a17): check release-candidate only for the six platforms and use launcherVersion X. */
  storedCandidate?: boolean;
  packages?: readonly string[];
  readTags?: ReadTags;
  now?: () => Date;
  resuming?: boolean;
}): Promise<
  | { ok: true; record: PromotionRecord }
  | { ok: false; problems: string[] }
>;

export function validateRecord(
  record: unknown,
  options?: { version?: string; packages?: readonly string[] },
): { ok: boolean; problems: string[] };

/** Orders two plain X.Y.Z versions exactly: negative, zero or positive. */
export function compareReleaseVersions(a: string, b: string): number;

export function checkRollbackState(options: {
  record: PromotionRecord;
  readTags?: ReadTags;
}): Promise<{ ok: boolean; problems: string[] }>;

export function promote(options: {
  record: PromotionRecord;
  setTag: SetTag;
  publishLauncher?: () => Promise<string>;
  /** OTSK-594: the alias's fresh publish of X; required when the record names it. */
  publishAlias?: () => Promise<string>;
  /** OTSK-594: the module at X resolves for a consumer; required with the alias. */
  gateModule?: () => Promise<{ ok: boolean; missing?: readonly string[] }>;
  log?: (line: string) => void;
}): Promise<
  | { ok: true; moved: string[] }
  | {
      ok: false;
      moved: string[];
      failed: string;
      restored: { ok: boolean; failed: string[] };
    }
>;

export function rollback(options: {
  record: PromotionRecord;
  setTag: SetTag;
  log?: (line: string) => void;
}): Promise<{ ok: boolean; failed: string[] }>;

type Checked = { ok: boolean; problems: string[] };
type Held = { ok: boolean; expected: string; actual: string | null };

export function downloadServedTarball(
  spec: string,
  into: string,
  options?: {
    execFile?: (
      command: string,
      args: readonly string[],
      options?: Record<string, unknown>,
    ) => Promise<{ stdout: string; stderr?: string }>;
  },
): Promise<string>;

export function checkServedLauncher(options: {
  version: string;
  launcherVersion: string;
  qualifiedRc: string;
  finalTarball: string;
  name?: string;
  download?: (spec: string, into: string) => Promise<string>;
  checkEquivalence?: (options: {
    rcTarball: string;
    finalTarball: string;
    rcVersion: string;
    version: string;
    role?: "alias";
  }) => Promise<Checked>;
}): Promise<Checked>;

export function checkFinalLauncherSlot(options: {
  version: string;
  finalTarball: string;
  name?: string;
  alreadyPublished?: (name: string, version: string) => Promise<boolean>;
  holds?: (name: string, version: string, tarball: string) => Promise<Held>;
}): Promise<"absent" | "qualified">;

export function publishFinalLauncher(options: {
  version: string;
  finalTarball: string;
  recheck: () => Promise<Checked>;
  publish: (tarball: string) => Promise<unknown>;
  setTag: SetTag;
  name?: string;
  alreadyPublished?: (name: string, version: string) => Promise<boolean>;
  holds?: (name: string, version: string, tarball: string) => Promise<Held>;
}): Promise<string>;

export const README_RECHECK: string;

export function readBackReadme(options?: {
  execFile?: (
    command: string,
    args: readonly string[],
  ) => Promise<{ stdout: string; stderr?: string }>;
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ bytes: number | null; attempts: number; error?: string }>;

export function verifyFinalLauncher(options: {
  version: string;
  finalTarball: string;
  name?: string;
  holds?: (name: string, version: string, tarball: string) => Promise<Held>;
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<Checked>;

export function verifyTags(options: {
  expected: Readonly<Record<string, string>>;
  readTags?: ReadTags;
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ ok: boolean; attempts: number; wrong: string[] }>;

/** OTSK-465: the bounded read-back window, named in the WARNING text. */
export const READ_BACK_ATTEMPTS: number;
export const READ_BACK_DELAY_MS: number;

/** OTSK-465: how long to allow for npm's read lag after that window, before re-running the promote; named in the WARNING text. */
export const RERUN_WAIT_MINUTES: number;

/** OTSK-465 / QCLI-465: the manual dist-tag re-measure the WARNING prints. */
export function tagsRecheck(version: string): string;

/** OTSK-465 / QCLI-465: the warning printed when the dist-tag read-back lags. */
export function tagReadBackWarning(
  version: string,
  check: { ok: boolean; attempts: number; wrong: string[] },
): string;

/** OTSK-465: the Promoted summary, truthful about an unsettled read-back. */
export function promotedSummary(options: {
  record: PromotionRecord;
  final: { filename: string };
  aliasFinal: { filename: string };
  check: { ok: boolean; attempts: number; wrong: string[] };
  recordPath: string;
}): string;

/** OTSK-465 / B1: post-cut wording, truthful about an unsettled read-back. */
export function postCutWording(check: { ok: boolean }): {
  cutLead: string;
  readmeLead: string;
};

/** OTSK-465 ruling 2026-12-20: the single-line ::warning:: annotation. */
export function distTagWarningAnnotation(
  version: string,
  check: { ok: boolean; attempts: number; wrong: string[] },
): string;

/**
 * OTSK-465 ruling 2026-12-20: write settled=true/false to $GITHUB_OUTPUT when
 * set and emit the warning annotation when unsettled; returns the value.
 */
export function recordDistTagSettlement(
  version: string,
  check: { ok: boolean; attempts: number; wrong: string[] },
  options?: {
    env?: Record<string, string | undefined>;
    append?: (path: string, data: string) => void;
    log?: (line: string) => void;
    warn?: (line: string) => void;
  },
): "true" | "false";

/** OTSK-465: the closing line at the very end of a run whose read-back never settled. */
export function unsettledClosingLine(): string;

/**
 * OTSK-771: what to tell the operator when the GitHub Release did not cut.
 * The hint names the command for the step that failed (`action`).
 */
export function repairHint(
  version: string,
  action: string,
  options?: {
    /** QCLI-515: the descendant commit the notes were read from; absent means the repair-tool route. */
    notesFrom?: string;
    /** The file main() saved the notes to; absent means the save failed. */
    notesFile?: string;
    /** Why the notes file could not be saved. */
    notesWriteError?: string;
    /** The title the release step uses (releaseTitle), for the hand-cut command. */
    title?: string;
    /** The changelog section heading, for the save-failed words. */
    heading?: string;
  },
): string;

/** OTSK-771: save the notes beside the record for the hand-cut hint, never over a file with other content. */
export function writeNotesBesideRecord(
  recordPath: string,
  notes: string,
  options?: {
    readFileFn?: (path: string, encoding: string) => Promise<string>;
    writeFileFn?: (
      path: string,
      data: string,
      options?: { flag: string },
    ) => Promise<void>;
  },
): Promise<{ ok: true; path: string } | { ok: false; error: string }>;

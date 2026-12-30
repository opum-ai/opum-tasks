// Types for the local, interactive release publish tooling (QCLI-135,
// extended by QCLI-285). The implementation is plain ESM so it can run with
// node, without a Bun toolchain or a build step, in the same terminal an
// operator runs `npm login` in.

export interface TokenShape {
  readonly length: number;
  readonly prefix: "npm_" | "OTHER";
  readonly hasWhitespace: boolean;
}

export function tokenShape(token: string): TokenShape;
export function isValidGranularTokenShape(shape: TokenShape): boolean;

/**
 * What a Keychain read established (QCLI-349). `absent` and `locked` have
 * opposite remedies -- create a token, versus unlock the Keychain -- so they
 * are never folded together. Only a `found` read carries the value.
 */
export type KeychainState =
  | { readonly state: "found" }
  | { readonly state: "absent" }
  | { readonly state: "locked"; readonly exitCode: number }
  | { readonly state: "unreadable"; readonly reason: string };

export type KeychainRead =
  | { readonly state: "found"; readonly token: string }
  | Exclude<KeychainState, { state: "found" }>;

export function findKeychainToken(
  service: string,
  execFileFn: (
    file: string,
    args: readonly string[],
  ) => Promise<{ stdout: string }>,
): Promise<KeychainRead>;
export function classifyKeychainFailure(
  error: { code?: number | string } | null | undefined,
): Exclude<KeychainState, { state: "found" }>;
export function describeKeychainState(
  keychain: KeychainState,
  keychainService?: string,
): string;

export interface ResolvedToken {
  readonly token: string | null;
  readonly source: string | null;
  readonly keychain: KeychainState;
}

export function resolveToken(options?: {
  env?: Record<string, string | undefined>;
  keychainService?: string;
  findKeychainPassword?: (service: string) => Promise<KeychainRead>;
}): Promise<ResolvedToken>;

/** False only on npm's E404; any other failed read throws rather than reading as absent. */
export function isPublished(
  pkgName: string,
  version: string,
  options?: {
    execFile?: (
      command: string,
      args: readonly string[],
    ) => Promise<{ stdout: string; stderr: string }>;
  },
): Promise<boolean>;

// QCLI-299: the wrapper publish is gated on a consumer-side read of every
// platform package, so the sequence and its failure reporting are exported
// with every side effect injectable.

import type {
  PublishErrorState,
  VersionClassification,
} from "./qualification/registry-visibility.d.mts";

export interface PublishTarget {
  readonly name: string;
  readonly cwd: string;
}

export interface GateResult {
  readonly ok: boolean;
  readonly timedOut?: boolean;
  readonly attempts?: number;
  readonly missing?: readonly string[];
}

export interface PublishOutcome {
  readonly ok: boolean;
  /** "module": the alias was held back because the module did not resolve. */
  readonly stage?: "module";
  readonly wrapperPublished: boolean;
  readonly aliasPublished?: boolean;
  readonly visibility: GateResult;
  readonly moduleVisibility?: GateResult;
  readonly platformNames: readonly string[];
}

export function requireAliasStagedWithLauncher(metadata: unknown): string;

export function publishPlatformsThenWrapper(options: {
  platforms: readonly PublishTarget[];
  wrapper: PublishTarget;
  alias?: PublishTarget;
  publish: (target: PublishTarget) => Promise<unknown>;
  alreadyPublished: (name: string) => Promise<boolean>;
  gate: (names: readonly string[], atVersion?: string) => Promise<GateResult>;
  log?: (message: string) => void;
}): Promise<PublishOutcome>;

export function describeUnresolvedPackages(
  names: readonly string[],
  version: string,
  options?: {
    classify?: (
      pkgName: string,
      version: string,
      options?: Record<string, unknown>,
    ) => Promise<VersionClassification>;
  },
): Promise<{ lines: string[]; states: Record<string, string> }>;

/**
 * QCLI-304: everything after the writes. The wrapper is always checked by the
 * plain anonymous read (a `read` in `consumerOptions` is ignored), and the
 * success line prints only when that read resolves it.
 */
export function verifyPublishedRelease(options: {
  version: string;
  receipt: { readonly platforms: readonly { readonly packageName: string }[] };
  receiptPath: string;
  wrapperName: string;
  /** QCLI-399: the launcher's staged X-rc.N; defaults to `version`. */
  wrapperVersion?: string;
  verifyBundle: (
    version: string,
  ) => Promise<{ ok: boolean; problems: readonly string[] }>;
  waitForReceipt?: (
    receipt: never,
    version: string,
  ) => Promise<{
    ok: boolean;
    timedOut?: boolean;
    attempts: number;
    problems: readonly string[];
  }>;
  consumerOptions?: Record<string, unknown>;
  describeUnresolved?: (
    names: readonly string[],
    version: string,
  ) => Promise<{ lines: string[]; states: Record<string, string> }>;
  log?: (message: string) => void;
  logError?: (message: string) => void;
}): Promise<{
  ok: boolean;
  stage: "receipt" | "bundle" | "wrapper" | "verified";
}>;

/** QCLI-350: the success line, naming each object beside its check. */
export function describeVerifiedRelease(options: {
  version: string;
  wrapperName: string;
  wrapperVersion?: string;
  platformCount: number;
  receiptChecks: number;
  wrapperPublishedAt: string | null;
}): string;

export function diagnoseStaged(
  target: PublishTarget,
  options: { publish: (target: PublishTarget) => Promise<unknown> },
): Promise<{
  state: PublishErrorState | "was-absent-now-published";
  detail: string | null;
}>;

// QCLI-366: the opum-cli-e2e qualification gate, with the GitHub reads and
// the receipt gate injectable.

import type { QualificationResult } from "./qualification/e2e-receipt.d.mts";

export function qualifyBundle(options: {
  runId: string | number;
  commit: string;
  version: string;
  into: string;
  gh?: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  gate?: (input: {
    bundleDir: string;
    version: string;
    commit: string;
    releaseRunId: string | number;
  }) => Promise<Partial<QualificationResult> & { ok: boolean; problems: string[] }>;
}): Promise<Partial<QualificationResult> & { ok: boolean; problems: string[] }>;

import type { HeldTarball } from "./qualification/bundle-integrity.d.mts";

export function registryHoldsTarball(
  pkgName: string,
  version: string,
  tarball: string,
  options?: {
    execFile?: (
      command: string,
      args: readonly string[],
    ) => Promise<{ stdout: string; stderr: string }>;
  },
): Promise<HeldTarball>;

// OTSK-514: CHANGELOG.md at the release commit must carry the `## <version>`
// heading, or the tag cannot produce its GitHub Release notes.

export type ChangelogRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: string };

export type ChangelogHeadingVerdict =
  | {
      readonly ok: true;
      readonly problem: null;
      readonly message: string;
      readonly warning: string | null;
    }
  | { readonly ok: false; readonly problem: string };

export function checkChangelogHeading(facts: {
  version: string;
  commit: string;
  changelogRead: ChangelogRead | null | undefined;
}): ChangelogHeadingVerdict;

export function readChangelogAt(
  commit: string,
  options?: {
    execFile?: (
      command: string,
      args: readonly string[],
      options?: Record<string, unknown>,
    ) => Promise<{ stdout: string; stderr?: string }>;
    cwd?: string;
  },
): Promise<ChangelogRead>;

export function requireChangelogHeading(options: {
  version: string;
  commit: string;
  read?: () => Promise<ChangelogRead>;
}): Promise<ChangelogHeadingVerdict>;

// OTSK-286 / ruling B + DEC-343 (6): a release-path check that a reachable
// v<semver> tag exists, CHANGELOG at the commit carries a non-empty Unreleased
// or version section, and CHANGELOG.md did not stay unchanged while a shipped
// path changed since the previous release tag.

export type ReleaseTagRead =
  | { readonly ok: true; readonly tags: readonly string[] }
  | { readonly ok: false; readonly error: string };

export type ReleaseShippedPathsRead =
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly error: string };

export type ReleaseStalenessRead =
  | {
      readonly ok: true;
      readonly shippedCommits: readonly string[];
      readonly changelogChanged: boolean;
    }
  | { readonly ok: false; readonly error: string };

export type ReleaseChangelogBaselineVerdict =
  | {
      readonly ok: true;
      readonly problem: null;
      readonly message: string;
      readonly baseline: { readonly tag: string; readonly version: string };
      readonly previous: { readonly tag: string; readonly version: string } | null;
    }
  | {
      readonly ok: false;
      readonly problem: string;
      readonly message: null;
      readonly baseline: { readonly tag: string; readonly version: string } | null;
      readonly previous: { readonly tag: string; readonly version: string } | null;
    };

export function releaseTagVersion(tag: string): string | null;
export function newestReleaseTag(
  tags: readonly string[],
): { readonly tag: string; readonly version: string } | null;
export function previousReleaseTag(
  tags: readonly string[],
  version: string,
): { readonly tag: string; readonly version: string } | null;
export function readReachableReleaseTags(
  commit: string,
  options?: {
    execFile?: (
      command: string,
      args: readonly string[],
      options?: Record<string, unknown>,
    ) => Promise<{ stdout: string; stderr?: string }>;
    cwd?: string;
  },
): Promise<ReleaseTagRead>;
export function readShippedPaths(
  commit: string,
  options?: {
    execFile?: (
      command: string,
      args: readonly string[],
      options?: Record<string, unknown>,
    ) => Promise<{ stdout: string; stderr?: string }>;
    cwd?: string;
  },
): Promise<ReleaseShippedPathsRead>;
export function readReleaseStaleness(
  baseline: string,
  commit: string,
  options?: {
    execFile?: (
      command: string,
      args: readonly string[],
      options?: Record<string, unknown>,
    ) => Promise<{ stdout: string; stderr?: string }>;
    cwd?: string;
    readShipped?: () => Promise<ReleaseShippedPathsRead>;
  },
): Promise<ReleaseStalenessRead>;
export function checkReleaseChangelogBaseline(facts: {
  version: string;
  commit: string;
  tagsRead: ReleaseTagRead | null | undefined;
  changelogRead: ChangelogRead | null | undefined;
  stalenessRead?: ReleaseStalenessRead | null | undefined;
}): ReleaseChangelogBaselineVerdict;
export function requireReleaseChangelogBaseline(options?: {
  version: string;
  commit: string;
  cwd?: string;
  readTags?: () => Promise<ReleaseTagRead>;
  readChangelog?: () => Promise<ChangelogRead>;
  readStaleness?: (
    baseline: string,
    commit: string,
  ) => Promise<ReleaseStalenessRead>;
}): Promise<ReleaseChangelogBaselineVerdict>;

/** Constitution Article 3 clause 5 (QCLI-385): every publish stages here. */
export const STAGE_TAG: "release-candidate";
export function publishArgs(
  tarball: string,
  options?: { dryRun?: boolean; otp?: string },
): string[];

// Types for the DEC-331 (a7) credential-job scanner.

export const CREDENTIAL_JOB_KEY: string;
export const GUARD_SHA256: string;
export const REGISTRY_PINS: readonly string[];

/** One pinned step: either a `uses` step or a `run` step. */
export interface StepPin {
  uses?: string;
  with?: Record<string, unknown>;
  name?: string;
  if?: string;
  env?: Record<string, unknown>;
  runSha256?: string;
}

export interface JobPin {
  keys: readonly string[];
  runsOn: string;
  needs: string | readonly string[];
  if: string;
  permissions: Record<string, unknown>;
  steps: readonly StepPin[];
}

export const CREDENTIAL_JOB: JobPin & { environment: string };
export const PREFLIGHT_JOB: JobPin;
export const ATTEST_JOB: JobPin & { name: string; outputs: Record<string, string> };
export const STAGE_ALIAS_JOB: JobPin & { environment: string };
export const VERIFY_PREFLIGHT_JOB: JobPin;

/** What differs between two credential jobs; everything else is shared. */
export interface CredentialProfile {
  name: string;
  credentialJobKey: string;
  pins: JobPin & { environment?: string };
  guardSha256: string;
  preflightJobKey: string;
  preflightPins: JobPin;
  outputFeeds: readonly string[];
  /** OTSK-747: the job that may not set continue-on-error, if there is one. */
  planJobKey?: string;
  /**
   * OTSK-727: the publish-input expression the credential job condition must
   * carry as one `&&` conjunct, so a dry run never enters the job. Absent on
   * profiles whose credential job has no dry-run mode.
   */
  publishConjunct?: string;
  /** DEC-317 (a39) RULING 7: the only other job key allowed id-token, or null. */
  attestJobKey: string | null;
  inputs: readonly {
    name: string;
    type: string;
    default?: unknown;
    required: boolean;
  }[];
  expressions: ReadonlySet<string>;
}

export const RELEASE_PROFILE: CredentialProfile;
export const RELEASE_VERIFY_PROFILE: CredentialProfile;
export const PROFILES: Readonly<Record<string, CredentialProfile>>;

export function parseWorkflow(text: string): {
  document: unknown;
  problems: string[];
};

/** Problems with the preflight job; empty means it is the pinned job. */
export function preflightProblems(job: unknown, pins?: JobPin): string[];

/** Problems with the pinned attest job (DEC-317 (a39) RULING 7); empty means it is exactly it. */
export function attestJobProblems(job: unknown, pins?: JobPin): string[];

/** Problems with the credential job; empty means it is exactly the pinned job. */
export function credentialJobProblems(
  text: string,
  options?: {
    profile?: CredentialProfile;
    pins?: unknown;
    guardSha256?: string;
    preflightPins?: JobPin;
  },
): string[];

export function printPins(
  text: string,
  options?: { profile?: CredentialProfile },
): {
  guardSha256: string;
  nodeScriptSha256: string[];
  runs: { name: string; runSha256: string }[];
  preflightRuns: { name: string; runSha256: string }[];
};

export const GUARD_END: string;
export function guardOf(run: string): string;

export const NODE_SCRIPT_SHA256: string;

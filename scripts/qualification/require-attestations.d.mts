// Types for the DEC-331 G3 attestation read and the ODOC-664 commit binding.

export const CONTROL_SPEC: string;
export const CONTROL_SOURCE_REPO: string;
export const CONTROL_SOURCE_COMMIT: string;
/** One launcher plus six platforms: the packages a release makes live. */
export const REQUIRED_PACKAGE_COUNT: number;
/** OTSK-614 RULING 4: launcher, alias and six platforms -- the promoted set. */
export const PROMOTED_PACKAGE_COUNT: number;

/** The in-toto subject purl for a spec, e.g. `pkg:npm/%40scope/name@1.0.0`. */
export function purlForSpec(spec: string): string | null;

/** Fetch a registry attestation document, refusing redirects. */
export function fetchRegistryJson(url: string): Promise<unknown>;

/** The seven specs a release makes live, or null if a version is missing. */
export function expectedRequiredSpecs(options: {
  version: string;
  launcherVersion: string;
}): string[] | null;

/** The eight specs a promoted (final) release serves at X, or null for a bad version. */
export function expectedPromotedSpecs(options: {
  version: string;
}): string[] | null;

/** Problems with a required list against the release's expected set. */
export function releaseSpecProblems(
  required: readonly string[],
  expectedSpecs: readonly string[],
  composition?: string,
): string[];

export interface BindingCheckInput {
  /** The fetched registry attestation document. */
  document: unknown;
  /** Expected source repository as an `<owner>/<name>` slug. */
  expectedRepository: string;
  /** Expected source commit as a 40-character lowercase hex sha. */
  expectedCommit: string;
  /** The required spec whose purl and digest the subject must name. */
  spec: string;
  /** The served `dist.integrity` SRI string. */
  expectedIntegrity: string;
}

export interface BindingVerdict {
  ok: boolean;
  problem?: string;
}

/**
 * The AC 2 binding: SLSA v1 provenance naming the expected repo and commit,
 * and an in-toto subject naming the spec with the served dist.integrity.
 */
export function checkSlsaCommitBinding(
  input: BindingCheckInput,
): BindingVerdict;

export interface CheckAttestationsBaseOptions {
  required: readonly string[];
  control: string;
  /** The releasing repository as `<owner>/<name>`. Required with `required`. */
  sourceRepo?: string;
  /** The PROVEN SHA as 40 lowercase hex. Required with `required`. */
  sourceCommit?: string;
  /** The control's pinned source; defaults to the measured lore-cli pin. */
  controlRepo?: string;
  /** The control's pinned commit; defaults to the measured lore-cli pin. */
  controlCommit?: string;
  view?: (args: readonly string[]) => Promise<string>;
  /** Fetches an attestation-document URL. Offline tests must inject it. */
  fetchJson?: (url: string) => Promise<unknown>;
  /** Judgement to apply; injected to prove the negative control can trip. */
  bindingCheck?: (input: BindingCheckInput) => BindingVerdict;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

/**
 * The release's own package set is REQUIRED by default. Only a focused test
 * call may opt out, explicitly, with `skipReleaseSetCheck: true`; the CLI
 * never sets it and no CLI flag maps to it.
 */
export type CheckAttestationsOptions = CheckAttestationsBaseOptions &
  (
    | { expectedSpecs: readonly string[]; skipReleaseSetCheck?: false }
    | { skipReleaseSetCheck: true; expectedSpecs?: readonly string[] }
  );

/**
 * 0 when every required version and the control carry attestations binding to
 * their expected source and served tarball; 1 on any check failure; 2 on a
 * usage error.
 */
export function checkAttestations(
  options: CheckAttestationsOptions,
): Promise<number>;

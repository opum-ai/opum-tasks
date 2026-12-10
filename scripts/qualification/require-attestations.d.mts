// Types for the DEC-331 G3 attestation read and the ODOC-664 commit binding.

export const CONTROL_SPEC: string;
export const CONTROL_SOURCE_REPO: string;
export const CONTROL_SOURCE_COMMIT: string;
/** One launcher plus six platforms: the packages a release makes live. */
export const REQUIRED_PACKAGE_COUNT: number;

export interface BindingCheckInput {
  /** The fetched registry attestation document. */
  document: unknown;
  /** Expected source repository as an `<owner>/<name>` slug. */
  expectedRepository: string;
  /** Expected source commit as a 40-character lowercase hex sha. */
  expectedCommit: string;
}

export interface BindingVerdict {
  ok: boolean;
  problem?: string;
}

/** The AC 2 binding: SLSA v1 provenance naming the expected repo and commit. */
export function checkSlsaCommitBinding(
  input: BindingCheckInput,
): BindingVerdict;

export interface CheckAttestationsOptions {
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
 * 0 when every required version and the control carry attestations binding to
 * their expected source; 1 on any check failure; 2 on a usage error.
 */
export function checkAttestations(
  options: CheckAttestationsOptions,
): Promise<number>;

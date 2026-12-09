// Types for the DEC-331 G3 attestation read.

export interface CheckAttestationsOptions {
  required: readonly string[];
  control: string;
  view?: (args: readonly string[]) => Promise<string>;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

/** 0 when every required version and the control carry attestations. */
export function checkAttestations(
  options: CheckAttestationsOptions,
): Promise<number>;

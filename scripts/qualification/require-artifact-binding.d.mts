// Types for the OTSK-619 artifact binding: the gate's id and digest, GitHub's
// recorded digest, and the hash of the downloaded bytes must all agree.

export function normalizeDigest(value: unknown): string;

export interface ArtifactBinding {
  expectedId: string;
  expectedDigest: string;
  artifactId: string;
  artifactDigest: string;
  downloadedDigest: string;
}

/** Reasons the binding does not hold; empty means it does. */
export function artifactBindingProblems(binding: ArtifactBinding): string[];

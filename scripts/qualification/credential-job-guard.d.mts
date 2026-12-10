// Types for the DEC-331 (a7) credential-job scanner.

export const CREDENTIAL_JOB_KEY: string;
export const GUARD_SHA256: string;
export const REGISTRY_PINS: readonly string[];
export const CREDENTIAL_JOB: unknown;

export function parseWorkflow(text: string): {
  document: unknown;
  problems: string[];
};

/** Problems with the credential job; empty means it is exactly the pinned job. */
export function credentialJobProblems(
  text: string,
  options?: { pins?: unknown; guardSha256?: string },
): string[];

export function printPins(text: string): {
  guardSha256: string;
  runs: { name: string; runSha256: string }[];
};

export const GUARD_END: string;
export function guardOf(run: string): string;

export const NODE_SCRIPT_SHA256: string;

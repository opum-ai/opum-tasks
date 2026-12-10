// Types for the OTSK-615 npm-release deployment-policy preflight.

export const DEFAULT_ENVIRONMENT: string;

/** Problems with one environment response; empty means a policy is set. */
export function environmentPolicyProblems(
  environment: unknown,
  options?: { name?: string },
): string[];

/** The configured policy, as the line a green preflight logs. */
export function describePolicy(
  environment: unknown,
  options?: { name?: string },
): string;

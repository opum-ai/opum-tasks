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

/** DEC-331 (a7): the one pinned deployable-ref policy set. */
export const EXPECTED_DEPLOYMENT_POLICIES: readonly {
  readonly name: string;
  readonly type: string;
}[];

/** Problems with a deployment-branch-policies response; empty means exact. */
export function deploymentPoliciesProblems(
  response: unknown,
  options?: {
    expected?: readonly { readonly name: string; readonly type: string }[];
    name?: string;
  },
): string[];

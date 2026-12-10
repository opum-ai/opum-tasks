#!/usr/bin/env node
// OTSK-615 AC4, from opum-doc's review of opum-ai/opum-tasks#38, tightened by
// the follow-up opum-doc attached to its #42 approval (OTSK-619 (a)). Every
// job that holds the npm-release environment relies on that environment being
// GATED, and the gate that matters is the deployment branch/tag policy: DEC-331
// (a1)(3) configures a TAG restriction, which GitHub stores as a custom
// deployment branch policy. A wait timer or a required reviewer does NOT
// restrict which ref may deploy -- a dispatch from any branch or tag still
// reaches the stage token -- so either one alone is NOT a policy here, and it
// REFUSES. An environment with none of them is what GitHub creates implicitly
// the first time a job names it, and a workflow dispatch against it silently
// turns a "protected" publish into an unguarded one.
//
// The workflow step reads the policy through the API
//   GET /repos/{owner}/{repo}/environments/{environment_name}
// and hands the response to this script; the judgement lives here so it is
// testable without a token. `protection_rules` is the set GitHub shows as the
// environment's deployment protection rules; `deployment_branch_policy` is set
// for a branch/tag restriction. A missing `deployment_branch_policy`, or one
// that is not `custom_branch_policies: true`, is NO policy, and it REFUSES --
// never warns.
//
// The endpoint is readable for a public repository with the job's contents:
// read token. If this repository ever becomes private and the API read starts
// failing, the workflow step refuses before this script runs; that is the check
// failing closed, not a reason to drop it.
//
// Exit codes: 0 a policy is configured, 1 refuse, 2 usage.

import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const DEFAULT_ENVIRONMENT = "npm-release";

/**
 * Problems with one environment response; an empty array means a deployment
 * policy is configured.
 */
export function environmentPolicyProblems(
  environment,
  { name = DEFAULT_ENVIRONMENT } = {},
) {
  if (
    environment === null ||
    typeof environment !== "object" ||
    Array.isArray(environment)
  )
    return [
      `the ${name} environment response is not an object; an unreadable policy is not a configured policy, so refusing`,
    ];
  const branchPolicy = environment.deployment_branch_policy;
  const customPolicy =
    branchPolicy !== null &&
    typeof branchPolicy === "object" &&
    !Array.isArray(branchPolicy) &&
    branchPolicy.custom_branch_policies === true;
  if (!customPolicy)
    return [
      `the ${name} environment has no deployment branch/tag policy with custom_branch_policies: true. DEC-331 (a1)(3) configures a tag restriction, which GitHub stores as a custom deployment branch policy; a wait timer or required reviewers alone leave every branch and tag deployable, so a job dispatched from any ref publishes unguarded. Configure a custom deployment branch/tag policy before releasing.`,
    ];
  return [];
}

/**
 * DEC-331 (a7): the ref restriction is not just "some custom policy" but
 * EXACTLY the pinned set. release.yml dispatches only at v* tags, so the one
 * deployable ref pattern is the tag pattern v*. A `*` tag pattern, an added
 * branch, a branch-type v* or an empty list each leave a ref deployable that
 * the release design does not name.
 */
export const EXPECTED_DEPLOYMENT_POLICIES = Object.freeze([
  Object.freeze({ name: "v*", type: "tag" }),
]);

/**
 * Problems with one `deployment-branch-policies` response; empty means the
 * policies are exactly `expected`.
 */
export function deploymentPoliciesProblems(
  response,
  { expected = EXPECTED_DEPLOYMENT_POLICIES, name = DEFAULT_ENVIRONMENT } = {},
) {
  const want = JSON.stringify(
    expected.map((policy) => `${policy.type}:${policy.name}`).sort(),
  );
  if (
    response === null ||
    typeof response !== "object" ||
    Array.isArray(response) ||
    !Array.isArray(response.branch_policies)
  )
    return [
      `the ${name} deployment-branch-policies response is not {branch_policies: [...]}; an unreadable policy set is not the pinned set ${want}, so refusing`,
    ];
  const got = response.branch_policies.map((policy) =>
    typeof policy?.name === "string" && typeof policy?.type === "string"
      ? `${policy.type}:${policy.name}`
      : "<unreadable>",
  );
  if (
    response.total_count !== response.branch_policies.length ||
    JSON.stringify([...got].sort()) !== want
  )
    return [
      `the ${name} environment's deployment policies are ${JSON.stringify([...got].sort())} (total_count ${JSON.stringify(response.total_count)}), not exactly ${want}. DEC-331 (a7) pins the deployable refs to the release tag pattern; any other, added or missing policy leaves a ref deployable that the release design does not name. Refusing.`,
    ];
  return [];
}

/** The configured policy, as the line a green preflight logs. */
export function describePolicy(
  environment,
  { name = DEFAULT_ENVIRONMENT } = {},
) {
  const rules = Array.isArray(environment?.protection_rules)
    ? environment.protection_rules.length
    : 0;
  const suffix = rules === 0 ? "" : ` and ${rules} protection rule(s)`;
  return `${name} has a custom deployment branch/tag policy${suffix}`;
}

async function main(argv) {
  const policiesAt = argv.indexOf("--policies");
  const policiesPath = policiesAt === -1 ? null : argv[policiesAt + 1];
  if (policiesAt !== -1 && !policiesPath) {
    console.error("--policies needs a file");
    return 2;
  }
  const path = argv.find(
    (arg, index) =>
      !arg.startsWith("--") && (policiesAt === -1 || index !== policiesAt + 1),
  );
  if (!path) {
    console.error(
      "usage: environment-policy.mjs <environment-json-file> [--policies <deployment-branch-policies-json-file>]",
    );
    return 2;
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(
      `::error::could not read the environment policy from ${path} (${message}); an unreadable policy is not a configured policy, so refusing`,
    );
    return 1;
  }
  const problems = environmentPolicyProblems(parsed);
  if (problems.length !== 0) {
    for (const problem of problems) console.error(`::error::${problem}`);
    return 1;
  }
  if (policiesPath !== null) {
    let policies;
    try {
      policies = JSON.parse(await readFile(policiesPath, "utf8"));
    } catch (thrown) {
      const message = thrown instanceof Error ? thrown.message : String(thrown);
      console.error(
        `::error::could not read the deployment policies from ${policiesPath} (${message}); refusing`,
      );
      return 1;
    }
    const policyProblems = deploymentPoliciesProblems(policies);
    if (policyProblems.length !== 0) {
      for (const problem of policyProblems)
        console.error(`::error::${problem}`);
      return 1;
    }
  }
  console.log(`${describePolicy(parsed)}; proceeding.`);
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

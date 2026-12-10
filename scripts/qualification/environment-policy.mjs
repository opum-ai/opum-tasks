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
  const path = argv.find((arg) => !arg.startsWith("--"));
  if (!path) {
    console.error("usage: environment-policy.mjs <environment-json-file>");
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
  console.log(`${describePolicy(parsed)}; proceeding.`);
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

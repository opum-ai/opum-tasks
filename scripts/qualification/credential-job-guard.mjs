#!/usr/bin/env node
// DEC-331 (a7), OTSK-630: a structural scanner for release.yml's credential
// job.
//
// The job that reads NPM_STAGE_TOKEN and holds `id-token: write` must run NO
// repository code and check nothing out: a reviewed change landed on main could
// otherwise reach the token by editing a script it runs, a committed .npmrc, or
// BASH_ENV / GITHUB_PATH written through the job's own files. So the job is
// pinned to an exact shape and this file is what says what that shape is.
//
// It reads the PARSED workflow (js-yaml, CORE_SCHEMA so `<<` is a plain key and
// is refused as one; duplicate keys make the parser throw and that is a refusal
// too), never substrings of the file for a structural question. Three things
// are still checked as text, because they are about text: anchors, aliases and
// tags, the words the ruling refuses, and the byte content of each `run:`.
//
// What is pinned, and where each pin is stated:
//   job and step key sets, runs-on, needs, permissions, the `uses` SHAs and
//   their exact `with` JSON, the exact env keys and values  -> CREDENTIAL_JOB
//   the one other job allowed `id-token: write` (DEC-317 (a39) RULING 7: the
//   no-checkout, no-run-step attest job) and its exact shape -> ATTEST_JOB
//   the runtime guard every run step begins with            -> GUARD_SHA256
//   every run step's full text                              -> runSha256
//   the dry-run guard: the job condition must carry `inputs.publish == true`
//   as one && conjunct (OTSK-727)                           -> publishConjunct
//   what reaches the job without editing it: scalar permissions, workflow
//   defaults/env, the dispatch input's default, and the preflight's
//   environment name are checked structurally here.
// Changing the credential job therefore changes this file, and the change is
// reviewed as a change to this file. `--print-pins` prints the digests for the
// current workflow; it never writes them.
//
// Exit codes: 0 clean, 1 problems, 2 usage.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as yaml from "js-yaml";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

export const CREDENTIAL_JOB_KEY = "publish";

const SETUP_NODE =
  "actions/setup-node@2028fbc5c25fe9cf00d9f06a71cc4710d4507903";
const CHECKOUT = "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803";
const DOWNLOAD_ARTIFACT =
  "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333";

/**
 * The one allowed node call: `"${node_bin}" -e '<script>'`. Both spellings of
 * the resolved path are matched; the script is the second capture group.
 */
const NODE_CALL = /"(\$\{node_bin\}|\$node_bin)" -e '([^']*)'/g;

/** Text with every quote removed: shell quoting must not hide a word. */
const unquoted = (text) => text.replace(/['"]/g, "");

/** npmc subcommands the credential job may use; anything else is refused. */
const NPMC_ALLOWED = ["install", "pack", "prefix", "stage"];
/** npmc subcommands that reach the registry and therefore need both pins. */
const NPMC_REGISTRY_VERBS = ["install", "pack", "stage"];

/** sha256 of the pinned node script that reads a tarball with npm's own libraries. */
export const NODE_SCRIPT_SHA256 =
  "5f46e40c3d44d0f48237cf401c51fb740afd7e7644bfcc2820f9439972109752";

/** sha256 of the runtime guard that begins every run step of the job. */
export const GUARD_SHA256 =
  "21822bc7ab32b978792661dcafdaf492e708df49fea560985b761c03f3c091b2";

export const REGISTRY_PINS = [
  "--registry=https://registry.npmjs.org/",
  "--@opum-ai:registry=https://registry.npmjs.org/",
];

/** The exact credential job. `runSha256` pins each run step's whole text. */
export const CREDENTIAL_JOB = Object.freeze({
  keys: [
    "environment",
    "if",
    "name",
    "needs",
    "permissions",
    "runs-on",
    "steps",
  ],
  runsOn: "ubuntu-latest",
  environment: "npm-release",
  needs: ["gate", "preflight", "plan"],
  if: "!cancelled() && startsWith(github.ref, 'refs/tags/v') && inputs.publish == true && needs.gate.result == 'success' && needs.preflight.result == 'success' && needs.plan.result == 'success'",
  permissions: { contents: "read", actions: "read", "id-token": "write" },
  steps: [
    {
      uses: SETUP_NODE,
      with: {
        "node-version": "24.24.0",
        "registry-url": "https://registry.npmjs.org",
        "package-manager-cache": false,
      },
    },
    {
      name: "Pin npm and prove npm stage is present (G2)",
      runSha256:
        "0fb10510a87f0fa9560cd2cd77cd88cd530e31c590e746145d4796c794f31c4f",
    },
    {
      uses: DOWNLOAD_ARTIFACT,
      with: {
        "artifact-ids": "${{ needs.gate.outputs.bundle_artifact_id }}",
        "github-token": "${{ secrets.GITHUB_TOKEN }}",
        repository: "${{ github.repository }}",
        "run-id": "${{ needs.gate.outputs.run_id }}",
        path: "bundle-zip",
        "skip-decompress": true,
        "digest-mismatch": "error",
      },
    },
    {
      name: "Bind the downloaded bundle to the gate's digest and unpack",
      env: { BUNDLE_DIGEST: "${{ needs.gate.outputs.bundle_digest }}" },
      runSha256:
        "85df8946bf9aa5172c3882ff4c405ae0d8e29839b42f9db5340cbd1b0d5b66c5",
    },
    {
      name: "Require the npm-release stage token",
      if: "${{ inputs.publish == true }}",
      env: { NODE_AUTH_TOKEN: "${{ secrets.NPM_STAGE_TOKEN }}" },
      runSha256:
        "bf02b7dc07959b4ab3176af30c88d5edf315670654bcb347dc8c9f226d13c0dd",
    },
    {
      name: "Stage the planned packages",
      env: {
        NODE_AUTH_TOKEN: "${{ secrets.NPM_STAGE_TOKEN }}",
        STAGE_PLAN: "${{ needs.plan.outputs.stage_plan }}",
      },
      runSha256:
        "e96fe4aa1284a296911895874b2f41eed679de58e988fd55a3e678ffc6449999",
    },
  ],
});

/**
 * The exact preflight job (B3). It runs before the credential job and decides
 * whether the npm-release environment may be deployed to, so a mutated
 * preflight is as load-bearing as a mutated credential job. Substring checks
 * could not see `|| true`, `continue-on-error` or `if: false`; this pins the
 * job structurally instead.
 */
export const PREFLIGHT_JOB = Object.freeze({
  keys: ["if", "name", "needs", "permissions", "runs-on", "steps"],
  runsOn: "ubuntu-24.04",
  needs: "gate",
  if: "!cancelled() && startsWith(github.ref, 'refs/tags/v') && needs.gate.result == 'success'",
  permissions: { contents: "read" },
  steps: [
    {
      uses: CHECKOUT,
      with: {
        ref: "${{ needs.gate.outputs.sha }}",
        "persist-credentials": false,
      },
    },
    { uses: SETUP_NODE, with: { "node-version": 24 } },
    {
      name: "Preflight -- npm-release has exactly the pinned deployment policy (OTSK-615, DEC-331 a7)",
      env: { GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" },
      runSha256:
        "e14041c6d12542eb57e80477c0b9b41238599c36683b4f00a58d8a87f575db39",
    },
  ],
});

const ATTEST_BUILD_PROVENANCE =
  "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8";

/**
 * DEC-317 (a39) RULING 7: the separate attest job is the ONE non-credential
 * job allowed to hold `id-token: write` (and `attestations: write`). It
 * downloads candidate-tarballs by artifact id and runs ONLY the SHA-pinned
 * actions/attest-build-provenance; it checks out nothing and runs no step.
 * Pinned element by element, like PREFLIGHT_JOB, so a checkout or a run step
 * added to it is refused by this file and the refusal is a red test row.
 */
export const ATTEST_JOB = Object.freeze({
  keys: ["if", "name", "needs", "outputs", "permissions", "runs-on", "steps"],
  name: "attest candidate tarballs (branch dispatch -- id-token, no checkout, no run step)",
  runsOn: "ubuntu-24.04",
  needs: "pack",
  if: "startsWith(github.ref, 'refs/heads/')",
  permissions: {
    contents: "read",
    "id-token": "write",
    attestations: "write",
  },
  outputs: { attestation_id: "${{ steps.attest.outputs.attestation-id }}" },
  steps: [
    {
      uses: DOWNLOAD_ARTIFACT,
      with: {
        "artifact-ids": "${{ needs.pack.outputs.candidate_tarballs_id }}",
        path: "candidate/tarballs",
        // Review B1: a by-id download lands its files directly in `path` only
        // with merge-multiple, never in a path/<artifact-name>/ subdirectory.
        "merge-multiple": true,
      },
    },
    {
      id: "attest",
      uses: ATTEST_BUILD_PROVENANCE,
      with: { "subject-path": "candidate/tarballs/*.tgz" },
    },
  ],
});

/** Words the ruling refuses in the job's text, outside the runtime guard. */
const REFUSED_WORDS = [
  /\bBASH_ENV\b/,
  /\bENV\b/,
  /\bNODE_OPTIONS\b/,
  /\bGITHUB_ENV\b/,
  /\bGITHUB_PATH\b/,
];
/** Refused everywhere, the guard included: it has no business naming them. */
const REFUSED_EVERYWHERE = [/\bGITHUB_ENV\b/, /\bGITHUB_PATH\b/];

/** What a run step of the credential job may never invoke. */
const REPOSITORY_CODE = [
  /(^|[\s;&|(`'"])(node|bun|bunx|npx|deno|python3?|ruby|perl)(\s|$)/m,
  /\.(mjs|cjs|js|ts|mts|cts|sh|py)\b/,
  /(^|[\s;&|(`'"])\.{1,2}\//m,
  /\bscripts\//,
  /(^|[\s;&|(`'"])(source|\.)\s+\S/m,
];

/** Every `${{ }}` expression the job may contain, exactly. */
const ALLOWED_EXPRESSIONS = new Set([
  "needs.gate.outputs.bundle_artifact_id",
  "secrets.GITHUB_TOKEN",
  "github.repository",
  "needs.gate.outputs.run_id",
  "needs.gate.outputs.bundle_digest",
  "inputs.publish == true",
  "secrets.NPM_STAGE_TOKEN",
  "needs.plan.outputs.stage_plan",
]);

/**
 * A credential-job profile: everything that differs between the two workflows
 * that hold a registry credential (release.yml's `publish` and
 * release-verify.yml's `stage-alias`) and nothing that does not. One check,
 * run once per profile, is what makes a second credential job safe to add: a
 * copy of the checker would have been a second thing to keep in step.
 */
export const RELEASE_PROFILE = Object.freeze({
  name: "release",
  credentialJobKey: "publish",
  pins: CREDENTIAL_JOB,
  guardSha256: GUARD_SHA256,
  preflightJobKey: "preflight",
  preflightPins: PREFLIGHT_JOB,
  /** Feeder jobs whose declared outputs the credential job reads. */
  outputFeeds: ["plan"],
  /** OTSK-747: the jobs whose failure must never count as passed. */
  mustFailJobKeys: ["gate", "stage-candidate", "plan"],
  /**
   * OTSK-727: a dry run (publish: false) must never enter the credential job,
   * so its job condition must demand the publish input as one `&&` conjunct
   * -- the one form that is false for every value a dry run can carry
   * (boolean false, the string "false", an empty string, or the input missing
   * entirely). The check demands the exact clause rather than evaluating the
   * condition: a bare `inputs.publish` is truthy for the string "false", and
   * `inputs.publish != false` stays true for a missing input, so both are
   * refused even though each reads like a dry-run guard.
   */
  publishConjunct: "inputs.publish == true",
  /**
   * DEC-317 (a39) RULING 7: the one other job key allowed to hold
   * `id-token: write` -- the pinned attest job. `null` means no exception.
   */
  attestJobKey: "attest",
  /**
   * The dispatch inputs, exactly, with the spec each must carry. `rc` is the
   * pack-only candidate's N (DEC-317 (a13)); it reaches no step of the
   * credential job, and adding it must not be a second way to reach the stage.
   */
  inputs: [
    { name: "publish", type: "boolean", default: false, required: true },
    { name: "rc", type: "string", default: "1", required: true },
    // OTSK-665 (DEC-317 (a44)): the stored-candidate route's candidate run id.
    // It reaches no step of the credential job: stage-candidate verifies the
    // candidate and the gate passes the bundle through gate outputs.
    {
      name: "candidate_run_id",
      type: "string",
      default: "",
      required: false,
    },
  ],
  expressions: ALLOWED_EXPRESSIONS,
});

/**
 * release-verify.yml's stage-alias job (OTSK-630 PR 2, note-88(2)). It holds the
 * same stage credential, so it is held to the same shape with no checkout: the
 * pin, bind and token steps and the runtime guard are the release.yml texts
 * byte for byte, and only the two alias steps are its own.
 */
export const STAGE_ALIAS_JOB = Object.freeze({
  keys: [
    "environment",
    "if",
    "name",
    "needs",
    "permissions",
    "runs-on",
    "steps",
  ],
  runsOn: "ubuntu-24.04",
  environment: "npm-release",
  needs: ["prepare", "preflight"],
  if: "startsWith(github.ref, 'refs/tags/v')",
  permissions: { contents: "read", actions: "read", "id-token": "write" },
  steps: [
    {
      uses: SETUP_NODE,
      with: {
        "node-version": "24.24.0",
        "registry-url": "https://registry.npmjs.org",
        "package-manager-cache": false,
      },
    },
    {
      name: "Pin npm and prove npm stage is present (G2)",
      runSha256:
        "0fb10510a87f0fa9560cd2cd77cd88cd530e31c590e746145d4796c794f31c4f",
    },
    {
      uses: DOWNLOAD_ARTIFACT,
      with: {
        "artifact-ids": "${{ needs.prepare.outputs.bundle_artifact_id }}",
        "github-token": "${{ secrets.GITHUB_TOKEN }}",
        repository: "${{ github.repository }}",
        "run-id": "${{ needs.prepare.outputs.run_id }}",
        path: "bundle-zip",
        "skip-decompress": true,
        "digest-mismatch": "error",
      },
    },
    {
      name: "Bind the downloaded bundle to the gate's digest and unpack",
      env: { BUNDLE_DIGEST: "${{ needs.prepare.outputs.bundle_digest }}" },
      runSha256:
        "85df8946bf9aa5172c3882ff4c405ae0d8e29839b42f9db5340cbd1b0d5b66c5",
    },
    {
      name: "Require the npm-release stage token",
      env: { NODE_AUTH_TOKEN: "${{ secrets.NPM_STAGE_TOKEN }}" },
      runSha256:
        "bf02b7dc07959b4ab3176af30c88d5edf315670654bcb347dc8c9f226d13c0dd",
    },
    {
      name: "Verify the alias tarball against the plan",
      env: {
        ALIAS_TARBALL: "${{ needs.prepare.outputs.alias_tarball }}",
        ALIAS_SHA512: "${{ needs.prepare.outputs.alias_sha512 }}",
      },
      runSha256:
        "f207fc727996b2ad2c02bfa5e022768885e2b16918756516b80f156738046379",
    },
    {
      name: "Stage the alias, after a consumer-side read",
      env: {
        NODE_AUTH_TOKEN: "${{ secrets.NPM_STAGE_TOKEN }}",
        ALIAS_TARBALL: "${{ needs.prepare.outputs.alias_tarball }}",
        ALIAS_SHA512: "${{ needs.prepare.outputs.alias_sha512 }}",
        STAGE_MODE: "${{ needs.prepare.outputs.stage_mode }}",
      },
      runSha256:
        "c1ea34e1f44bf535ea8f6fe698014957162c672065c88b29068d27434b882984",
    },
  ],
});

/** The same policy preflight, fed by verify instead of gate. */
export const VERIFY_PREFLIGHT_JOB = Object.freeze({
  keys: ["if", "name", "needs", "permissions", "runs-on", "steps"],
  runsOn: "ubuntu-24.04",
  needs: "verify",
  if: "startsWith(github.ref, 'refs/tags/v')",
  permissions: { contents: "read" },
  steps: [
    {
      uses: CHECKOUT,
      with: {
        ref: "${{ needs.verify.outputs.sha }}",
        "persist-credentials": false,
      },
    },
    { uses: SETUP_NODE, with: { "node-version": 24 } },
    {
      name: "Preflight -- npm-release has exactly the pinned deployment policy (OTSK-615, DEC-331 a7)",
      env: { GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" },
      runSha256:
        "e14041c6d12542eb57e80477c0b9b41238599c36683b4f00a58d8a87f575db39",
    },
  ],
});

export const RELEASE_VERIFY_PROFILE = Object.freeze({
  name: "release-verify",
  credentialJobKey: "stage-alias",
  pins: STAGE_ALIAS_JOB,
  guardSha256: GUARD_SHA256,
  preflightJobKey: "preflight",
  preflightPins: VERIFY_PREFLIGHT_JOB,
  outputFeeds: ["prepare"],
  /** release-verify has no attest job: id-token stays on the credential job alone. */
  attestJobKey: null,
  inputs: [
    { name: "launcher_rc", type: "number", required: true },
    { name: "run_id", type: "string", required: true },
  ],
  expressions: new Set([
    "secrets.GITHUB_TOKEN",
    "github.repository",
    "inputs.run_id",
    "secrets.NPM_STAGE_TOKEN",
    "needs.prepare.outputs.bundle_artifact_id",
    "needs.prepare.outputs.bundle_digest",
    "needs.prepare.outputs.run_id",
    "needs.prepare.outputs.alias_tarball",
    "needs.prepare.outputs.alias_sha512",
    "needs.prepare.outputs.stage_mode",
  ]),
});

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sortedKeys = (value) => Object.keys(value).sort();

/** Parse; a duplicate key, merge key, anchor, alias or tag is a problem. */
export function parseWorkflow(text) {
  const problems = [];
  if (/^[^#\n]*(^|[\s:,\[{-])[&*][A-Za-z0-9_-]+/m.test(text))
    problems.push("the workflow uses a YAML anchor or alias");
  // A tag's shorthand ends at whitespace or a YAML delimiter, and its name has
  // no dot. The terminus is load-bearing: B4's inline node script contains
  // `!path.isAbsolute(...)`, which is JavaScript inside a literal block, and
  // the original `!!?[A-Za-z]` matched it as a tag and failed every run red.
  if (
    /(^|\s)!!?[A-Za-z][A-Za-z0-9_-]*(?=$|[\s,\]}:])/m.test(
      text.replace(/#.*$/gm, ""),
    )
  )
    problems.push("the workflow uses a YAML tag");
  let document;
  try {
    document = yaml.load(text, { schema: yaml.CORE_SCHEMA });
  } catch (thrown) {
    problems.push(
      `the workflow does not parse strictly (duplicate keys are refused): ${thrown instanceof Error ? thrown.message.split("\n")[0] : String(thrown)}`,
    );
    return { document: null, problems };
  }
  const walk = (node, path) => {
    if (Array.isArray(node))
      for (const [i, item] of node.entries()) walk(item, `${path}[${i}]`);
    else if (isObject(node))
      for (const [key, value] of Object.entries(node)) {
        if (key === "<<") problems.push(`${path} has a merge key`);
        walk(value, `${path}.${key}`);
      }
  };
  walk(document, "$");
  return { document, problems };
}

/**
 * OTSK-747: the credential job runs only when the jobs before it succeeded, and
 * `continue-on-error`, on such a job or on a step of it, lets a failed one
 * count as succeeded. Any value is refused, as on a preflight step.
 */
function continueOnErrorProblems(key, job) {
  const problems = [];
  if (job?.["continue-on-error"] !== undefined)
    problems.push(`the ${key} job sets continue-on-error`);
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  steps.forEach((step, index) => {
    if (step?.["continue-on-error"] !== undefined)
      problems.push(
        `${key} step ${index + 1} (${step.name ?? step.uses ?? "unnamed"}) sets continue-on-error`,
      );
  });
  return problems;
}

/**
 * The preflight job must be the pinned one, element by element (B3). A step
 * may carry no `if`, `continue-on-error` or `timeout-minutes`: each of those
 * can turn the policy refusal into a pass without changing the run text, which
 * is exactly what a substring check could not see.
 */
export function preflightProblems(job, pins = PREFLIGHT_JOB) {
  const problems = [];
  if (!isObject(job)) return ["the workflow has no preflight job"];
  if (!same(sortedKeys(job), pins.keys))
    problems.push(
      `the preflight job's key set is ${JSON.stringify(sortedKeys(job))}, not exactly ${JSON.stringify(pins.keys)}`,
    );
  if (job["runs-on"] !== pins.runsOn)
    problems.push(
      `preflight runs-on is ${JSON.stringify(job["runs-on"])}, not exactly ${pins.runsOn}`,
    );
  if (job.needs !== pins.needs)
    problems.push(
      `preflight needs is ${JSON.stringify(job.needs)}, not exactly ${JSON.stringify(pins.needs)}`,
    );
  if (job.if !== pins.if)
    problems.push(
      `preflight's job condition is ${JSON.stringify(job.if)}, not ${JSON.stringify(pins.if)}`,
    );
  // always() stays true when a run is cancelled, so a cancelled run would keep
  // the preflight (and the credential job behind it) alive; !cancelled() is
  // true on a skipped need and false on cancel.
  if (/\balways\s*\(\s*\)/.test(String(job.if)))
    problems.push(
      "preflight's job condition uses always(), which stays true on a cancelled run; use !cancelled() with explicit needs checks (DEC-317 (a18))",
    );
  if (!same(job.permissions, pins.permissions))
    problems.push(
      `preflight permissions are ${JSON.stringify(job.permissions)}, not exactly ${JSON.stringify(pins.permissions)}`,
    );
  const steps = Array.isArray(job.steps) ? job.steps : [];
  if (steps.length !== pins.steps.length)
    problems.push(
      `preflight has ${steps.length} steps, not exactly ${pins.steps.length}`,
    );
  steps.forEach((step, index) => {
    const label = `preflight step ${index + 1} (${step?.name ?? step?.uses ?? "unnamed"})`;
    if (!isObject(step)) {
      problems.push(`${label} is not a mapping`);
      return;
    }
    for (const banned of [
      "continue-on-error",
      "timeout-minutes",
      "if",
      "working-directory",
      "shell",
      "id",
    ])
      if (step[banned] !== undefined) problems.push(`${label} sets ${banned}`);
    const pin = pins.steps[index];
    if (step.uses !== undefined) {
      if (!same(sortedKeys(step), ["uses", "with"]))
        problems.push(
          `${label} has keys ${JSON.stringify(sortedKeys(step))}; a uses step is exactly [uses, with]`,
        );
      if (!/^[^@\s]+@[0-9a-f]{40}$/.test(String(step.uses)))
        problems.push(`${label} is not pinned to a 40-hex SHA`);
      if (pin?.uses !== step.uses)
        problems.push(`${label} uses ${step.uses}, not exactly ${pin?.uses}`);
      if (!same(step.with, pin?.with))
        problems.push(
          `${label} has with ${JSON.stringify(step.with)}, not exactly ${JSON.stringify(pin?.with)}`,
        );
      return;
    }
    if (typeof step.run !== "string") {
      problems.push(`${label} has neither uses nor run`);
      return;
    }
    if (!same(sortedKeys(step), ["env", "name", "run"]))
      problems.push(
        `${label} has keys ${JSON.stringify(sortedKeys(step))}; a run step is exactly [env, name, run]`,
      );
    if (step.name !== pin?.name)
      problems.push(
        `${label} is named ${JSON.stringify(step.name)}, not ${JSON.stringify(pin?.name)}`,
      );
    if (!same(step.env ?? null, pin?.env ?? null))
      problems.push(
        `${label} has env ${JSON.stringify(step.env)}, not exactly ${JSON.stringify(pin?.env)}`,
      );
    if (sha256(step.run) !== pin?.runSha256)
      problems.push(
        `${label}: the run text is not byte-identical to the pinned text (sha256 ${sha256(step.run)})`,
      );
  });
  return problems;
}

/**
 * DEC-317 (a39) RULING 7: the attest job must be the pinned one, element by
 * element -- exact keys, name, runs-on, needs, condition, permissions, outputs
 * and steps. No step may be a checkout or a run step: `run` is refused
 * wherever it appears, and a `uses` step must be exactly the pinned action
 * with exactly its pinned `with`.
 */
export function attestJobProblems(job, pins = ATTEST_JOB) {
  const problems = [];
  if (!isObject(job)) return ["the workflow has no attest job"];
  if (!same(sortedKeys(job), pins.keys))
    problems.push(
      `the attest job's key set is ${JSON.stringify(sortedKeys(job))}, not exactly ${JSON.stringify(pins.keys)}`,
    );
  if (job.name !== pins.name)
    problems.push(
      `attest is named ${JSON.stringify(job.name)}, not ${JSON.stringify(pins.name)}`,
    );
  if (job["runs-on"] !== pins.runsOn)
    problems.push(
      `attest runs-on is ${JSON.stringify(job["runs-on"])}, not exactly ${pins.runsOn}`,
    );
  if (job.needs !== pins.needs)
    problems.push(
      `attest needs is ${JSON.stringify(job.needs)}, not exactly ${JSON.stringify(pins.needs)}`,
    );
  if (job.if !== pins.if)
    problems.push(
      `attest's job condition is ${JSON.stringify(job.if)}, not ${JSON.stringify(pins.if)}`,
    );
  if (!same(job.permissions, pins.permissions))
    problems.push(
      `attest permissions are ${JSON.stringify(job.permissions)}, not exactly ${JSON.stringify(pins.permissions)}`,
    );
  if (!same(job.outputs, pins.outputs))
    problems.push(
      `attest outputs are ${JSON.stringify(job.outputs)}, not exactly ${JSON.stringify(pins.outputs)}`,
    );
  const steps = Array.isArray(job.steps) ? job.steps : [];
  if (steps.length !== pins.steps.length)
    problems.push(
      `attest has ${steps.length} steps, not exactly ${pins.steps.length}`,
    );
  steps.forEach((step, index) => {
    const label = `attest step ${index + 1} (${step?.name ?? step?.uses ?? "unnamed"})`;
    if (!isObject(step)) {
      problems.push(`${label} is not a mapping`);
      return;
    }
    for (const banned of [
      "continue-on-error",
      "timeout-minutes",
      "if",
      "working-directory",
      "shell",
      "env",
    ])
      if (step[banned] !== undefined) problems.push(`${label} sets ${banned}`);
    if (step.run !== undefined) {
      problems.push(`${label} is a run step; the attest job runs no step`);
      return;
    }
    if (typeof step.uses !== "string") {
      problems.push(`${label} has neither uses nor run`);
      return;
    }
    if (/^actions\/checkout@/.test(step.uses))
      problems.push(
        `${label} is a checkout; the attest job checks out nothing`,
      );
    if (!/^[^@\s]+@[0-9a-f]{40}$/.test(step.uses))
      problems.push(`${label} is not pinned to a 40-hex SHA`);
    const pin = pins.steps[index];
    if (pin?.uses !== step.uses)
      problems.push(`${label} uses ${step.uses}, not exactly ${pin?.uses}`);
    const expectedKeys =
      pin?.id === undefined ? ["uses", "with"] : ["id", "uses", "with"];
    if (!same(sortedKeys(step), expectedKeys))
      problems.push(
        `${label} has keys ${JSON.stringify(sortedKeys(step))}; a uses step is exactly ${JSON.stringify(expectedKeys)}`,
      );
    if (step.id !== pin?.id)
      problems.push(
        `${label} has id ${JSON.stringify(step.id)}, not ${JSON.stringify(pin?.id)}`,
      );
    if (!same(step.with, pin?.with))
      problems.push(
        `${label} has with ${JSON.stringify(step.with)}, not exactly ${JSON.stringify(pin?.with)}`,
      );
    if (
      /download-artifact@/.test(step.uses) &&
      step.with?.["artifact-ids"] === undefined
    )
      problems.push(`${label} does not take the artifact by id`);
    if (/download-artifact@/.test(step.uses) && step.with?.name !== undefined)
      problems.push(`${label} takes the artifact by name`);
  });
  return problems;
}

/** The runtime guard: everything up to and including its end marker, or "". */
export const GUARD_END = "\n# end runtime guard\n";
export const guardOf = (run) => {
  const at = run.indexOf(GUARD_END);
  return at === -1 ? "" : run.slice(0, at + GUARD_END.length);
};

/** `${{ expr }}` bodies in one string. */
const expressionsOf = (value) =>
  [...String(value).matchAll(/\$\{\{\s*([\s\S]*?)\s*\}\}/g)].map((m) => m[1]);

/** Problems with one workflow's credential job; empty means it is the pinned job. */
export function credentialJobProblems(text, options = {}) {
  const profile = options.profile ?? RELEASE_PROFILE;
  const pins = options.pins ?? profile.pins;
  const guardSha256 = options.guardSha256 ?? profile.guardSha256;
  const preflightPins = options.preflightPins ?? profile.preflightPins;
  const credentialJobKey = profile.credentialJobKey;
  const { document, problems } = parseWorkflow(text);
  if (document === null) return problems;
  if (!isObject(document?.jobs))
    return [...problems, "the workflow has no jobs"];
  const jobs = document.jobs;
  const job = jobs[credentialJobKey];
  if (!isObject(job))
    return [...problems, `the workflow has no ${credentialJobKey} job`];

  // --- the job's own shape ------------------------------------------------
  if (!same(sortedKeys(job), pins.keys))
    problems.push(
      `the credential job's key set is ${JSON.stringify(sortedKeys(job))}, not exactly ${JSON.stringify(pins.keys)} (no container, services, outputs, defaults, env or timeout)`,
    );
  if (job["runs-on"] !== pins.runsOn)
    problems.push(
      `runs-on is ${JSON.stringify(job["runs-on"])}, not exactly ${pins.runsOn}`,
    );
  if (job.environment !== pins.environment)
    problems.push(
      `environment is ${JSON.stringify(job.environment)}, not ${pins.environment}`,
    );
  if (!same(job.needs, pins.needs))
    problems.push(
      `needs is ${JSON.stringify(job.needs)}, not exactly ${JSON.stringify(pins.needs)}`,
    );
  if (job.if !== pins.if)
    problems.push(
      `the job condition is ${JSON.stringify(job.if)}, not ${JSON.stringify(pins.if)}`,
    );
  // OTSK-727: checked apart from the exact pin above, so it holds when the pin
  // is edited too. The condition is split on `&&`; every trimmed part must be
  // exactly one of `!cancelled()`, the tag test, the publish conjunct or
  // `needs.<job>.result == 'success'`, no part may repeat, and the publish
  // conjunct must be one of them.
  if (profile.publishConjunct !== undefined) {
    const conjunct = profile.publishConjunct;
    const parts = String(job.if ?? "")
      .split("&&")
      .map((part) => part.trim());
    const fixed = [
      "!cancelled()",
      "startsWith(github.ref, 'refs/tags/v')",
      conjunct,
    ];
    parts.forEach((part, index) => {
      if (
        !fixed.includes(part) &&
        !/^needs\.[A-Za-z_][A-Za-z0-9_-]*\.result == 'success'$/.test(part)
      )
        problems.push(
          `the job condition part ${JSON.stringify(part)} is not allowed: every && part is exactly ${fixed.join(", ")} or needs.<job>.result == 'success'`,
        );
      else if (parts.indexOf(part) !== index)
        problems.push(
          `the job condition repeats the part ${JSON.stringify(part)}`,
        );
    });
    if (!parts.includes(conjunct))
      problems.push(
        `the job condition must carry ${conjunct} as one && conjunct: publish=false (boolean or the string "false"), an empty input and a missing input must never run the credential job`,
      );
  }
  // always() stays true on a cancelled run and would let the credential job
  // stage after Cancel; !cancelled() is true on a skipped need and false on cancel.
  if (/\balways\s*\(\s*\)/.test(String(job.if)))
    problems.push(
      "the credential job condition uses always(), which stays true on a cancelled run; use !cancelled() with explicit needs checks (DEC-317 (a18))",
    );
  if (!same(job.permissions, pins.permissions))
    problems.push(
      `permissions are ${JSON.stringify(job.permissions)}, not exactly ${JSON.stringify(pins.permissions)}`,
    );

  // --- id-token and the credential live nowhere else ----------------------
  // `permissions` has a scalar spelling (`read-all` / `write-all`) that grants
  // every scope, id-token included. Refuse it wherever it appears: a scalar at
  // the workflow level or on another job is the same grant.
  if (document.permissions !== undefined && !isObject(document.permissions))
    problems.push(
      `workflow-level permissions is ${JSON.stringify(document.permissions)}, not a mapping; the scalar forms grant every scope, id-token included`,
    );
  if (
    isObject(document.permissions) &&
    document.permissions["id-token"] !== undefined
  )
    problems.push(
      "id-token is set at workflow level; it may sit only on the credential job",
    );
  // Review N3: `attestations: write` is allowlisted exactly like id-token --
  // only the pinned attest job may hold it. A workflow-level grant would reach
  // every job that does not set its own permissions.
  if (
    isObject(document.permissions) &&
    document.permissions.attestations !== undefined
  )
    problems.push(
      "attestations is set at workflow level; it may sit only on the pinned attest job",
    );
  // Workflow-level `defaults` and `env` apply to the credential job's steps
  // without changing a byte of the pinned job, so they are refused outright.
  if (document.defaults !== undefined)
    problems.push(
      "the workflow sets workflow-level defaults; they change how the credential job's pinned run steps execute, unseen by the pin",
    );
  if (document.env !== undefined)
    problems.push(
      "the workflow sets workflow-level env; it reaches the credential job's steps without appearing in the pinned job",
    );
  // DEC-317 (a39) RULING 7: exactly ONE other job key may hold id-token, the
  // pinned attest job; every other job is still refused. The allowlist is the
  // job KEY, and the job it names is then pinned structurally below.
  const attestJobKey = profile.attestJobKey ?? null;
  for (const [key, other] of Object.entries(jobs)) {
    if (key === credentialJobKey) continue;
    const perms = other?.permissions;
    if (perms !== undefined && !isObject(perms))
      problems.push(
        `job ${key} sets permissions as ${JSON.stringify(perms)}, not a mapping; the scalar forms grant every scope, id-token included`,
      );
    if (
      isObject(perms) &&
      perms["id-token"] !== undefined &&
      key !== attestJobKey
    )
      problems.push(
        `job ${key} sets id-token; it may sit only on the credential job${attestJobKey === null ? "" : ` and the pinned attest job (${attestJobKey})`}`,
      );
    // Review N3: the allowlist is symmetric for the other scope the attest
    // job holds -- only the pinned attest job may set `attestations: write`.
    // `attestations: read` is credential-free and OTSK-665's stage-candidate
    // job needs it to read the candidate's attestation via `gh attestation
    // verify`; every write holder is still refused.
    if (
      isObject(perms) &&
      perms.attestations !== undefined &&
      perms.attestations !== "read" &&
      key !== attestJobKey
    )
      problems.push(
        `job ${key} sets attestations: ${JSON.stringify(perms.attestations)}; write may sit only on the pinned attest job${attestJobKey === null ? "" : ` (${attestJobKey})`} and read only on a credential-free job`,
      );
    if (other?.environment !== undefined)
      problems.push(
        `job ${key} names an environment; only the credential job may`,
      );
    if (JSON.stringify(other).includes("NPM_STAGE_TOKEN"))
      problems.push(
        `job ${key} reads NPM_STAGE_TOKEN; only the credential job may`,
      );
  }
  if (attestJobKey !== null) {
    if (jobs[attestJobKey] === undefined)
      problems.push(
        `the workflow has no ${attestJobKey} job (the pinned attest job)`,
      );
    else {
      problems.push(...attestJobProblems(jobs[attestJobKey]));
      // The pinned attest job reads one output (`needs.pack.outputs.*`); a
      // job the workflow does not declare that output on leaves the
      // expression silently empty, so it is refused here as for the
      // credential job's own needs outputs.
      for (const expr of expressionsOf(JSON.stringify(jobs[attestJobKey]))) {
        const needsRef =
          /^needs\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_]+)$/.exec(expr);
        if (needsRef && jobs[needsRef[1]]?.outputs?.[needsRef[2]] === undefined)
          problems.push(
            `${expr} reads an output ${needsRef[1]} does not declare`,
          );
      }
    }
  }

  // --- feeding jobs exist, hold no credential, and declare what is read ----
  for (const needed of pins.needs) {
    if (!isObject(jobs[needed]))
      problems.push(`needs names ${needed}, which is not a job`);
  }
  for (const feeder of [profile.preflightJobKey, ...profile.outputFeeds]) {
    const body = JSON.stringify(jobs[feeder] ?? {});
    if (jobs[feeder] === undefined) continue;
    if (/\bcontainer\b/.test(Object.keys(jobs[feeder]).join(" ")))
      problems.push(`${feeder} runs in a container`);
    if (feeder === profile.preflightJobKey) {
      // The NAME is part of the check: a preflight that validates a different
      // environment leaves the credential job's own environment unverified.
      const read = [...body.matchAll(/environments\/([A-Za-z0-9_.-]+)/g)].map(
        (match) => match[1],
      );
      if (read.length < 2 || read.some((name) => name !== pins.environment))
        problems.push(
          `preflight reads the environments ${JSON.stringify(read)}, not exactly ${JSON.stringify(pins.environment)} twice (the credential job deploys to ${pins.environment})`,
        );
      problems.push(...preflightProblems(jobs[feeder], preflightPins));
    }
    if (
      profile.outputFeeds.includes(feeder) &&
      !isObject(jobs[feeder]?.outputs)
    )
      problems.push(`${feeder} declares no outputs`);
  }

  for (const key of profile.mustFailJobKeys ?? [])
    problems.push(...continueOnErrorProblems(key, jobs[key]));

  // The dispatch input decides dry run vs real stage. A default of true would
  // run the token-bearing path on any plain dispatch, and the pinned `if:`
  // (with its publishConjunct, OTSK-727) would still look correct.
  // `on` is a string under the CORE_SCHEMA used here; the `true` lookup keeps
  // the check working if a caller ever parses with a YAML 1.1-style schema.
  const triggers = document.on ?? document[true];
  // N3: the trigger itself is pinned. Another event (a `push`, a `schedule`)
  // would run this job outside the tag check the `if:` performs for the
  // dispatch path, and a second input is a second way to reach the stage.
  if (!same(sortedKeys(triggers ?? {}), ["workflow_dispatch"]))
    problems.push(
      `the workflow triggers on ${JSON.stringify(sortedKeys(triggers ?? {}))}, not exactly ["workflow_dispatch"]`,
    );
  if (!same(sortedKeys(triggers?.workflow_dispatch ?? {}), ["inputs"]))
    problems.push(
      `workflow_dispatch carries ${JSON.stringify(sortedKeys(triggers?.workflow_dispatch ?? {}))}, not exactly ["inputs"]`,
    );
  const expectedInputs = profile.inputs.map((input) => input.name).sort();
  const inputNames = sortedKeys(triggers?.workflow_dispatch?.inputs ?? {});
  if (!same(inputNames, expectedInputs))
    problems.push(
      `workflow_dispatch carries the inputs ${JSON.stringify(inputNames)}, not exactly ${JSON.stringify(expectedInputs)}`,
    );
  for (const expected of profile.inputs) {
    const input = triggers?.workflow_dispatch?.inputs?.[expected.name];
    if (
      !isObject(input) ||
      input.type !== expected.type ||
      input.default !== expected.default ||
      input.required !== expected.required
    )
      problems.push(
        `the workflow_dispatch '${expected.name}' input is ${JSON.stringify(input)}, not a required ${expected.type} defaulting to ${expected.default}`,
      );
  }

  // --- the steps ----------------------------------------------------------
  const steps = Array.isArray(job.steps) ? job.steps : [];
  if (steps.length !== pins.steps.length)
    problems.push(
      `the credential job has ${steps.length} steps, not exactly ${pins.steps.length}`,
    );
  const jobText = JSON.stringify(job);
  steps.forEach((step, index) => {
    const label = `step ${index + 1} (${step?.name ?? step?.uses ?? "unnamed"})`;
    const pin = pins.steps[index];
    if (!isObject(step)) {
      problems.push(`${label} is not a mapping`);
      return;
    }
    const keys = sortedKeys(step);
    for (const banned of [
      "working-directory",
      "shell",
      "continue-on-error",
      "timeout-minutes",
      "id",
    ])
      if (step[banned] !== undefined) problems.push(`${label} sets ${banned}`);
    if (step.uses !== undefined) {
      // A `uses:` step: exactly {uses, with}; no env, no name, no if.
      if (!same(keys, ["uses", "with"]))
        problems.push(
          `${label} has keys ${JSON.stringify(keys)}; a uses step is exactly [uses, with] (no env, no name)`,
        );
      if (/^actions\/checkout@/.test(step.uses))
        problems.push(`${label} is a checkout`);
      if (!/^[^@\s]+@[0-9a-f]{40}$/.test(String(step.uses)))
        problems.push(`${label} is not pinned to a 40-hex SHA`);
      if (pin && pin.uses !== step.uses)
        problems.push(`${label} uses ${step.uses}, not exactly ${pin.uses}`);
      if (pin && !same(step.with, pin.with))
        problems.push(
          `${label} has with ${JSON.stringify(step.with)}, not exactly ${JSON.stringify(pin.with)}`,
        );
      if (
        /download-artifact@/.test(step.uses) &&
        step.with?.["artifact-ids"] === undefined
      )
        problems.push(`${label} does not take the artifact by id`);
      if (/download-artifact@/.test(step.uses) && step.with?.name !== undefined)
        problems.push(`${label} takes the artifact by name`);
      return;
    }
    // A run step.
    if (typeof step.run !== "string") {
      problems.push(`${label} has neither uses nor run`);
      return;
    }
    const allowedKeys = ["env", "if", "name", "run"].filter((k) => k in step);
    if (!same(keys, allowedKeys))
      problems.push(
        `${label} has keys ${JSON.stringify(keys)}; a run step has only name, if, env, run`,
      );
    if (!pin || pin.runSha256 === undefined) {
      problems.push(`${label} is a run step where the pinned job has none`);
      return;
    }
    if (step.name !== pin.name)
      problems.push(
        `${label} is named ${JSON.stringify(step.name)}, not ${JSON.stringify(pin.name)}`,
      );
    if (step.if !== pin.if)
      problems.push(
        `${label} has if ${JSON.stringify(step.if)}, not ${JSON.stringify(pin.if)}`,
      );
    if (!same(step.env ?? null, pin.env ?? null))
      problems.push(
        `${label} has env ${JSON.stringify(step.env)}, not exactly ${JSON.stringify(pin.env)}`,
      );
    if (sha256(step.run) !== pin.runSha256)
      problems.push(
        `${label}: the run text is not byte-identical to the pinned text (sha256 ${sha256(step.run)})`,
      );
    // The runtime guard heads every run step, byte for byte.
    const guard = guardOf(step.run);
    if (sha256(guard) !== guardSha256)
      problems.push(`${label} does not begin with the pinned runtime guard`);
    let body = guard === "" ? step.run : step.run.slice(guard.length);
    // The one node call the job may make reads a tarball with npm's own
    // pacote and tar; its script is pinned byte for byte, and any other
    // mention of the resolved node binary is refused below. Both the `${x}`
    // and the bare `$x` spelling are matched, so quoting cannot hide a call.
    for (const match of body.matchAll(NODE_CALL)) {
      if (sha256(match[2]) !== NODE_SCRIPT_SHA256)
        problems.push(
          `${label} runs a node script that is not the pinned one (sha256 ${sha256(match[2])})`,
        );
    }
    body = body.replace(NODE_CALL, "<pinned-eval>");
    // One argument of that call computes a PATH from the resolved node binary;
    // it names a directory and runs nothing. The npm ROOT is not whitelisted:
    // it must arrive as "${npmroot}", which carries no resolved binary, so the
    // forbidden lexical `$bin/../lib/node_modules/npm` spelling (finding 7)
    // falls through to the npm_bin check below.
    body = body.replaceAll(
      '"PATH=${node_bin%/*}:/usr/bin:/bin"',
      "<node-path>",
    );
    // The root is derived once, inside the runtime guard, and never reassigned
    // in a step body: a second assignment is the finding-7 gap wearing a
    // different name.
    if (/\bnpmroot=/.test(body))
      problems.push(`${label} assigns npmroot outside the runtime guard`);
    // Any remaining use of a resolved binary, in ANY spelling and with or
    // without quotes, is outside the guarded call. A quoted-only check let an
    // unquoted `$node_bin -e '...'` through (N2).
    for (const name of ["node_bin", "npm_bin"]) {
      if (new RegExp(`\\$\\{?${name}\\b`).test(body))
        problems.push(
          `${label} uses ${name} outside the guarded call; only the pinned node -e and npmc may run them`,
        );
    }
    // Quoting must not hide a refused word or an interpreter call: check the
    // raw body and the same text with every quote removed.
    const texts = body === unquoted(body) ? [body] : [body, unquoted(body)];
    for (const text of texts) {
      for (const re of REFUSED_WORDS)
        if (re.test(text)) problems.push(`${label} contains ${re.source}`);
      for (const re of REPOSITORY_CODE)
        if (re.test(text))
          problems.push(
            `${label} invokes repository or interpreter code (${re.source})`,
          );
      for (const match of text.matchAll(
        /(^|[;&|(!]|\b(?:then|do|else))[ \t]*npm\s/gm,
      ))
        problems.push(
          `${label} calls bare npm at offset ${match.index}; only the guarded npmc may`,
        );
      for (const line of text.split("\n")) {
        const verbs = [...line.matchAll(/\bnpmc\s+([a-z][a-z-]*)\b/g)].map(
          (match) => match[1],
        );
        for (const verb of verbs)
          if (!NPMC_ALLOWED.includes(verb))
            problems.push(
              `${label} runs 'npmc ${verb}', not in the closed allowlist ${JSON.stringify(NPMC_ALLOWED)}`,
            );
        if (
          verbs.some((verb) => NPMC_REGISTRY_VERBS.includes(verb)) &&
          !REGISTRY_PINS.every((pin2) => line.includes(pin2))
        )
          problems.push(
            `${label} runs an npm line without both registry pins: ${line.trim()}`,
          );
      }
    }
  });

  // --- text-level refusals over the whole job -----------------------------
  for (const re of REFUSED_EVERYWHERE)
    if (re.test(jobText))
      problems.push(`the credential job mentions ${re.source}`);
  if (/\bworking-directory\b/.test(jobText))
    problems.push("the credential job sets working-directory");

  // --- inputs arrive only through the allowed expressions -----------------
  for (const expr of expressionsOf(jobText.replace(/\\"/g, '"'))) {
    if (!profile.expressions.has(expr))
      problems.push(
        `the credential job reads \${{ ${expr} }}, which is not an allowed input`,
      );
    const needsRef = /^needs\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_]+)$/.exec(
      expr,
    );
    if (needsRef && jobs[needsRef[1]]?.outputs?.[needsRef[2]] === undefined)
      problems.push(`${expr} reads an output ${needsRef[1]} does not declare`);
  }
  return problems;
}

/** The digests the current workflow would need pinned; for a human to review. */
export function printPins(text, { profile = RELEASE_PROFILE } = {}) {
  const { document } = parseWorkflow(text);
  const job = document.jobs[profile.credentialJobKey];
  const runs = job.steps.filter((s) => typeof s.run === "string");
  const preflightRuns = (
    document.jobs[profile.preflightJobKey]?.steps ?? []
  ).filter((s) => typeof s.run === "string");
  return {
    guardSha256: sha256(guardOf(runs[0].run)),
    nodeScriptSha256: runs
      .flatMap((step) => [...step.run.matchAll(NODE_CALL)])
      .map((match) => sha256(match[2])),
    runs: runs.map((s) => ({ name: s.name, runSha256: sha256(s.run) })),
    preflightRuns: preflightRuns.map((s) => ({
      name: s.name,
      runSha256: sha256(s.run),
    })),
  };
}

/** Profiles by CLI name, so a second credential workflow is one flag away. */
export const PROFILES = Object.freeze({
  release: RELEASE_PROFILE,
  "release-verify": RELEASE_VERIFY_PROFILE,
});

const DEFAULT_FILES = Object.freeze({
  release: "release.yml",
  "release-verify": "release-verify.yml",
});

async function main(argv) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const rest = [...argv];
  const profileAt = rest.indexOf("--profile");
  const profileName =
    profileAt === -1 ? "release" : rest.splice(profileAt, 2)[1];
  const profile = PROFILES[profileName];
  if (profile === undefined) {
    console.error(
      `::error::unknown profile ${JSON.stringify(profileName)}; known: ${JSON.stringify(Object.keys(PROFILES))}`,
    );
    return 2;
  }
  const file =
    rest.find((a) => !a.startsWith("--")) ??
    join(root, ".github", "workflows", DEFAULT_FILES[profileName]);
  const text = await readFile(file, "utf8");
  if (rest.includes("--print-pins")) {
    console.log(JSON.stringify(printPins(text, { profile }), null, 2));
    return 0;
  }
  const problems = credentialJobProblems(text, { profile });
  for (const problem of problems) console.error(`::error::${problem}`);
  if (problems.length === 0)
    console.log("the credential job is exactly the pinned job");
  return problems.length === 0 ? 0 : 1;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

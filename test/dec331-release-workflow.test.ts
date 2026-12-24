import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { packageNames } from "../scripts/qualification/bundle-integrity.mjs";
import {
  describePolicy,
  environmentPolicyProblems,
} from "../scripts/qualification/environment-policy.mjs";
import { parseStageList } from "../scripts/qualification/registry-visibility.mjs";
import { artifactBindingProblems } from "../scripts/qualification/require-artifact-binding.mjs";
import {
  CONTROL_SOURCE_COMMIT,
  CONTROL_SOURCE_REPO,
  checkAttestations,
} from "../scripts/qualification/require-attestations.mjs";
import { requireLiveTarball } from "../scripts/qualification/require-live-tarball.mjs";
import {
  decideStage,
  parseSpec,
} from "../scripts/qualification/stage-decision.mjs";

/**
 * DEC-331 and its (a1) amendment: staging with provenance on a stage-only
 * token, every consumer-side read in a separate post-approval run, and the
 * G2/G3 proofs. These pin the workflow shape and the two new decisions; they
 * never touch a registry.
 */

const repo = join(import.meta.dir, "..");
const releasePath = join(repo, ".github", "workflows", "release.yml");
const verifyPath = join(repo, ".github", "workflows", "release-verify.yml");

async function workflows() {
  const [release, verify] = await Promise.all([
    readFile(releasePath, "utf8"),
    readFile(verifyPath, "utf8"),
  ]);
  return { release, verify };
}

/** One job's text, from its two-space header to the next job header. */
const jobBlock = (workflow: string, name: string): string => {
  const start = workflow.indexOf(`\n  ${name}:`);
  if (start === -1) throw new Error(`no job named ${name}`);
  const rest = workflow.slice(start + 1);
  const afterHeaderLine = rest.indexOf("\n") + 1;
  const match = /^ {2}[a-z][a-z-]*:$/m.exec(rest.slice(afterHeaderLine));
  return rest.slice(
    0,
    afterHeaderLine + (match?.index ?? rest.length - afterHeaderLine),
  );
};

test("the staging job is named for the new route and runs in npm-release", async () => {
  const { release } = await workflows();
  expect(release).toContain(
    "name: publish (npm stage, DEC-331 -- credential job, no repository code)",
  );
  expect(release).toContain("environment: npm-release");
  // The job, not the file: a jobs:->steps: slice would now stop inside the
  // credential-free gate, which is deliberately id-token-free (OTSK-619).
  const job = jobBlock(release, "publish");
  expect(job).toContain("contents: read");
  expect(job).toContain("actions: read");
  expect(job).toContain("id-token: write");
  expect(job).not.toContain("contents: write");
  // OTSK-630: the preflight and the plan are secret-free jobs it needs.
  expect(job).toContain("needs: [gate, preflight, plan]");
});

test("the verify job is credential-free and stage-alias is the ONLY job with a credential", async () => {
  const { verify } = await workflows();
  const jobHeaders = [...verify.matchAll(/^ {2}([a-z][a-z-]*):$/gm)].map(
    (match) => match[1],
  );
  // OTSK-630 PR 2: prepare and preflight are the secret-free jobs the
  // credential job needs; a new job here is a deliberate edit.
  expect(jobHeaders).toEqual(["verify", "prepare", "preflight", "stage-alias"]);

  const verifyBlock = verify.slice(
    verify.indexOf("  verify:"),
    verify.indexOf("  prepare:"),
  );
  expect(verifyBlock).not.toContain("environment:");
  expect(verifyBlock).not.toContain("id-token");
  expect(verifyBlock).not.toContain("NPM_STAGE_TOKEN");

  for (const name of ["prepare", "preflight"]) {
    const block = jobBlock(verify, name);
    expect(block, name).not.toContain("environment:");
    expect(block, name).not.toContain("id-token");
    expect(block, name).not.toContain("NPM_STAGE_TOKEN");
  }

  const aliasBlock = verify.slice(verify.indexOf("  stage-alias:"));
  expect(aliasBlock).toContain("environment: npm-release");
  expect(aliasBlock).toContain("id-token: write");
  expect(aliasBlock).toContain("NPM_STAGE_TOKEN");
  // DEC-331 (a1)(2): the alias stage runs only after the verify job passed,
  // and after the secret-free jobs that prepare its inputs and check the
  // environment policy.
  expect(aliasBlock).toContain("needs: [prepare, preflight]");
  expect(jobBlock(verify, "prepare")).toContain("needs: verify");
  expect(jobBlock(verify, "preflight")).toContain("needs: verify");
  // OTSK-630 PR 2 review finding 5: the credential job carries the tag
  // condition itself, not only the verify job's first-step refusal, so the
  // npm-release environment can never start it off a tag.
  expect(aliasBlock).toMatch(
    /^\s{4}if: startsWith\(github\.ref, 'refs\/tags\/v'\)$/m,
  );
});

test("the E2E receipt token is not read by release-verify at all (OTSK-623 AC1)", async () => {
  const { verify } = await workflows();
  const verifyBlock = verify.slice(
    verify.indexOf("  verify:"),
    verify.indexOf("  stage-alias:"),
  );
  const aliasBlock = verify.slice(verify.indexOf("  stage-alias:"));
  // The --post reader and its token left release-verify; release.yml's gate
  // job keeps the token for its receipt step.
  expect(verifyBlock).not.toContain("E2E_RECEIPT_READ_TOKEN");
  expect(aliasBlock).not.toContain("E2E_RECEIPT_READ_TOKEN");
});

test("OTSK-623 AC1: the verify job has no --post read; the G3 binding stands in its place", async () => {
  const { verify } = await workflows();
  const verifyBlock = verify.slice(
    verify.indexOf("  verify:"),
    verify.indexOf("  stage-alias:"),
  );
  // AC1: --post is gone from the credential-free verify job, and with it the
  // receipt token it alone read.
  expect(verifyBlock).not.toContain("release-provenance.mjs --post");
  expect(verifyBlock).not.toContain("E2E_RECEIPT_READ_TOKEN");
  // The G3 attestation read is present at this commit and binds the PROVEN SHA.
  expect(verifyBlock.indexOf("require-attestations.mjs")).toBeGreaterThan(-1);
  expect(verifyBlock).toContain('--source-repo "${GITHUB_REPOSITORY}"');
  expect(verifyBlock).toContain('--source-commit "${PROVEN_SHA}"');
  expect(verifyBlock).toContain("PROVEN_SHA: ${{ steps.staging.outputs.sha }}");
});

test("the staging run uploads its tarballs with at least 30 days retention", async () => {
  const { release } = await workflows();
  // Scope to the STAGING upload block. The pack-only job (DEC-317 (a13))
  // adds its own `candidate-tarballs` and `candidate-receipt` uploads with
  // their own 90-day retention; counting every retention-days in the file
  // would conflate the two contracts.
  const lines = release.split("\n");
  const at = lines.findIndex(
    (line) => line.trim() === "name: release-candidate-bundle",
  );
  expect(at).toBeGreaterThan(-1);
  const block = lines.slice(at, at + 12).join("\n");
  const match = /retention-days:\s*(\d+)/.exec(block);
  if (match === null)
    throw new Error("the staging upload block carries no retention-days");
  expect(Number(match[1])).toBeGreaterThanOrEqual(30);
});

test("the staging run prints the exact post-approval dispatch", async () => {
  const { release } = await workflows();
  expect(release).toContain(
    "gh workflow run release-verify.yml --repo ${GITHUB_REPOSITORY} --ref ${GITHUB_REF_NAME} -f run_id=${GITHUB_RUN_ID} -f launcher_rc=${rc}",
  );
});

test("release-verify refuses any ref but the release tag", async () => {
  const { verify } = await workflows();
  expect(verify).toContain("refs/tags/v*");
  expect(verify).toContain("must be dispatched at the release tag");
});

// The run proof (opum-doc #44 finding 1): a run id alone does not say WHICH
// run. Verify checks out its head SHA, downloads its artifact and executes
// its scripts, so each clause below is a security check, and removing any one
// of them must redden exactly one test. OTSK-620 moved the run-shape clauses
// into scripts/qualification/prove-run.mjs, shared with release.yml, so these
// pin the expectation verify passes for each clause; the module's own tests
// (test/otsk620-prove-run.test.ts) pin the refusal each clause produces.
test("run proof: the run's path must be release.yml", async () => {
  const { verify } = await workflows();
  expect(verify).toContain("scripts/qualification/prove-run.mjs");
  expect(verify).toContain('--runs-json "$RUNNER_TEMP/staging-run.json"');
  expect(verify).toContain("--path .github/workflows/release.yml");
});

test("run proof: the run's event must be workflow_dispatch", async () => {
  const { verify } = await workflows();
  expect(verify).toContain("--event workflow_dispatch");
});

test("run proof: the run's head repository must be this repository", async () => {
  const { verify } = await workflows();
  expect(verify).toContain('--head-repository "${GITHUB_REPOSITORY}"');
});

test("run proof: head_branch must be the tag this run was dispatched at", async () => {
  const { verify } = await workflows();
  expect(verify).toContain('--head-branch "${GITHUB_REF_NAME}"');
});

test("run proof: head_sha must be the tag's commit, annotated tags dereferenced", async () => {
  const { verify } = await workflows();
  expect(verify).toContain(
    'gh api "repos/${GITHUB_REPOSITORY}/git/ref/tags/${GITHUB_REF_NAME}"',
  );
  expect(verify).toContain('= "tag"');
  expect(verify).toContain(
    'gh api "repos/${GITHUB_REPOSITORY}/git/tags/${tag_sha}"',
  );
  expect(verify).toContain('--head-sha "$tag_sha"');
});

test("run proof: every API failure fails closed", async () => {
  const { verify } = await workflows();
  expect(verify).toContain("could not read run ${RUN_ID} from the API");
  expect(verify).toContain("could not resolve refs/tags/${GITHUB_REF_NAME}");
  expect(verify).toContain("could not dereference annotated tag");
  expect(verify).toContain("could not read the jobs of run ${RUN_ID}");
});

test("release-verify fails closed on the publish job lookup and exposes its SHA", async () => {
  const { release, verify } = await workflows();
  // OTSK-630: the lookup names the credential job's EXACT display name; it and
  // release.yml's `name:` must move together. Assert the two sides against
  // each other, so a rename on either one reds this test rather than only
  // failing at release time.
  const jobName = /^    name: (.+)$/m.exec(jobBlock(release, "publish"))?.[1];
  expect(jobName).toBe(
    "publish (npm stage, DEC-331 -- credential job, no repository code)",
  );
  expect(verify).toContain(`select(.name=="${jobName}")`);
  expect(verify).toContain("refusing to pass an empty publish result");
  expect(verify).toContain("needs.verify.outputs.sha");
});

test("G3 reads attestations with the 0.6.0 positive control in the same run", async () => {
  const { verify } = await workflows();
  expect(verify).toContain('--control "@opum-ai/lore@0.6.0"');
  expect(verify).toContain("require-attestations.mjs");
  // ODOC-664 A: the binding is the PROVEN SHA, not github.sha or HEAD.
  expect(verify).toContain('--source-repo "${GITHUB_REPOSITORY}"');
  expect(verify).toContain('--source-commit "${PROVEN_SHA}"');
  expect(verify).toContain("PROVEN_SHA: ${{ steps.staging.outputs.sha }}");
});

test("the npm pin is installed with --ignore-scripts", async () => {
  const { release, verify } = await workflows();
  // OTSK-630: in the credential job npm runs only through the guarded `npmc`,
  // and PR 2 makes release-verify's stage-alias install the same
  // integrity-checked npm 12.2.3 tarball it packed.
  expect(release).toContain(
    'npmc install --global "${npm_tgz}" --ignore-scripts --registry=https://registry.npmjs.org/',
  );
  expect(verify).toContain(
    'npmc install --global "${npm_tgz}" --ignore-scripts --registry=https://registry.npmjs.org/',
  );
});

// opum-doc #44 finding 2: an unexpected shape must be UNREADABLE, not empty.
// `{}`, null or an array of strings read as "nothing staged" under the old
// parse and would have let a re-stage through.
test("parseStageList accepts only an array of objects with a string version", () => {
  expect(parseStageList("[]").supported).toBe(true);
  expect(parseStageList('[{"version":"1.0.0"}]').supported).toBe(true);
  expect(parseStageList('[{"version":"1.0.0","id":"stage-1"}]').supported).toBe(
    true,
  );
  for (const bad of [
    "{}",
    '{"x":{}}',
    "null",
    "5",
    "[1,2]",
    '[{"id":"x"}]',
    "not json",
  ]) {
    const result = parseStageList(bad);
    expect(result.supported, bad).toBe(false);
    expect(result.problem, bad).toBeTruthy();
  }
});

test("an unexpected staged-list shape refuses through decideStage", async () => {
  const errors: string[] = [];
  const code = await decideStage({
    spec,
    listStages: async () => parseStageList("{}"),
    view: stubbed,
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("could not read the staged list");
});

// --- stage-decision: every branch, no registry, no credential. ---------------

const listed = (entries: Array<{ version: string }>) => async () => ({
  supported: true,
  entries,
  problem: null,
});
const unreadable = async () => ({
  supported: false,
  entries: [],
  problem: "E401 Unable to authenticate",
});
const never = Object.assign(new Error("npm view failed"), {
  stdout: "",
  stderr:
    "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@opum-ai%2ftasks",
});
const spec = "@opum-ai/tasks@1.0.0";

test("parseSpec splits a scoped name from its version", () => {
  expect(parseSpec(spec)).toEqual({ name: "@opum-ai/tasks", version: "1.0.0" });
  expect(parseSpec("@opum-ai/tasks")).toBeNull();
});

// A stubbed name answers the packument read; the version read is the second
// call (the spec), so it returns empty for "not live".
const stubbed = async (args: readonly string[]) =>
  args[1] === "@opum-ai/tasks" ? "0.0.0\n" : "";

test("a version already on the staged list refuses, naming the operator action", async () => {
  const errors: string[] = [];
  const code = await decideStage({
    spec,
    listStages: listed([{ version: "1.0.0" }]),
    view: stubbed,
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("already staged");
  expect(errors.join("\n")).toContain("npmjs.com");
});

test("nothing staged and nothing live stages; nothing staged and live skips", async () => {
  const base = { spec, listStages: listed([]) };
  expect(await decideStage({ ...base, view: stubbed })).toBe(0);
  expect(
    await decideStage({
      ...base,
      view: async (args: readonly string[]) =>
        args[1] === "@opum-ai/tasks" ? "0.0.0\n" : "1.0.0\n",
    }),
  ).toBe(3);
});

test("an unreadable staged list refuses, never treating it as empty", async () => {
  const errors: string[] = [];
  const code = await decideStage({
    spec,
    listStages: unreadable,
    view: stubbed,
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("could not read the staged list");
});

test("a public packument E404 refuses, naming the missing 0.0.0 stub", async () => {
  const errors: string[] = [];
  const missing = await decideStage({
    spec,
    listStages: listed([]),
    view: async () => {
      throw never;
    },
    error: (line: string) => errors.push(line),
  });
  expect(missing).toBe(1);
  expect(errors.join("\n")).toContain("no 0.0.0 stub");
  expect(errors.join("\n")).toContain("DEC-325");
});

test("any other packument failure refuses rather than assuming the name exists", async () => {
  const other = Object.assign(new Error("boom"), {
    stdout: "",
    stderr: "ETIMEDOUT",
  });
  const code = await decideStage({
    spec,
    listStages: listed([]),
    view: async () => {
      throw other;
    },
  });
  expect(code).toBe(1);
});

const emptyNpmFailure = () =>
  Object.assign(new Error("Command failed: npm view"), {
    stdout: "",
    stderr: "",
  });

test("OTSK-719: decideStage reads npm's E404 without --silent, so a missing version stages", async () => {
  const calls: string[][] = [];
  const errors: string[] = [];
  const code = await decideStage({
    spec,
    listStages: listed([]),
    view: async (args: readonly string[]) => {
      calls.push([...args]);
      if (args[1] === "@opum-ai/tasks") return "0.0.0\n";
      if (args.includes("--silent")) throw emptyNpmFailure();
      throw Object.assign(new Error("Command failed: npm view"), {
        stdout: "",
        stderr:
          "npm error code E404\nnpm error 404 No match found for version 1.0.0\n",
      });
    },
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(0);
  expect(errors).toEqual([]);
  expect(calls).toEqual([
    ["view", "@opum-ai/tasks", "version"],
    ["view", "@opum-ai/tasks@1.0.0", "version"],
  ]);
});

test("OTSK-719: a view failure with empty output is refused, never read as E404", async () => {
  const errors: string[] = [];
  const code = await decideStage({
    spec,
    listStages: listed([]),
    view: async (args: readonly string[]) => {
      if (args[1] === "@opum-ai/tasks") return "0.0.0\n";
      throw emptyNpmFailure();
    },
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("could not read whether");
});

// --- require-attestations: presence, absence, and a control that must pass ---

const SLSA = "https://slsa.dev/provenance/v1";
const tasksSha = "a".repeat(40);
const tasksUrl =
  "https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2ftasks@1.0.0";
const loreUrl =
  "https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2flore@0.6.0";
const INTEGRITY_SRI = `sha512-${Buffer.from("ab".repeat(64), "hex").toString("base64")}`;
const INTEGRITY_HEX = "ab".repeat(64);

const purlFor = (spec: string) => {
  const at = spec.lastIndexOf("@");
  const name = spec.slice(0, at);
  return `pkg:npm/${name.startsWith("@") ? `%40${name.slice(1)}` : name}@${spec.slice(at + 1)}`;
};

/** A fetched registry document with one SLSA v1 statement and its subject. */
function registryDoc(spec: string, repository: string, commit: string) {
  const payload = Buffer.from(
    JSON.stringify({
      _type: "https://in-toto.io/Statement/v1",
      predicateType: SLSA,
      subject: [{ name: purlFor(spec), digest: { sha512: INTEGRITY_HEX } }],
      predicate: {
        buildDefinition: {
          externalParameters: { workflow: { repository } },
          resolvedDependencies: [{ digest: { gitCommit: commit } }],
        },
      },
    }),
  ).toString("base64");
  return {
    attestations: [
      { predicateType: SLSA, bundle: { dsseEnvelope: { payload } } },
    ],
  };
}

const tasksDoc = registryDoc(
  "@opum-ai/tasks@1.0.0",
  "https://github.com/opum-ai/opum-tasks",
  tasksSha,
);
const loreDoc = registryDoc(
  "@opum-ai/lore@0.6.0",
  `https://github.com/${CONTROL_SOURCE_REPO}`,
  CONTROL_SOURCE_COMMIT,
);
const fetchJson = async (url: string) => (url === loreUrl ? loreDoc : tasksDoc);

/** `dist.integrity` for any spec, else a `dist.attestations` entry. */
const serve = async (args: readonly string[]) =>
  args[2] === "dist.integrity"
    ? INTEGRITY_SRI
    : JSON.stringify([
        {
          url: args[1] === "@opum-ai/lore@0.6.0" ? loreUrl : tasksUrl,
          provenance: { predicateType: SLSA },
        },
      ]);

test("every required version and the control carrying attestations passes", async () => {
  const code = await checkAttestations({
    required: ["@opum-ai/tasks@1.0.0"],
    control: "@opum-ai/lore@0.6.0",
    sourceRepo: "opum-ai/opum-tasks",
    sourceCommit: tasksSha,
    // Focused test path: this call deliberately omits the release set.
    skipReleaseSetCheck: true,
    view: serve,
    fetchJson,
    log: () => {},
  });
  expect(code).toBe(0);
});

test("a required version with no attestations fails the run", async () => {
  const errors: string[] = [];
  const code = await checkAttestations({
    required: ["@opum-ai/tasks@1.0.0"],
    control: "@opum-ai/lore@0.6.0",
    sourceRepo: "opum-ai/opum-tasks",
    sourceCommit: tasksSha,
    // Focused test path: this call deliberately omits the release set.
    skipReleaseSetCheck: true,
    view: async (args: readonly string[]) => {
      if (args[2] === "dist.integrity") return INTEGRITY_SRI;
      return args[1] === "@opum-ai/tasks@1.0.0"
        ? ""
        : JSON.stringify([
            { url: loreUrl, provenance: { predicateType: SLSA } },
          ]);
    },
    fetchJson,
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("no dist.attestations");
});

test("an absent control fails even when every required read passed", async () => {
  const errors: string[] = [];
  const code = await checkAttestations({
    required: ["@opum-ai/tasks@1.0.0"],
    control: "@opum-ai/lore@0.6.0",
    sourceRepo: "opum-ai/opum-tasks",
    sourceCommit: tasksSha,
    // Focused test path: this call deliberately omits the release set.
    skipReleaseSetCheck: true,
    view: async (args: readonly string[]) => {
      if (args[2] === "dist.integrity") return INTEGRITY_SRI;
      return args[1] === "@opum-ai/lore@0.6.0"
        ? ""
        : JSON.stringify([
            { url: tasksUrl, provenance: { predicateType: SLSA } },
          ]);
    },
    fetchJson,
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("positive control");
});

// --- bundle-integrity: the verify run reads seven, finalize reads eight. -----

test("bundle-integrity with --without-alias excludes the alias", () => {
  expect(packageNames()).toHaveLength(8);
  const seven = packageNames({ includeAlias: false });
  expect(seven).toHaveLength(7);
  expect(seven).not.toContain("@opum-ai/quest");
});

// --- OTSK-615: release hardening, one clause and one test at a time. --------

const PACKUMENT = "@opum-ai/tasks";
const versionReadFailure =
  (failure: unknown) => async (args: readonly string[]) => {
    if (args[1] === PACKUMENT) return "0.0.0\n";
    throw failure;
  };

// AC1: the liveness read answers "is <spec> live"; only the MEASURED not-live
// answer may open the stage path. E404 is that answer; a 5xx, an auth failure
// or a malformed throw are no answer at all.
test("OTSK-615 AC1: E404 on the version read is the not-live answer and stages", async () => {
  const errors: string[] = [];
  const code = await decideStage({
    spec,
    listStages: listed([]),
    view: versionReadFailure(never),
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(0);
  expect(errors).toEqual([]);
});

test("OTSK-615 AC1: a 5xx on the version read refuses, naming the registry error", async () => {
  const errors: string[] = [];
  const unavailable = Object.assign(new Error("Command failed: npm view"), {
    stdout: "",
    stderr:
      "npm error code E500\nnpm error 500 Internal Server Error - GET https://registry.npmjs.org/@opum-ai%2ftasks",
  });
  const code = await decideStage({
    spec,
    listStages: listed([]),
    view: versionReadFailure(unavailable),
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("E500");
  expect(errors.join("\n")).toContain("Refusing");
  expect(errors.join("\n")).toContain("liveness is unknown");
});

test("OTSK-615 AC1: an auth failure on the version read refuses, naming E401", async () => {
  const errors: string[] = [];
  const denied = Object.assign(new Error("Command failed: npm view"), {
    stdout: "",
    stderr: "npm error code E401\nnpm error 401 Unauthorized",
  });
  const code = await decideStage({
    spec,
    listStages: listed([]),
    view: versionReadFailure(denied),
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("E401");
});

test("OTSK-615 AC1: a malformed, non-Error failure still refuses rather than reading as not-live", async () => {
  const errors: string[] = [];
  const code = await decideStage({
    spec,
    listStages: listed([]),
    view: versionReadFailure("malformed answer"),
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("malformed answer");
});

// AC2: exit 3 says live, not "live bytes are ours". The skip compares
// dist.integrity with the bundle tarball and refuses on any other answer.
test("OTSK-615 AC2: a live alias serving the bundle tarball skips", async () => {
  const lines: string[] = [];
  const code = await requireLiveTarball({
    spec: "@opum-ai/quest@1.0.0-rc.2",
    tarball: "candidate/tarballs/opum-ai-quest-1.0.0-rc.2.tgz",
    holds: async () => ({
      ok: true,
      expected: "sha512-bundle",
      actual: "sha512-bundle",
    }),
    log: (line: string) => lines.push(line),
    error: (line: string) => lines.push(line),
  });
  expect(code).toBe(0);
  expect(lines.join("\n")).toContain("byte for byte");
});

test("OTSK-615 AC2: a live alias serving DIFFERENT bytes refuses the skip, naming both", async () => {
  const errors: string[] = [];
  const code = await requireLiveTarball({
    spec: "@opum-ai/quest@1.0.0-rc.2",
    tarball: "candidate/tarballs/opum-ai-quest-1.0.0-rc.2.tgz",
    holds: async () => ({
      ok: false,
      expected: "sha512-bundle",
      actual: "sha512-served",
    }),
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("sha512-served");
  expect(errors.join("\n")).toContain("sha512-bundle");
  expect(errors.join("\n")).toContain("Refusing");
});

test("OTSK-615 AC2: an unreadable live integrity refuses, never passes", async () => {
  const errors: string[] = [];
  const code = await requireLiveTarball({
    spec: "@opum-ai/quest@1.0.0-rc.2",
    tarball: "candidate/tarballs/opum-ai-quest-1.0.0-rc.2.tgz",
    holds: async () => ({ ok: false, expected: "sha512-bundle", actual: null }),
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("no dist.integrity");
});

test("OTSK-615 AC2: the stage-alias skip compares before it skips", async () => {
  const { verify } = await workflows();
  // OTSK-630 PR 2: the decision runs in the secret-free prepare job, which
  // hands the credential job a validated `stage_mode`; the credential job acts
  // on that output and stages nothing when it is `skip`.
  const prepare = jobBlock(verify, "prepare");
  const decisionAt = prepare.indexOf("stage-decision.mjs");
  const compareAt = prepare.indexOf("require-live-tarball.mjs");
  const noticeAt = prepare.indexOf(
    "is already live and serves the qualified tarball",
  );
  expect(decisionAt).toBeGreaterThan(-1);
  expect(compareAt).toBeGreaterThan(decisionAt);
  expect(noticeAt).toBeGreaterThan(compareAt);
  // OTSK-630 PR 2 review finding 2: the staged-list read needs the stage
  // token, which prepare does not hold, so the decision runs token-free and
  // the credential job repeats that refusal inline against the bytes it has.
  expect(prepare).toContain(
    'stage-decision.mjs "@opum-ai/quest@${alias}" --without-staged-list',
  );
  expect(prepare).not.toContain("stage list");
  expect(prepare).toContain('"@opum-ai/quest@${alias}" "$alias_path"');
  const aliasBlock = jobBlock(verify, "stage-alias");
  expect(aliasBlock).toContain("stage_mode");
  expect(aliasBlock).toContain("nothing to stage");
});

// AC3: only a publishing job needs an npmrc.
test("OTSK-615 AC3: the verify job carries no registry-url, and the publishing sibling keeps it", async () => {
  const { verify } = await workflows();
  const verifyBlock = verify.slice(
    verify.indexOf("  verify:"),
    verify.indexOf("  stage-alias:"),
  );
  expect(verifyBlock).not.toMatch(/registry-url:/);
  const aliasBlock = verify.slice(verify.indexOf("  stage-alias:"));
  expect(aliasBlock).toContain("registry-url: https://registry.npmjs.org");
});

// AC4: every npm-release job refuses before a credential is read when the
// environment has no policy.
const assertPreflightFirst = (block: string, name: string) => {
  const stepAt = block.indexOf(
    "- name: Preflight -- npm-release has a deployment policy",
  );
  expect(stepAt, `${name}: no environment-policy preflight`).toBeGreaterThan(
    -1,
  );
  expect(block).toContain("node scripts/qualification/environment-policy.mjs");
  // The preflight is the first step that can act on a credential: everything
  // before it is checkout, setup-node or a ref guard.
  const before = block.slice(0, stepAt);
  expect(
    before,
    `${name}: a secret is read before the environment-policy preflight`,
  ).not.toContain("secrets.");
};

test("OTSK-615 AC4: every npm-release job is gated by the environment preflight", async () => {
  const { release, verify } = await workflows();
  // OTSK-630: release.yml's preflight is its own secret-free job that the
  // credential job `needs`, so it refuses before the credential job starts.
  const preflight = jobBlock(release, "preflight");
  const publish = jobBlock(release, "publish");
  expect(publish).toContain("environment: npm-release");
  expect(publish).toContain("needs: [gate, preflight, plan]");
  expect(preflight).not.toContain("environment: npm-release");
  expect(preflight).not.toContain("NPM_STAGE_TOKEN");
  expect(preflight).not.toMatch(/^\s+id-token:/m);
  assertPreflightFirst(
    preflight.replace(
      "Preflight -- npm-release has exactly the pinned deployment policy",
      "Preflight -- npm-release has a deployment policy",
    ),
    "preflight",
  );
  expect(preflight).toContain("--policies");
  // OTSK-630 PR 2: release-verify's policy preflight is its own secret-free
  // job now, and the credential job needs it.
  const verifyPreflight = jobBlock(verify, "preflight");
  expect(verifyPreflight).toContain(
    "node scripts/qualification/environment-policy.mjs",
  );
  expect(verifyPreflight).toContain("--policies");
  expect(verifyPreflight).not.toContain("NPM_STAGE_TOKEN");
  expect(verifyPreflight).not.toMatch(/^\s+id-token:/m);
  const stageAlias = jobBlock(verify, "stage-alias");
  expect(stageAlias).toContain("environment: npm-release");
  expect(stageAlias).toContain("needs: [prepare, preflight]");
  // An absent environment and an unreadable one have different remedies, so
  // the refusal names which it saw.
  for (const block of [preflight, verifyPreflight]) {
    expect(block).toContain("there is no npm-release environment");
    expect(block).toContain("(HTTP 404)");
    expect(block).toContain("cannot read the npm-release environment");
    expect(block).toContain("(HTTP 403)");
  }
});

test("OTSK-619 (a): the preflight refuses anything but a custom deployment branch/tag policy", () => {
  for (const empty of [
    null,
    [],
    {},
    { protection_rules: [] },
    { protection_rules: [], deployment_branch_policy: null },
    // opum-doc's #42 approval follow-up (a): a wait timer alone does not
    // restrict the deploying ref, so it is not a policy.
    { protection_rules: [{ type: "wait_timer", wait_timer: 30 }] },
    // Reviewers alone do not restrict it either.
    { protection_rules: [{ type: "required_reviewers" }] },
    // Protected branches only is still not the tag restriction (a1)(3).
    {
      protection_rules: [{ type: "required_reviewers" }],
      deployment_branch_policy: {
        protected_branches: true,
        custom_branch_policies: false,
      },
    },
  ])
    expect(
      environmentPolicyProblems(empty),
      JSON.stringify(empty),
    ).toHaveLength(1);
  // Positive control: the configured tag restriction, custom policies on.
  expect(
    environmentPolicyProblems({
      protection_rules: [{ type: "required_reviewers" }],
      deployment_branch_policy: {
        protected_branches: false,
        custom_branch_policies: true,
      },
    }),
  ).toEqual([]);
  // Custom policies alone are the gate; reviewers are not what makes it pass.
  expect(
    environmentPolicyProblems({
      deployment_branch_policy: {
        protected_branches: false,
        custom_branch_policies: true,
      },
    }),
  ).toEqual([]);
  // The refusal names the missing policy rather than a generic absence.
  expect(
    environmentPolicyProblems({
      protection_rules: [{ type: "wait_timer", wait_timer: 30 }],
    })[0],
  ).toContain("custom_branch_policies: true");
});

test("OTSK-615 AC4: the preflight CLI refuses a policy-less environment file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otsk615-policy-"));
  try {
    const file = join(dir, "environment.json");
    await writeFile(file, JSON.stringify({ protection_rules: [] }));
    const run = spawnSync(
      Bun.which("node") ?? "node",
      [join(repo, "scripts", "qualification", "environment-policy.mjs"), file],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(1);
    expect(String(run.stderr)).toContain("custom_branch_policies: true");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OTSK-615 AC4: the preflight accepts and names a configured policy", () => {
  const environment = {
    protection_rules: [{ type: "required_reviewers" }],
    deployment_branch_policy: {
      protected_branches: false,
      custom_branch_policies: true,
    },
  };
  expect(environmentPolicyProblems(environment)).toEqual([]);
  expect(describePolicy(environment)).toContain(
    "custom deployment branch/tag policy",
  );
  expect(describePolicy(environment)).toContain("1 protection rule(s)");
});

// opum-doc's #42 approval follow-up (b): after (a4)(ii) the receipt token is a
// REPOSITORY secret, so no refusal or comment may still call it an environment
// secret. Swept over every release workflow the branch carries.
test("OTSK-619 (b): release.yml keeps the token as a REPOSITORY secret; release-verify no longer reads it", async () => {
  const { release, verify } = await workflows();
  expect(
    release,
    "release.yml: token read moved off the receipt step",
  ).toContain("secrets.E2E_RECEIPT_READ_TOKEN");
  expect(release, "release.yml: stale environment-secret wording").not.toMatch(
    /ENVIRONMENT secret|environment secret/i,
  );
  expect(release, "release.yml: absent REPOSITORY wording").toContain(
    "REPOSITORY secret",
  );
  // OTSK-623 AC1: the release-verify --post reader is gone, so its token is too.
  expect(verify).not.toContain("E2E_RECEIPT_READ_TOKEN");
});

// AC5: the receipt token is named directly and refused by name before the read.
test("OTSK-615 AC5: release.yml reads the receipt token by name with no fallback, refusing a missing one first", async () => {
  const { release } = await workflows();
  expect(release).not.toContain("secrets.E2E_RECEIPT_READ_TOKEN ||");
  expect(release).toContain("GH_TOKEN: ${{ secrets.E2E_RECEIPT_READ_TOKEN }}");
  const refusalAt = release.indexOf("E2E_RECEIPT_READ_TOKEN is not set");
  const readAt = release.indexOf("e2e-receipt.mjs --require");
  expect(refusalAt).toBeGreaterThan(-1);
  expect(readAt).toBeGreaterThan(-1);
  expect(refusalAt).toBeLessThan(readAt);
  // OTSK-619 moved this step into the credential-free gate, which holds no
  // environment, so (a3)(4) makes the token a REPOSITORY secret.
  expect(release).toContain(
    "REPOSITORY secret because this job holds no environment",
  );
});

// --- OTSK-619: the receipt read is JOB-scoped off the credential job. ------

test("OTSK-619: the receipt token lives only in the credential-free gate, never in publish", async () => {
  const { release } = await workflows();
  const gate = jobBlock(release, "gate");
  const publish = jobBlock(release, "publish");
  // Exactly one read in the workflow, and it is the gate's.
  expect(release.split("secrets.E2E_RECEIPT_READ_TOKEN").length - 1).toBe(1);
  expect(gate).toContain("GH_TOKEN: ${{ secrets.E2E_RECEIPT_READ_TOKEN }}");
  expect(publish).not.toContain("E2E_RECEIPT_READ_TOKEN");
  // The gate holds no environment, no OIDC identity and no npm token. (The
  // comments name all three; the job-level KEYS are what must be absent.)
  expect(gate).not.toMatch(/^\s+environment:/m);
  expect(gate).not.toMatch(/^\s+id-token:/m);
  expect(gate).not.toContain("NPM_STAGE_TOKEN");
  expect(gate).toContain("contents: read");
  expect(gate).toContain("actions: read");
  // OTSK-630: publish needs the gate (through the plan) and checks out
  // nothing; the secret-free jobs that do check out only the proven sha.
  expect(publish).toContain("needs: [gate, preflight, plan]");
  expect(publish).not.toContain("actions/checkout");
  for (const feeder of ["preflight", "plan", "record"]) {
    const block = jobBlock(release, feeder);
    expect(block, feeder).toContain("ref: ${{ needs.gate.outputs.sha }}");
    expect(block, feeder).toContain("persist-credentials: false");
  }
});

test("OTSK-619: the gate records artifact ids and digests, and refuses a digestless artifact", async () => {
  const { release } = await workflows();
  const gate = jobBlock(release, "gate");
  for (const output of [
    "sha: ${{ steps.tag.outputs.sha }}",
    "version: ${{ steps.version.outputs.version }}",
    // OTSK-665: run_id and the bundle outputs resolve through the resolve
    // step (candidate route -> release run; ordinary route -> qualification
    // run); qualification_run_id always names the qualification run.
    "run_id: ${{ steps.resolved.outputs.run_id }}",
    "qualification_run_id: ${{ steps.resolved.outputs.qualification_run_id }}",
    "bundle_artifact_id: ${{ steps.resolved.outputs.bundle_artifact_id }}",
    "bundle_digest: ${{ steps.resolved.outputs.bundle_digest }}",
    "receipt_artifact_id: ${{ steps.artifacts.outputs.receipt_id }}",
    "receipt_digest: ${{ steps.artifacts.outputs.receipt_digest }}",
    "candidate_sha: ${{ steps.resolved.outputs.candidate_sha }}",
    "candidate_run_id: ${{ steps.resolved.outputs.candidate_run_id }}",
    "candidate_rc: ${{ steps.resolved.outputs.candidate_rc }}",
    "candidate_receipt_artifact_id: ${{ steps.resolved.outputs.candidate_receipt_artifact_id }}",
    "candidate_receipt_digest: ${{ steps.resolved.outputs.candidate_receipt_digest }}",
  ])
    expect(gate, output).toContain(output);
  // The digest is required, not defaulted: a missing one refuses.
  expect(gate).toContain('digest // ""');
  expect(gate).toContain("records no digest; refusing");
  // Fetched by id through the artifact API, never by name.
  expect(gate).toContain("actions/artifacts/${id}/zip");
  expect(gate).not.toContain("gh run download");
});

test("OTSK-619: publish binds the downloaded bundle to the gate's digest before staging", async () => {
  const { release } = await workflows();
  const publish = jobBlock(release, "publish");
  const downloadAt = publish.indexOf("actions/download-artifact@");
  const bindAt = publish.indexOf(
    "Bind the downloaded bundle to the gate's digest",
  );
  const stageAt = publish.indexOf("Stage the planned packages");
  expect(downloadAt).toBeGreaterThan(-1);
  expect(bindAt).toBeGreaterThan(downloadAt);
  expect(stageAt).toBeGreaterThan(bindAt);
  // OTSK-630: no repository script binds it; the zip is kept as a zip and its
  // sha256 is compared inline with the gate's recorded digest.
  expect(publish).toContain("skip-decompress: true");
  expect(publish).toContain("digest-mismatch: error");
  expect(publish).toContain('[ "${got}" = "${BUNDLE_DIGEST}" ]');
  expect(publish).toContain(
    "artifact-ids: ${{ needs.gate.outputs.bundle_artifact_id }}",
  );
  expect(publish).not.toContain("require-artifact-binding.mjs");
  expect(publish).not.toContain("gh run download");
  // The secret-free plan job still runs the repository binding script.
  const plan = jobBlock(release, "plan");
  expect(plan).toContain("require-artifact-binding.mjs");
  expect(plan).toContain("needs.gate.outputs.bundle_artifact_id");
  expect(plan).toContain("needs.gate.outputs.receipt_artifact_id");
});

test("OTSK-619: the gate runs no npm", async () => {
  const { release } = await workflows();
  const npmLines = (block: string) =>
    block
      .split("\n")
      .filter(
        (line) => /^\s*(if ! )?npm\s/.test(line) && !line.includes("::error::"),
      );
  const gate = jobBlock(release, "gate");
  expect(npmLines(gate)).toEqual([]);
  // Positive control: the scanner sees the publish job's npm pin, so the
  // empty result above is a reading of the gate, not a blind spot.
  const publish = jobBlock(release, "publish");
  expect(publish).toContain("npmc pack npm@12.2.3");
});

test("OTSK-619: every npm-release job takes a proven sha with no project install", async () => {
  const { release, verify } = await workflows();
  // OTSK-630: release.yml's credential job checks nothing out at all. PR 2
  // moves release-verify's proven-sha checkout to the secret-free prepare and
  // preflight jobs, and the credential job checks out nothing either.
  const publish = jobBlock(release, "publish");
  expect(publish).toContain("environment: npm-release");
  expect(publish).not.toContain("actions/checkout");
  const stageAlias = jobBlock(verify, "stage-alias");
  expect(stageAlias).toContain("environment: npm-release");
  expect(stageAlias).not.toContain("actions/checkout");
  const cases: Array<[string, string, RegExp]> = [
    [verify, "prepare", /ref: \$\{\{ needs\.verify\.outputs\.sha \}\}/],
    [verify, "preflight", /ref: \$\{\{ needs\.verify\.outputs\.sha \}\}/],
  ];
  for (const [workflow, name, ref] of cases) {
    const block = jobBlock(workflow, name);
    expect(block, name).toMatch(ref);
    expect(block, name).toContain("persist-credentials: false");
    const installs = block
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^npm (ci|install)\b/.test(line));
    // (a4)(i): no project dependency install, no lifecycle script.
    expect(installs, name).toEqual([]);
  }
  // The credential job's only install is the pinned npm, with scripts off.
  const installs = publish
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^npmc (ci|install)\b/.test(line));
  expect(installs).toHaveLength(1);
  // OTSK-630: it installs the integrity-pinned npm 12.2.3 tarball it packed.
  expect(publish).toContain("npmc pack npm@12.2.3");
  expect(installs[0]).toContain("--ignore-scripts");
});

// --- OTSK-619: the artifact binding predicate and its CLI. ------------------

const DIGEST =
  "sha256:21aac2f9eb3b452051ea8605fe89da9735c9093df4959cf5c7dd4d605dc94c6a";
const bound = {
  expectedId: "16174783139",
  expectedDigest: DIGEST,
  artifactId: "16174783139",
  artifactDigest: DIGEST,
  // The hash the shell computes is bare hex; the API's digest carries the
  // algorithm prefix, and both name the same bytes.
  downloadedDigest: DIGEST.replace("sha256:", ""),
};

test("OTSK-619: a matching id and digest bind, with or without the sha256 prefix", () => {
  expect(artifactBindingProblems(bound)).toEqual([]);
});

test("OTSK-619: bytes that hash to another digest refuse, naming both", () => {
  const problems = artifactBindingProblems({
    ...bound,
    downloadedDigest: `sha256:${"0".repeat(64)}`,
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("0".repeat(64));
  expect(problems[0]).toContain(DIGEST.replace("sha256:", ""));
});

test("OTSK-619: a different artifact id refuses", () => {
  const problems = artifactBindingProblems({ ...bound, artifactId: "42" });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("is not the gate's");
});

test("OTSK-619: a missing gate digest, API digest or hash each refuse", () => {
  expect(artifactBindingProblems({ ...bound, expectedDigest: "" })).not.toEqual(
    [],
  );
  expect(artifactBindingProblems({ ...bound, artifactDigest: "" })).not.toEqual(
    [],
  );
  expect(
    artifactBindingProblems({ ...bound, downloadedDigest: "" }),
  ).not.toEqual([]);
});

test("OTSK-619: the binding CLI refuses a digest mismatch", () => {
  const run = spawnSync(
    Bun.which("node") ?? "node",
    [
      join(repo, "scripts", "qualification", "require-artifact-binding.mjs"),
      "--expected-id",
      "1",
      "--expected-digest",
      DIGEST,
      "--artifact-id",
      "1",
      "--artifact-digest",
      DIGEST,
      "--downloaded-digest",
      `sha256:${"0".repeat(64)}`,
    ],
    { encoding: "utf8" },
  );
  expect(run.status).toBe(1);
  expect(String(run.stderr)).toContain("hash to");
});

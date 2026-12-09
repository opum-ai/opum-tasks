import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { packageNames } from "../scripts/qualification/bundle-integrity.mjs";
import { parseStageList } from "../scripts/qualification/registry-visibility.mjs";
import { checkAttestations } from "../scripts/qualification/require-attestations.mjs";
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

test("the staging job is named for the new route and runs in npm-release", async () => {
  const { release } = await workflows();
  expect(release).toContain("name: publish (npm stage, DEC-331)");
  expect(release).toContain("environment: npm-release");
  // id-token is for provenance; actions: read is what gh run download needs.
  const job = release.slice(
    release.indexOf("jobs:"),
    release.indexOf("steps:"),
  );
  expect(job).toContain("contents: read");
  expect(job).toContain("actions: read");
  expect(job).toContain("id-token: write");
  expect(job).not.toContain("contents: write");
});

test("the verify job is credential-free and stage-alias is the ONLY job with a credential", async () => {
  const { verify } = await workflows();
  const jobHeaders = [...verify.matchAll(/^ {2}([a-z][a-z-]*):$/gm)].map(
    (match) => match[1],
  );
  expect(jobHeaders).toEqual(["verify", "stage-alias"]);

  const verifyBlock = verify.slice(
    verify.indexOf("  verify:"),
    verify.indexOf("  stage-alias:"),
  );
  expect(verifyBlock).not.toContain("environment:");
  expect(verifyBlock).not.toContain("id-token");
  expect(verifyBlock).not.toContain("NPM_STAGE_TOKEN");

  const aliasBlock = verify.slice(verify.indexOf("  stage-alias:"));
  expect(aliasBlock).toContain("environment: npm-release");
  expect(aliasBlock).toContain("id-token: write");
  expect(aliasBlock).toContain("NPM_STAGE_TOKEN");
  // DEC-331 (a1)(2): the alias stage runs only after the verify job passed.
  expect(aliasBlock).toContain("needs: verify");
  expect(aliasBlock).not.toMatch(/^\s{4}if:/m);
});

test("the E2E receipt token is read only by the credential-free verify job", async () => {
  const { verify } = await workflows();
  const verifyBlock = verify.slice(
    verify.indexOf("  verify:"),
    verify.indexOf("  stage-alias:"),
  );
  const aliasBlock = verify.slice(verify.indexOf("  stage-alias:"));
  // The existing repository secret (release.yml's receipt gate today).
  expect(verifyBlock).toContain(
    "secrets.E2E_RECEIPT_READ_TOKEN || secrets.GITHUB_TOKEN",
  );
  expect(aliasBlock).not.toContain("E2E_RECEIPT_READ_TOKEN");
});

test("the staging run uploads its tarballs with at least 30 days retention", async () => {
  const { release } = await workflows();
  const retentions = [...release.matchAll(/retention-days:\s*(\d+)/g)].map(
    (match) => Number(match[1]),
  );
  expect(retentions).toHaveLength(1);
  expect(retentions[0]).toBeGreaterThanOrEqual(30);
  expect(release).toContain("name: release-candidate-bundle");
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
// of them must redden exactly one test.
test("run proof: the run's path must be release.yml", async () => {
  const { verify } = await workflows();
  expect(verify).toContain('[ "$path" = ".github/workflows/release.yml" ]');
  expect(verify).toContain("not .github/workflows/release.yml; refusing");
});

test("run proof: the run's event must be workflow_dispatch", async () => {
  const { verify } = await workflows();
  expect(verify).toContain('[ "$event" = "workflow_dispatch" ]');
  expect(verify).toContain("not workflow_dispatch; refusing");
});

test("run proof: the run's head repository must be this repository", async () => {
  const { verify } = await workflows();
  expect(verify).toContain('[ "$repo" = "${GITHUB_REPOSITORY}" ]');
  expect(verify).toContain("a fork run cannot be the staging run");
});

test("run proof: head_branch must be the tag this run was dispatched at", async () => {
  const { verify } = await workflows();
  expect(verify).toContain('[ "$branch" = "${GITHUB_REF_NAME}" ]');
  expect(verify).toContain("not the release tag");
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
  expect(verify).toContain('[ "$sha" = "$tag_sha" ]');
  expect(verify).toContain("points at ${tag_sha}; refusing");
});

test("run proof: every API failure fails closed", async () => {
  const { verify } = await workflows();
  expect(verify).toContain("could not read run ${RUN_ID} from the API");
  expect(verify).toContain("could not resolve refs/tags/${GITHUB_REF_NAME}");
  expect(verify).toContain("could not dereference annotated tag");
  expect(verify).toContain("could not read the jobs of run ${RUN_ID}");
});

test("release-verify fails closed on the publish job lookup and exposes its SHA", async () => {
  const { verify } = await workflows();
  expect(verify).toContain('select(.name=="publish (npm stage, DEC-331)")');
  expect(verify).toContain("refusing to pass an empty publish result");
  expect(verify).toContain("needs.verify.outputs.sha");
});

test("G3 reads attestations with the 0.6.0 positive control in the same run", async () => {
  const { verify } = await workflows();
  expect(verify).toContain('--control "@opum-ai/lore@0.6.0"');
  expect(verify).toContain("require-attestations.mjs");
});

test("the npm pin is installed with --ignore-scripts", async () => {
  const { release, verify } = await workflows();
  expect(release).toContain("npm install --global npm@12.2.3 --ignore-scripts");
  expect(verify).toContain("npm install --global npm@12.2.3 --ignore-scripts");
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

// --- require-attestations: presence, absence, and a control that must pass ---

const attestation = JSON.stringify([
  {
    url: "https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2flore@0.6.0",
    provenance: { predicateType: "https://slsa.dev/provenance/v1" },
  },
]);

test("every required version and the control carrying attestations passes", async () => {
  const code = await checkAttestations({
    required: ["@opum-ai/tasks@1.0.0"],
    control: "@opum-ai/lore@0.6.0",
    view: async () => attestation,
    log: () => {},
  });
  expect(code).toBe(0);
});

test("a required version with no attestations fails the run", async () => {
  const errors: string[] = [];
  const code = await checkAttestations({
    required: ["@opum-ai/tasks@1.0.0"],
    control: "@opum-ai/lore@0.6.0",
    view: async (args: readonly string[]) =>
      args[1] === "@opum-ai/tasks@1.0.0" ? "" : attestation,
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
    view: async (args: readonly string[]) =>
      args[1] === "@opum-ai/lore@0.6.0" ? "" : attestation,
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

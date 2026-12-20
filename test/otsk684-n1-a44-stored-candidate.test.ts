import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  RECEIPT_PLATFORM_NAMES,
  registryIntegrity,
  tarballBindingProblems,
  verifyPlatformsAgainstReceipt,
} from "../scripts/qualification/bundle-integrity.mjs";
import { recordDistTags } from "../scripts/qualification/dist-tag-record.mjs";
import { REGISTRY_PINS } from "../scripts/qualification/registry-visibility.mjs";
import {
  CANDIDATE_NAMES,
  PLATFORM_NAMES,
  a44Problems,
  candidateRunProblems,
  receiptIdentityProblems,
  stagingContextProblems,
  tagBindingProblems,
} from "../scripts/qualification/stored-candidate-binding.mjs";
import {
  planPromotion,
  RECORD_KIND,
  RELEASE_PACKAGES,
} from "../scripts/promote-release.mjs";

/**
 * OTSK-684 N1 and DEC-317 (a47): the stored-candidate promotion route.
 *
 * N1 binds the gate's exported candidate_sha/launcher_integrity/alias_integrity
 * to the plan tarball, the candidate receipt rows and npm's six platform
 * integrities before any dist-tag add, and rebinds plan/finalize from the rc
 * repack shape to the X stored-candidate shape.
 *
 * DEC-317 (a47) supersedes (a44)'s proper-ancestor allowance: the release run's
 * head M MUST EQUAL the candidate commit S. The tag goes at S, the candidate
 * run head is S, M == S is required by name (a proper ancestor refuses), M is
 * reachable from origin/main, and G3's --source-commit is the receipt's S
 * (which equals M).
 */

const VERSION = "1.0.0";
const S = "a".repeat(40);
const M = "b".repeat(40);
const REPO = "opum-ai/opum-tasks";
const RUN_ID = 50530920741;
const CANDIDATE_WORKFLOW = ".github/workflows/release.yml";
const repo = join(import.meta.dir, "..");
const promotePath = join(repo, ".github", "workflows", "release-promote.yml");

const integrityOf = (name: string) =>
  `sha512-${createHash("sha512").update(name).digest("base64")}`;
const filenameOf = (name: string, version = VERSION) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
const row = (name: string, version = VERSION) => ({
  name,
  version,
  filename: filenameOf(name, version),
  integrity: integrityOf(name),
});
const baseRows = () => CANDIDATE_NAMES.map((name) => row(name));
const candidateReceipt = (overrides: Record<string, unknown> = {}) => ({
  repository: REPO,
  workflow: CANDIDATE_WORKFLOW,
  run_id: RUN_ID,
  run_attempt: 1,
  ref: "refs/heads/dev",
  sha: S,
  rc: 1,
  tarballs: baseRows(),
  ...overrides,
});
const candidateRun = (overrides: Record<string, unknown> = {}) => ({
  id: RUN_ID,
  path: CANDIDATE_WORKFLOW,
  head_repository: { full_name: REPO },
  event: "workflow_dispatch",
  status: "completed",
  conclusion: "success",
  head_sha: S,
  head_branch: "dev",
  run_attempt: 1,
  ...overrides,
});

const job = (workflow: string, name: string): string => {
  const start = workflow.indexOf(`\n  ${name}:`);
  if (start === -1) throw new Error(`no job named ${name}`);
  const rest = workflow.slice(start + 1);
  const afterHeaderLine = rest.indexOf("\n") + 1;
  const match = /^ {2}[a-z][a-z-]*:$/m.exec(rest.slice(afterHeaderLine));
  return match ? rest.slice(0, afterHeaderLine + match.index) : rest;
};

const refusedWith = (label: string, problems: string[], needle: RegExp) => {
  expect(problems.length, `${label}: nothing refused`).toBeGreaterThan(0);
  expect(problems.join("\n"), label).toMatch(needle);
};

// --- workflow paths: gate exports, a44 proofs, plan and finalize ------------

test("N1: the gate exports candidate_sha, candidate_run_id, candidate_rc, launcher_integrity and alias_integrity", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const gate = job(workflow, "gate");
  for (const name of [
    "candidate_sha",
    "candidate_run_id",
    "candidate_rc",
    "launcher_integrity",
    "alias_integrity",
  ])
    expect(gate).toContain(`${name}: \${{ steps.candidate.outputs.${name} }}`);
  // sha and version are kept.
  expect(gate).toContain("sha: ${{ steps.staging.outputs.sha }}");
  expect(gate).toContain("version: ${{ steps.version.outputs.version }}");
});

test("a47: the gate reads the candidate run, passes the a44/a47 flags, and delegates the M == S proof to the binding", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const gate = job(workflow, "gate");
  // checkout keeps persist-credentials: false and gains full history; no new
  // checkout is added to the workflow.
  expect(gate).toContain("fetch-depth: 0");
  expect(gate).toContain("persist-credentials: false");
  expect(gate).toContain("git fetch origin main");
  expect(workflow.split("uses: actions/checkout@").length - 1).toBe(3);
  // Candidate run record at receipt.run_id and the a44 flags.
  expect(gate).toContain('--candidate-run "$candidate_run_file"');
  expect(gate).toContain('--tag-sha "${TAG_SHA}"');
  expect(gate).toContain('--reachable-from "${STAGING_SHA}"');
  expect(gate).toContain("--head-reachable-from origin/main");
  expect(gate).toContain("TAG_SHA: ${{ steps.staging.outputs.tag_sha }}");
  expect(gate).toContain("actions/runs/${candidate_run_id}");
  expect(gate).toContain("jq -r '.run_id // empty' \"$receipt\"");
  // DEC-317 (a47): tag at S and M == S are proved in stored-candidate-binding
  // (tagBindingProblems / headBindingProblems), not by a shell equality in the
  // staging step; head_branch is still not the release tag name.
  expect(gate).not.toContain('[ "$branch" = "${GITHUB_REF_NAME}" ]');
  // The fork/repository/event/path/publish-job-success clauses stay.
  expect(gate).toContain("a fork run cannot be the staging run");
  expect(gate).toContain("workflow_dispatch");
  expect(gate).toContain(".github/workflows/release.yml");
  expect(gate).toContain(
    "publish (npm stage, DEC-331 -- credential job, no repository code)",
  );
  expect(gate).toContain("publish_conclusion");
});

test("N1/a47: plan downloads the candidate receipt and binds X, rc, S and the gate integrities", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const plan = job(workflow, "plan");
  const promote = job(workflow, "promote");
  expect(plan).toContain("--name release-candidate-receipt");
  expect(plan).toContain("release-candidate-receipt/candidate-receipt.json");
  expect(plan).toContain("stagingContextProblems");
  expect(plan).toContain("receiptIdentityProblems");
  // staging-context X accepted / X-rc.N refused via the helper; both names
  // stay visible in the workflow.
  expect(plan).toContain("launcherVersion");
  expect(plan).toContain("aliasVersion");
  expect(plan).toContain(
    "CANDIDATE_SHA: ${{ needs.gate.outputs.candidate_sha }}",
  );
  expect(plan).not.toContain("${VERSION}-rc.");
  expect(plan).not.toContain("${VERSION}-rc.${LAUNCHER_RC}");
  // The tarball binds to the receipt row AND the gate's exported integrity.
  expect(plan).toContain("tarballBindingProblems");
  expect(plan).toContain(
    "LAUNCHER_INTEGRITY: ${{ needs.gate.outputs.launcher_integrity }}",
  );
  expect(plan).toContain(
    "ALIAS_INTEGRITY: ${{ needs.gate.outputs.alias_integrity }}",
  );
  // dist-tag-record uses the stored-candidate mode.
  expect(plan).toContain("--stored-candidate");
  // The six-platform registry integrity read runs in plan (promote only), and
  // plan stops promote before the six npm dist-tag add calls.
  const registryReadAt = plan.indexOf("bundle-integrity.mjs");
  expect(registryReadAt).toBeGreaterThan(-1);
  expect(plan).toContain("if: inputs.phase == 'promote'");
  expect(plan).toContain('--receipt "$CANDIDATE_RECEIPT" --version "$VERSION"');
  expect(promote).toContain("needs: [gate, plan]");
  expect(promote).not.toContain("bundle-integrity");
  expect(promote).not.toContain("node scripts/");
  expect(workflow.indexOf("bundle-integrity.mjs")).toBeLessThan(
    workflow.indexOf(
      "for target in darwin-arm64 darwin-x64 linux-arm64 linux-x64 win32-arm64 win32-x64; do",
    ),
  );
});

test("N1/a47: finalize binds the receipt S and rc, reads X in stored-candidate mode, and passes S to G3", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const finalize = job(workflow, "finalize");
  expect(finalize).toContain("--name release-candidate-receipt");
  expect(finalize).toContain(
    "release-candidate-receipt/candidate-receipt.json",
  );
  expect(finalize).toContain("receiptIdentityProblems");
  expect(finalize).toContain("stagingContextProblems");
  expect(finalize).toContain("launcherVersion");
  expect(finalize).toContain("aliasVersion");
  expect(finalize).not.toContain("${VERSION}-rc.${LAUNCHER_RC}");
  expect(finalize).not.toContain("${VERSION}-rc.");
  // Its own a47 proofs: tag at S, M == S by name, M from origin/main.
  expect(finalize).toContain("fetch-depth: 0");
  expect(finalize).toContain("git fetch origin main");
  expect(finalize).toContain('[ "$RELEASE_SHA" = "$candidate_sha" ]');
  expect(finalize).toContain(
    "the release run's head M must equal the candidate commit S (DEC-317 (a47))",
  );
  expect(finalize).not.toContain(
    'git merge-base --is-ancestor "$candidate_sha" "$RELEASE_SHA"',
  );
  expect(finalize).toContain(
    'git merge-base --is-ancestor "$RELEASE_SHA" origin/main',
  );
  expect(finalize).toContain('[ "$TAG_SHA" = "$candidate_sha" ]');
  expect(finalize).toContain("the tag goes at S (DEC-317 (a47))");
  // bundle-integrity reads launcher and alias at X on the stored-candidate route.
  expect(finalize).toContain(
    'bundle-integrity.mjs --bundle candidate --version "$VERSION" --stored-candidate',
  );
  // G3 takes --source-commit from the receipt's S, keeps --mode promoted and
  // the eight --require specs, and never uses PROVEN_SHA.
  expect(finalize).toContain('--source-commit "${CANDIDATE_SHA}"');
  expect(finalize).toContain(
    "CANDIDATE_SHA: ${{ steps.candidate.outputs.candidate_sha }}",
  );
  expect(finalize).not.toContain("PROVEN_SHA");
  expect(finalize).toContain("--mode promoted");
  const g3 = finalize.slice(finalize.indexOf("require-attestations.mjs"));
  const specs = [
    ...g3.matchAll(/--require "(@opum-ai\/[^"@]+)@\$\{VERSION\}"/g),
  ].map((match) => match[1]);
  expect(specs).toHaveLength(8);
});

// --- a44 helper rows ---------------------------------------------------------

const gitRun =
  (statusByPair: Record<string, number>) => (args: readonly string[]) => ({
    status: statusByPair[`${args[2]} ${args[3]}`] ?? 1,
  });

test("a47 rows: only S == M is accepted; proper-ancestor, unrelated and descendant S refuse by equality, M-unreachable and wrong-tag refuse", () => {
  const accepted = (
    releaseSha: string,
    tagSha: string,
    statuses: Record<string, number>,
  ) =>
    a44Problems({
      receipt: candidateReceipt(),
      releaseSha,
      tagSha,
      run: gitRun(statuses),
    });
  expect(accepted(S, S, { [`${S} ${S}`]: 0, [`${S} origin/main`]: 0 })).toEqual(
    [],
  );
  // DEC-317 (a47): a proper-ancestor S of M now refuses by name.
  const properAncestor = accepted(M, S, {
    [`${S} ${M}`]: 0,
    [`${M} origin/main`]: 0,
  });
  refusedWith("proper ancestor S of M", properAncestor, /\(a47\)/);
  refusedWith(
    "proper ancestor S of M",
    properAncestor,
    /M must equal the candidate commit S/,
  );
  // Unrelated S and a descendant S refuse by the same equality rule, not the
  // superseded ancestor message.
  for (const label of ["unrelated S", "descendant S"]) {
    const problems = accepted(M, S, {
      [`${S} ${M}`]: 1,
      [`${M} origin/main`]: 0,
    });
    refusedWith(label, problems, /\(a47\)/);
    refusedWith(label, problems, /M must equal the candidate commit S/);
    expect(problems.join("\n"), label).not.toMatch(/ancestor of or equal to/);
  }
  // M not reachable from origin/main: releaseSha S == receipt S so the only
  // refusal is reachability.
  refusedWith(
    "M not reachable from origin/main",
    accepted(S, S, { [`${S} ${S}`]: 0, [`${S} origin/main`]: 1 }),
    /M, the release run head, .* is not reachable from origin\/main/,
  );
  // The tag resolves to M rather than S (with M == S otherwise valid).
  refusedWith(
    "tag != S",
    accepted(S, M, { [`${S} ${S}`]: 0, [`${S} origin/main`]: 0 }),
    /the tag goes at S/,
  );
  expect(tagBindingProblems(S, S)).toEqual([]);
  refusedWith("tag helper mismatch", tagBindingProblems(M, S), /points at/);
  refusedWith("tag helper mismatch", tagBindingProblems(M, S), /\(a47\)/);
});

test("candidate run rows: head mismatch and every other run fact refuse", () => {
  const receipt = candidateReceipt();
  expect(
    candidateRunProblems(candidateRun(), { repository: REPO, receipt }),
  ).toEqual([]);
  const red: Array<[string, unknown, RegExp]> = [
    ["not an object", null, /not an object/],
    [
      "path",
      candidateRun({ path: ".github/workflows/release-verify.yml" }),
      /was created by/,
    ],
    [
      "repository",
      candidateRun({ head_repository: { full_name: "opum-ai/fork" } }),
      /head repository/,
    ],
    ["event", candidateRun({ event: "push" }), /triggered by/],
    ["status", candidateRun({ status: "in_progress" }), /has status/],
    ["conclusion", candidateRun({ conclusion: "failure" }), /concluded/],
    ["head_sha", candidateRun({ head_sha: M }), /ran at/],
    ["head_branch", candidateRun({ head_branch: "main" }), /ref branch/],
    ["run_attempt", candidateRun({ run_attempt: 2 }), /run_attempt/],
    ["run id", candidateRun({ id: 77 }), /run_id/],
  ];
  for (const [label, fixture, needle] of red)
    refusedWith(
      label,
      candidateRunProblems(fixture, { repository: REPO, receipt }),
      needle,
    );
});

test("receipt identity and staging context: X accepted, rc or a wrong S/rc refused", () => {
  expect(
    stagingContextProblems(
      { launcherVersion: VERSION, aliasVersion: VERSION },
      { version: VERSION },
    ),
  ).toEqual([]);
  refusedWith(
    "launcher rc",
    stagingContextProblems(
      { launcherVersion: `${VERSION}-rc.1`, aliasVersion: VERSION },
      { version: VERSION },
    ),
    /launcherVersion is .*1\.0\.0-rc\.1/,
  );
  refusedWith(
    "alias rc",
    stagingContextProblems(
      { launcherVersion: VERSION, aliasVersion: `${VERSION}-rc.1` },
      { version: VERSION },
    ),
    /aliasVersion is .*1\.0\.0-rc\.1/,
  );
  expect(
    receiptIdentityProblems(candidateReceipt(), {
      version: VERSION,
      launcherRc: 1,
      candidateSha: S,
    }),
  ).toEqual([]);
  refusedWith(
    "rc mismatch",
    receiptIdentityProblems(candidateReceipt({ rc: 2 }), {
      version: VERSION,
      launcherRc: 1,
    }),
    /names rc 2/,
  );
  refusedWith(
    "gate candidate_sha mismatch",
    receiptIdentityProblems(candidateReceipt(), {
      version: VERSION,
      candidateSha: M,
    }),
    /not the gate's candidate_sha/,
  );
  refusedWith(
    "invalid S",
    receiptIdentityProblems(candidateReceipt({ sha: "not-a-sha" }), {
      version: VERSION,
    }),
    /40-hex candidate commit/,
  );
  refusedWith(
    "rc row in receipt",
    receiptIdentityProblems(
      candidateReceipt({
        tarballs: baseRows().map((r) => row(r.name, `${VERSION}-rc.1`)),
      }),
      { version: VERSION },
    ),
    /is not this release's 1\.0\.0/,
  );
});

// --- N1 plan tarball binding and six-platform registry integrity -------------

test("N1 tarball binding: computed sha512 must equal the receipt row AND the gate's launcher/alias integrity", () => {
  const receipt = candidateReceipt();
  const launcherFilename = filenameOf("@opum-ai/tasks");
  const aliasFilename = filenameOf("@opum-ai/quest");
  const launcherIntegrity = integrityOf("@opum-ai/tasks");
  const aliasIntegrity = integrityOf("@opum-ai/quest");
  expect(
    tarballBindingProblems({
      filename: launcherFilename,
      sha512: launcherIntegrity,
      receipt,
      phase: "promote",
      version: VERSION,
      launcherIntegrity,
      aliasIntegrity,
    }),
  ).toEqual([]);
  expect(
    tarballBindingProblems({
      filename: aliasFilename,
      sha512: aliasIntegrity,
      receipt,
      phase: "alias",
      version: VERSION,
      launcherIntegrity,
      aliasIntegrity,
    }),
  ).toEqual([]);
  refusedWith(
    "sha512 != receipt row",
    tarballBindingProblems({
      filename: launcherFilename,
      sha512: "sha512-different",
      receipt,
      phase: "promote",
      version: VERSION,
      launcherIntegrity,
      aliasIntegrity,
    }),
    /hashes to sha512-different, not the candidate receipt row/,
  );
  refusedWith(
    "receipt row != gate launcher_integrity",
    tarballBindingProblems({
      filename: launcherFilename,
      sha512: launcherIntegrity,
      receipt,
      phase: "promote",
      version: VERSION,
      launcherIntegrity: "sha512-gate-other",
      aliasIntegrity,
    }),
    /not the gate's promote integrity/,
  );
  refusedWith(
    "missing row",
    tarballBindingProblems({
      filename: "opum-ai-quest-9.9.9.tgz",
      sha512: launcherIntegrity,
      receipt,
      phase: "promote",
      version: VERSION,
      launcherIntegrity,
      aliasIntegrity,
    }),
    /carries no row/,
  );
});

test("N1 registry read: npm view uses REGISTRY_PINS and the six platforms at X", async () => {
  const calls: string[][] = [];
  const value = await registryIntegrity("@opum-ai/tasks-linux-x64", VERSION, {
    execFile: async (_command: string, args: readonly string[]) => {
      calls.push([...args]);
      return {
        stdout: `${integrityOf("@opum-ai/tasks-linux-x64")}\n`,
        stderr: "",
      };
    },
  });
  expect(value).toBe(integrityOf("@opum-ai/tasks-linux-x64"));
  expect(calls).toEqual([
    [
      "view",
      `@opum-ai/tasks-linux-x64@${VERSION}`,
      "dist.integrity",
      ...REGISTRY_PINS,
    ],
  ]);
  expect(RECEIPT_PLATFORM_NAMES).toHaveLength(6);
  expect(RECEIPT_PLATFORM_NAMES).toEqual(PLATFORM_NAMES);
});

test("N1 registry integrity: all six platform integrities matching the receipt passes; a mismatch or unreadable read refuses", async () => {
  const receipt = candidateReceipt();
  const readMatching = async (name: string) =>
    receipt.tarballs.find((r) => r.name === name)?.integrity ?? null;
  const asked: string[] = [];
  const ok = await verifyPlatformsAgainstReceipt({
    receipt,
    version: VERSION,
    read: async (name: string) => {
      asked.push(name);
      return readMatching(name);
    },
    sleep: async () => {},
  });
  expect(ok.ok).toBe(true);
  expect(asked).toEqual([...RECEIPT_PLATFORM_NAMES]);

  const mismatch = await verifyPlatformsAgainstReceipt({
    receipt,
    version: VERSION,
    read: async (name: string) =>
      name === "@opum-ai/tasks-win32-x64" ? "sha512-wrong" : readMatching(name),
    sleep: async () => {},
  });
  expect(mismatch.ok).toBe(false);
  expect(mismatch.problems).toEqual([
    "@opum-ai/tasks-win32-x64@1.0.0: npm serves sha512-wrong, the candidate receipt binds " +
      integrityOf("@opum-ai/tasks-win32-x64"),
  ]);

  let sleeps = 0;
  const unreadable = await verifyPlatformsAgainstReceipt({
    receipt,
    version: VERSION,
    attempts: 3,
    read: async (name: string) =>
      name === "@opum-ai/tasks-darwin-arm64" ? null : readMatching(name),
    sleep: async () => {
      sleeps += 1;
    },
  });
  expect(unreadable.ok).toBe(false);
  expect(sleeps).toBe(2);
  expect(unreadable.problems[0]).toContain("no dist.integrity");

  let calls = 0;
  const recovered = await verifyPlatformsAgainstReceipt({
    receipt,
    version: VERSION,
    attempts: 3,
    read: async (name: string) => {
      if (name !== "@opum-ai/tasks-darwin-arm64") return readMatching(name);
      calls += 1;
      return calls < 2 ? null : readMatching(name);
    },
    sleep: async () => {},
  });
  expect(recovered.ok).toBe(true);
  expect(calls).toBe(2);

  refusedWith(
    "receipt missing platform row",
    (
      await verifyPlatformsAgainstReceipt({
        receipt: candidateReceipt({
          tarballs: baseRows().filter(
            (r) => r.name !== "@opum-ai/tasks-linux-arm64",
          ),
        }),
        version: VERSION,
        read: async () => null,
        sleep: async () => {},
      })
    ).problems,
    /carries no row/,
  );
});

// --- stored-candidate dist-tag-record / planPromotion ------------------------

const storedCandidateTags = () => {
  const tags: Record<string, Record<string, string>> = {};
  for (const name of RELEASE_PACKAGES)
    tags[name] =
      name === "@opum-ai/tasks" || name === "@opum-ai/quest"
        ? { latest: "0.9.0" }
        : { "release-candidate": VERSION, latest: "0.9.0" };
  return tags;
};
const rcTags = () => {
  const tags = storedCandidateTags();
  tags["@opum-ai/tasks"] = {
    "release-candidate": `${VERSION}-rc.1`,
    latest: "0.9.0",
  };
  tags["@opum-ai/quest"] = {
    "release-candidate": `${VERSION}-rc.1`,
    latest: "0.9.0",
  };
  return tags;
};

test("dist-tag-record stored-candidate mode: six platforms at X, launcher/alias not required under release-candidate, launcherVersion X", async () => {
  const ok = await planPromotion({
    version: VERSION,
    launcherVersion: VERSION,
    storedCandidate: true,
    readTags: async (name: string) => storedCandidateTags()[name],
  });
  expect(ok.ok).toBe(true);
  if (ok.ok)
    expect(ok.record.packages.map((p) => p.name)).toEqual([
      ...RELEASE_PACKAGES,
    ]);

  const rcRefused = await planPromotion({
    version: VERSION,
    launcherVersion: `${VERSION}-rc.1`,
    storedCandidate: true,
    readTags: async (name: string) => storedCandidateTags()[name],
  });
  expect(rcRefused.ok).toBe(false);
  if (!rcRefused.ok)
    expect(rcRefused.problems.join("\n")).toContain(
      `stages the launcher at X (${VERSION})`,
    );

  const platformBad = storedCandidateTags();
  platformBad["@opum-ai/tasks-darwin-arm64"] = {
    "release-candidate": "0.9.9",
    latest: "0.9.0",
  };
  const platformRefused = await planPromotion({
    version: VERSION,
    launcherVersion: VERSION,
    storedCandidate: true,
    readTags: async (name: string) => platformBad[name],
  });
  expect(platformRefused.ok).toBe(false);
  if (!platformRefused.ok)
    expect(platformRefused.problems.join("\n")).toContain(
      '@opum-ai/tasks-darwin-arm64: release-candidate is "0.9.9"',
    );

  // The rc default is unchanged: launcher and alias still need their rc.
  const rcPlan = await planPromotion({
    version: VERSION,
    launcherVersion: `${VERSION}-rc.1`,
    readTags: async (name: string) => rcTags()[name],
  });
  expect(rcPlan.ok).toBe(true);
  const defaultRefused = await planPromotion({
    version: VERSION,
    launcherVersion: `${VERSION}-rc.1`,
    readTags: async (name: string) => storedCandidateTags()[name],
  });
  expect(defaultRefused.ok).toBe(false);
  if (!defaultRefused.ok)
    expect(defaultRefused.problems.join("\n")).toContain(
      "@opum-ai/tasks: release-candidate is null, not 1.0.0-rc.1",
    );
});

test("dist-tag-record passes the explicit stored-candidate mode to planPromotion and records the same shape", async () => {
  let captured: unknown;
  const record = {
    schemaVersion: 1 as const,
    kind: RECORD_KIND,
    version: VERSION,
    recordedAt: "2026-12-19T00:00:00.000Z",
    packages: RELEASE_PACKAGES.map((name) => ({
      name,
      priorLatest: "0.9.0",
    })),
  };
  const written: { path?: string; data?: string } = {};
  const code = await recordDistTags({
    recordPath: "promotion-record.json",
    version: VERSION,
    launcherVersion: VERSION,
    storedCandidate: true,
    plan: async (options) => {
      captured = options;
      return { ok: true, record };
    },
    write: async (path: string, data: string) => {
      written.path = path;
      written.data = data;
    },
    log: () => {},
    error: () => {},
  });
  expect(code).toBe(0);
  expect(captured).toEqual({
    version: VERSION,
    launcherVersion: VERSION,
    storedCandidate: true,
  });
  expect(written.path).toBe("promotion-record.json");
  expect(JSON.parse(written.data ?? "{}").kind).toBe(RECORD_KIND);
});

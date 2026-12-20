import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { CANDIDATE_NAMES as RECEIPT_CANDIDATE_NAMES } from "../scripts/candidate-receipt.mjs";
import {
  evaluateCandidatePairReceipt,
  PAIR_RECEIPT_KIND,
  requireCandidatePairQualification,
  candidateTarballNames,
} from "../scripts/qualification/pair-receipt.mjs";
import {
  ALIAS_NAME,
  CANDIDATE_NAMES,
  CANDIDATE_RECEIPT_ARTIFACT,
  CANDIDATE_RECEIPT_FILE,
  CANDIDATE_STAGE_JOB_NAME,
  LAUNCHER_NAME,
  a44Problems,
  candidateBindingFromReceipt,
  headBindingProblems,
  stageJobProblems,
} from "../scripts/qualification/stored-candidate-binding.mjs";

/**
 * OTSK-614 RULING 9 (DEC-317 (a38)): the release-promote gate binds the
 * release run's stored-candidate stage job (concluded success) and its
 * retained candidate-receipt artifact (S, the candidate run, launcher X and
 * the X-alias integrity). Every check has a green row and a red row; the
 * mutants below drop one check each and prove the predicted rows flip.
 */

const VERSION = "1.0.0";
const S = "a".repeat(40);
const REPO = "opum-ai/opum-tasks";
const CANDIDATE_RUN = 50530920741;
const RECEIPT_WORKFLOW = ".github/workflows/release.yml";

const integrityOf = (name: string) =>
  `sha512-${createHash("sha512").update(name).digest("base64")}`;

const filenameOf = (name: string, version = VERSION) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

interface Row {
  name: string;
  version: string;
  filename: string;
  integrity: string;
  [key: string]: unknown;
}

const row = (name: string, version = VERSION): Row => ({
  name,
  version,
  filename: filenameOf(name, version),
  integrity: integrityOf(name),
});

const baseRows = (): Row[] => CANDIDATE_NAMES.map((name) => row(name));

function receipt(overrides: Record<string, unknown> = {}) {
  return {
    repository: REPO,
    workflow: RECEIPT_WORKFLOW,
    run_id: CANDIDATE_RUN,
    run_attempt: 1,
    ref: "refs/heads/dev",
    sha: S,
    rc: 1,
    tarballs: baseRows(),
    ...overrides,
  };
}

const stage = (conclusion: unknown) => ({
  name: CANDIDATE_STAGE_JOB_NAME,
  conclusion,
});
const jobsPayload = (...jobs: unknown[]) => ({
  total_count: jobs.length,
  jobs,
});

const bindingProblems = (
  fixture: unknown,
  options?: Parameters<typeof candidateBindingFromReceipt>[1],
) => candidateBindingFromReceipt(fixture, options).problems;

const refusedWith = (
  label: string,
  problems: string[],
  needle: string | RegExp,
) => {
  expect(problems.length, `${label}: nothing refused`).toBeGreaterThan(0);
  expect(problems.join("\n"), label).toMatch(needle);
};

// --- the names fixed jointly with OTSK-665 ----------------------------------

test("the jointly-fixed names are the pinned constants and the eight names match candidate-receipt", () => {
  expect(CANDIDATE_STAGE_JOB_NAME).toBe(
    "stage from a stored candidate (verify; no credential)",
  );
  expect(CANDIDATE_RECEIPT_ARTIFACT).toBe("release-candidate-receipt");
  expect(CANDIDATE_RECEIPT_FILE).toBe("candidate-receipt.json");
  // Positive control: the local name set is the same eight names the candidate
  // receipt pins, so the gate cannot drift from the receipt contract.
  expect([...CANDIDATE_NAMES]).toEqual([...RECEIPT_CANDIDATE_NAMES]);
  expect(CANDIDATE_NAMES).toContain(LAUNCHER_NAME);
  expect(CANDIDATE_NAMES).toContain(ALIAS_NAME);
  // The pair receipt's candidate-route names are all eight at X, no rc.
  expect(candidateTarballNames(VERSION)).toEqual(
    CANDIDATE_NAMES.map((name) => filenameOf(name)),
  );
});

// --- the release run's stored-candidate stage job ---------------------------

test("stage job rows: only one stored-candidate stage job concluded success passes", () => {
  expect(
    stageJobProblems(
      jobsPayload({ name: "publish", conclusion: "success" }, stage("success")),
    ),
  ).toEqual([]);

  refusedWith(
    "absent job",
    stageJobProblems(jobsPayload({ name: "publish", conclusion: "success" })),
    /no stored-candidate stage job named .*OTSK-665/,
  );
  refusedWith(
    "renamed job",
    stageJobProblems(
      jobsPayload({ name: "stage from a candidate", conclusion: "success" }),
    ),
    /no stored-candidate stage job named/,
  );
  for (const conclusion of ["skipped", "failure", "cancelled", ""])
    refusedWith(
      `conclusion ${JSON.stringify(conclusion)}`,
      stageJobProblems(jobsPayload(stage(conclusion))),
      /not "success"/,
    );
  refusedWith(
    "duplicate job",
    stageJobProblems(jobsPayload(stage("success"), stage("success"))),
    /expected exactly one/,
  );
  refusedWith(
    "full 100-job page",
    stageJobProblems({
      total_count: 100,
      jobs: Array.from({ length: 100 }, (_, index) => ({
        name: `job-${index}`,
        conclusion: "success",
      })),
    }),
    /100-job page/,
  );
  // A total_count larger than the list (an older attempt's jobs) is not a
  // truncated read: the default filter=latest returns the current attempt.
  expect(
    stageJobProblems({ total_count: 12, jobs: [stage("success")] }),
  ).toEqual([]);
  for (const unreadable of [null, [], "x", {}, { jobs: "x" }])
    expect(stageJobProblems(unreadable).length).toBeGreaterThan(0);
});

// --- the retained candidate receipt -----------------------------------------

test("candidate receipt rows: the valid receipt binds S, the candidate run, launcher X and the X-alias integrity", () => {
  const { problems, binding } = candidateBindingFromReceipt(receipt(), {
    repository: REPO,
    version: VERSION,
    launcherRc: 1,
  });
  expect(problems).toEqual([]);
  expect(binding).not.toBeNull();
  expect(binding?.sha).toBe(S);
  expect(binding?.candidateRunId).toBe(CANDIDATE_RUN);
  expect(binding?.rc).toBe(1);
  expect(binding?.launcherIntegrity).toBe(integrityOf(LAUNCHER_NAME));
  expect(binding?.aliasIntegrity).toBe(integrityOf(ALIAS_NAME));
  expect(Object.keys(binding?.integrities ?? {})).toHaveLength(8);
});

test("candidate receipt red rows: every binding fact refuses when wrong or absent", () => {
  const missingKey: Record<string, unknown> = receipt();
  delete missingKey.rc;
  const red: Array<
    [
      string,
      unknown,
      RegExp,
      Parameters<typeof candidateBindingFromReceipt>[1]?,
    ]
  > = [
    ["not an object", null, /not an object/],
    ["array", [], /not an object/],
    ["extra receipt key", receipt({ extra: 1 }), /receipt keys/],
    ["missing receipt key", missingKey, /receipt keys/],
    [
      "wrong repository",
      receipt({ repository: "opum-ai/other" }),
      /belongs to/,
      { repository: REPO },
    ],
    [
      "wrong workflow",
      receipt({ workflow: ".github/workflows/other.yml" }),
      /workflow is/,
    ],
    ["non-positive run_id", receipt({ run_id: 0 }), /candidate run/],
    ["non-positive run_attempt", receipt({ run_attempt: 0 }), /run_attempt/],
    ["non-branch ref", receipt({ ref: "refs/tags/v1.0.0" }), /branch ref/],
    ["malformed sha", receipt({ sha: "not-a-sha" }), /40-hex candidate commit/],
    ["rc is not positive", receipt({ rc: 0 }), /positive integer N/],
    [
      "seven tarballs",
      receipt({ tarballs: baseRows().slice(0, 7) }),
      /not the 8/,
    ],
    [
      "nine tarballs",
      receipt({ tarballs: [...baseRows(), row("@opum-ai/extra")] }),
      /not a candidate package/,
    ],
    [
      "rc version row",
      receipt({
        tarballs: CANDIDATE_NAMES.map((name) => row(name, `${VERSION}-rc.1`)),
      }),
      /never an rc/,
    ],
    [
      "mixed versions",
      receipt({
        tarballs: baseRows().map((r, i) =>
          i === 0 ? row(r.name, "2.0.0") : r,
        ),
      }),
      /not exactly one release version X/,
    ],
    [
      "missing alias row",
      receipt({ tarballs: baseRows().filter((r) => r.name !== ALIAS_NAME) }),
      /does not bind @opum-ai\/quest/,
    ],
    [
      "missing launcher row",
      receipt({ tarballs: baseRows().filter((r) => r.name !== LAUNCHER_NAME) }),
      /does not bind @opum-ai\/tasks/,
    ],
    [
      "bad alias integrity",
      receipt({
        tarballs: baseRows().map((r) =>
          r.name === ALIAS_NAME ? { ...r, integrity: "sha512-bad value" } : r,
        ),
      }),
      /not sha512/,
    ],
    [
      "wrong filename",
      receipt({
        tarballs: baseRows().map((r) =>
          r.name === LAUNCHER_NAME ? { ...r, filename: "other.tgz" } : r,
        ),
      }),
      /must be named/,
    ],
    [
      "extra row key",
      receipt({ tarballs: baseRows().map((r) => ({ ...r, extra: 1 })) }),
      /row keys/,
    ],
    [
      "partial attestation_id",
      receipt({
        tarballs: baseRows().map((r, i) =>
          i === 0 ? { ...r, attestation_id: "123" } : r,
        ),
      }),
      /attestation_id on 1 of 8/,
    ],
    [
      "bad attestation_id",
      receipt({
        tarballs: baseRows().map((r) => ({ ...r, attestation_id: "bad id" })),
      }),
      /not a GitHub attestation id/,
    ],
  ];
  for (const [label, fixture, needle, options] of red)
    refusedWith(label, bindingProblems(fixture, options), needle);

  // Caller-pinned values: the dispatched launcher_rc and version. Under
  // DEC-317 (a47) the receipt.sha === release run head M binding is enforced by
  // headBindingProblems / a44Problems, not by candidateBindingFromReceipt.
  refusedWith(
    "launcher_rc mismatch",
    bindingProblems(receipt(), {
      repository: REPO,
      version: VERSION,
      launcherRc: 2,
    }),
    /launcher_rc 2/,
  );
  refusedWith(
    "version mismatch",
    bindingProblems(receipt(), { repository: REPO, version: "1.0.1" }),
    /is not this release's 1.0.1/,
  );
});

test("a47: only S == M is accepted; proper-ancestor, unrelated and descendant S refuse by equality", () => {
  const M = "b".repeat(40);
  // The runner answers `git merge-base --is-ancestor <args[2]> <args[3]>`.
  const git =
    (statusByPair: Record<string, number>) => (args: readonly string[]) => ({
      status: statusByPair[`${args[2]} ${args[3]}`] ?? 1,
    });
  const accepted = (releaseSha: string, statusByPair: Record<string, number>) =>
    a44Problems({
      receipt: receipt(),
      releaseSha,
      tagSha: S,
      run: git(statusByPair),
    });
  // S == M.
  expect(accepted(S, { [`${S} ${S}`]: 0, [`${S} origin/main`]: 0 })).toEqual(
    [],
  );
  // DEC-317 (a47): a proper-ancestor S of M is REFUSED by equality; (a44)'s
  // proper-ancestor allowance is gone.
  const properAncestor = accepted(M, {
    [`${S} ${M}`]: 0,
    [`${M} origin/main`]: 0,
  });
  refusedWith("proper ancestor S of M", properAncestor, /\(a47\)/);
  refusedWith(
    "proper ancestor S of M",
    properAncestor,
    /M must equal the candidate commit S/,
  );
  // Unrelated S and a descendant S refuse by the same equality rule.
  for (const label of ["unrelated S", "descendant S"]) {
    const problems = accepted(M, {
      [`${S} ${M}`]: 1,
      [`${M} origin/main`]: 0,
    });
    refusedWith(label, problems, /\(a47\)/);
    refusedWith(label, problems, /M must equal the candidate commit S/);
    expect(problems.join("\n"), label).not.toMatch(/ancestor of or equal to/);
  }
  // M itself not reachable from origin/main: releaseSha S == receipt S so the
  // only refusal is reachability.
  refusedWith(
    "M not reachable from origin/main",
    accepted(S, { [`${S} ${S}`]: 0, [`${S} origin/main`]: 1 }),
    /M, the release run head, .* is not reachable from origin\/main/,
  );
  // The tag must resolve to S, not to M or any other commit (with M == S).
  refusedWith(
    "tag at M not S",
    a44Problems({
      receipt: receipt(),
      releaseSha: S,
      tagSha: M,
      run: git({ [`${S} ${S}`]: 0, [`${S} origin/main`]: 0 }),
    }),
    /the tag goes at S/,
  );
  // headBindingProblems rows: M == S passes; M != S and non-40-hex refuse.
  expect(headBindingProblems(S, S)).toEqual([]);
  refusedWith("M != S", headBindingProblems(M, S), /\(a47\)/);
  refusedWith(
    "M != S",
    headBindingProblems(M, S),
    /M must equal the candidate commit S/,
  );
  refusedWith("bad M", headBindingProblems("short", S), /40-hex commit/);
  refusedWith("bad S", headBindingProblems(S, "short"), /40-hex candidate/);
});

// --- the pair receipt on the stored-candidate route -------------------------

const pairTarballs = (
  edit?: (
    entries: Record<string, { sha256: string; distIntegrity: string }>,
  ) => void,
) => {
  const entries: Record<string, { sha256: string; distIntegrity: string }> = {};
  for (const r of baseRows())
    entries[r.filename] = {
      sha256: "d".repeat(64),
      distIntegrity: r.integrity,
    };
  edit?.(entries);
  return entries;
};

function pairReceipt(
  quest: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) {
  return {
    schemaVersion: 1,
    kind: PAIR_RECEIPT_KIND,
    pair: {
      lore: {
        version: VERSION,
        commit: "b".repeat(40),
        releaseRunId: 7,
        tarballs: {},
      },
      quest: {
        version: VERSION,
        commit: S,
        releaseRunId: CANDIDATE_RUN,
        launcherVersion: VERSION,
        tarballs: pairTarballs(),
        ...quest,
      },
    },
    installedFrom: {
      lore: { source: "registry" },
      quest: { source: "candidate" },
    },
    verdict: "QUALIFIED",
    counts: { pass: 463, fail: 0, blocked: 1 },
    harness: {
      commit: "c".repeat(40),
      commitMeaning:
        "the opum-e2e commit that landed the diff baseline, not the commit that executed the run",
      baseline: "baselines/v0.14.1-pair",
      task: "TASK-188",
    },
    qualifiedAt: "2026-12-20T00:00:00.000Z",
    ...top,
  };
}

const candidateEvidence = () => ({
  sha: S,
  runId: CANDIDATE_RUN,
  integrities: Object.fromEntries(
    baseRows().map((r) => [r.filename, r.integrity]),
  ),
});

const pairVerdict = (doc: unknown) =>
  evaluateCandidatePairReceipt(doc, {
    version: VERSION,
    candidate: candidateEvidence(),
  });

test("candidate pair rows: a properly bound stored-candidate pair receipt passes", () => {
  const verdict = pairVerdict(pairReceipt());
  expect(verdict.problems).toEqual([]);
  expect(verdict.ok).toBe(true);
  // A top-level releaseRunId is accepted where pair.quest carries none.
  const topLevel = pairVerdict(
    pairReceipt({ releaseRunId: undefined }, { releaseRunId: CANDIDATE_RUN }),
  );
  expect(topLevel.problems).toEqual([]);
});

test("candidate pair red rows: commit, releaseRunId, launcher X, no rc alias and the X-alias integrity are each required", () => {
  const aliasName = filenameOf(ALIAS_NAME);
  const rcAlias = filenameOf(ALIAS_NAME, `${VERSION}-rc.1`);
  const red: Array<[string, unknown, RegExp]> = [
    ["not an object", null, /not a JSON object/],
    ["wrong kind", pairReceipt({}, { kind: "other" }), /kind must be/],
    [
      "wrong quest version",
      pairReceipt({ version: "1.0.1" }),
      /pair\.quest\.version/,
    ],
    [
      "wrong lore version",
      pairReceipt(
        {},
        {
          pair: { lore: { version: "1.0.1" }, quest: pairReceipt().pair.quest },
        },
      ),
      /pair\.lore\.version/,
    ],
    [
      "commit not S",
      pairReceipt({ commit: "b".repeat(40) }),
      /not the candidate's S/,
    ],
    [
      "releaseRunId not candidate run",
      pairReceipt({ releaseRunId: 123 }),
      /not the candidate run/,
    ],
    [
      "no releaseRunId",
      pairReceipt({ releaseRunId: undefined }),
      /names no releaseRunId/,
    ],
    [
      "launcherVersion is rc",
      pairReceipt({ launcherVersion: `${VERSION}-rc.1` }),
      /launcher X/,
    ],
    [
      "rc alias named",
      pairReceipt({
        tarballs: {
          ...pairTarballs(),
          [rcAlias]: {
            sha256: "e".repeat(64),
            distIntegrity: integrityOf(ALIAS_NAME),
          },
        },
      }),
      /no rc tarball exists/,
    ],
    [
      "alias tarball missing",
      pairReceipt({
        tarballs: pairTarballs((e) => {
          delete e[aliasName];
        }),
      }),
      /not in the pair receipt/,
    ],
    [
      "alias integrity mismatch",
      pairReceipt({
        tarballs: pairTarballs((e) => {
          e[aliasName] = { ...e[aliasName], distIntegrity: "sha512-other" };
        }),
      }),
      /the candidate receipt binds/,
    ],
    [
      "platform integrity missing",
      pairReceipt({
        tarballs: pairTarballs((e) => {
          e[filenameOf("@opum-ai/tasks-linux-x64")] = {
            sha256: "f".repeat(64),
            distIntegrity: "",
          };
        }),
      }),
      /records no distIntegrity/,
    ],
    [
      "not qualified",
      pairReceipt({}, { verdict: "NOT QUALIFIED" }),
      /not "QUALIFIED"/,
    ],
  ];
  for (const [label, doc, needle] of red)
    refusedWith(label, pairVerdict(doc).problems, needle);
});

test("requireCandidatePairQualification reads the fetched receipt or refuses an unreadable one", async () => {
  const ok = await requireCandidatePairQualification({
    version: VERSION,
    candidate: candidateEvidence(),
    fetch: async () => ({
      doc: pairReceipt(),
      source: "opum-ai/opum-e2e@main:receipts/pair/1.0.0.json",
    }),
  });
  expect(ok.ok).toBe(true);
  const missing = await requireCandidatePairQualification({
    version: VERSION,
    candidate: candidateEvidence(),
    fetch: async () => ({
      doc: null,
      source: "opum-ai/opum-e2e@main:receipts/pair/1.0.0.json",
      error: "404 Not Found",
    }),
  });
  expect(missing.ok).toBe(false);
  expect(missing.problems.join("\n")).toContain("404 Not Found");
});

// --- mutants: drop one check each; exactly the predicted rows flip red -> green

const bindingSource = await readFile(
  join(
    import.meta.dir,
    "..",
    "scripts",
    "qualification",
    "stored-candidate-binding.mjs",
  ),
  "utf8",
);
const pairSource = await readFile(
  join(import.meta.dir, "..", "scripts", "qualification", "pair-receipt.mjs"),
  "utf8",
);

async function importMutantFromTmp(source: string, name: string) {
  const dir = await mkdtemp(join(tmpdir(), "otsk614-mutant-"));
  const file = join(dir, `${name}.mjs`);
  await writeFile(file, source);
  try {
    return (await import(pathToFileURL(file).href)) as {
      stageJobProblems: typeof stageJobProblems;
      candidateBindingFromReceipt: typeof candidateBindingFromReceipt;
      a44Problems: typeof a44Problems;
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function importPairMutant(source: string, name: string) {
  // Written beside the source, not in os.tmpdir(): it imports its sibling
  // modules relatively. Removed in the finally, so the tree is left clean.
  const file = join(
    import.meta.dir,
    "..",
    "scripts",
    "qualification",
    `.pair-receipt.mutant-${process.pid}-${name}.mjs`,
  );
  await writeFile(file, source);
  try {
    return (await import(pathToFileURL(file).href)) as {
      evaluateCandidatePairReceipt: typeof evaluateCandidatePairReceipt;
    };
  } finally {
    await rm(file, { force: true });
  }
}

test("mutant M1 (drop the stage-job conclusion check): predicted skipped/failure/no-conclusion flip green, absent and duplicate stay refused", async () => {
  const mutantSource = bindingSource.replace(
    'if (conclusion !== "success")',
    "if (false)",
  );
  expect(mutantSource).not.toBe(bindingSource);
  const mutant = await importMutantFromTmp(mutantSource, "m1");
  const cases: Array<[string, unknown]> = [
    ["success", jobsPayload(stage("success"))],
    ["skipped", jobsPayload(stage("skipped"))],
    ["failure", jobsPayload(stage("failure"))],
    ["no conclusion", jobsPayload(stage(""))],
    ["absent", jobsPayload({ name: "publish", conclusion: "success" })],
    ["duplicate", jobsPayload(stage("success"), stage("success"))],
  ];
  const flipped = cases
    .filter(([, jobs]) => stageJobProblems(jobs).length > 0)
    .filter(([, jobs]) => mutant.stageJobProblems(jobs).length === 0)
    .map(([label]) => label);
  // PREDICTION: exactly skipped, failure and no conclusion flip green.
  expect(flipped).toEqual(["skipped", "failure", "no conclusion"]);
});

test("mutant M2 (drop the a47 reachability check): predicted only unreachable-M flips green; M != S stays refused by the equality check", async () => {
  const mutantSource = bindingSource.replace("if (status !== 0)", "if (false)");
  expect(mutantSource).not.toBe(bindingSource);
  const mutant = await importMutantFromTmp(mutantSource, "m2");
  const M = "b".repeat(40);
  const git =
    (statusByPair: Record<string, number>) => (args: readonly string[]) => ({
      status: statusByPair[`${args[2]} ${args[3]}`] ?? 1,
    });
  const cases: Array<[string, Parameters<typeof a44Problems>[0]]> = [
    [
      "valid S == M",
      {
        receipt: receipt(),
        releaseSha: S,
        tagSha: S,
        run: git({ [`${S} ${S}`]: 0, [`${S} origin/main`]: 0 }),
      },
    ],
    [
      "proper ancestor S of M",
      {
        receipt: receipt(),
        releaseSha: M,
        tagSha: S,
        run: git({ [`${S} ${M}`]: 0, [`${M} origin/main`]: 0 }),
      },
    ],
    [
      "M not reachable from origin/main",
      {
        receipt: receipt(),
        releaseSha: S,
        tagSha: S,
        run: git({ [`${S} ${S}`]: 0, [`${S} origin/main`]: 1 }),
      },
    ],
    [
      "tag not S",
      {
        receipt: receipt(),
        releaseSha: S,
        tagSha: M,
        run: git({ [`${S} ${S}`]: 0, [`${S} origin/main`]: 0 }),
      },
    ],
  ];
  const flipped = cases
    .filter(([, options]) => a44Problems(options).length > 0)
    .filter(([, options]) => mutant.a44Problems(options).length === 0)
    .map(([label]) => label);
  // PREDICTION: exactly the git-status refusal row flips green; every S != M
  // row stays refused by the equality check regardless of git status.
  expect(flipped).toEqual(["M not reachable from origin/main"]);
  // A proper ancestor is REFUSED before and after the mutation.
  const properAncestor = cases[1][1];
  const before = a44Problems(properAncestor);
  const after = mutant.a44Problems(properAncestor);
  expect(before.length).toBeGreaterThan(0);
  expect(before.join("\n")).toMatch(/\(a47\)/);
  expect(before.join("\n")).toMatch(/M must equal the candidate commit S/);
  expect(after.length).toBeGreaterThan(0);
  expect(after.join("\n")).toMatch(/M must equal the candidate commit S/);
});

test("mutant M3 (drop the pair-receipt commit check): predicted only the commit-not-S row flips green", async () => {
  const mutantSource = pairSource.replace(
    "if (quest.commit !== candidate.sha)",
    "if (false)",
  );
  expect(mutantSource).not.toBe(pairSource);
  const mutant = await importPairMutant(mutantSource, "m3");
  const cases: Array<[string, unknown]> = [
    ["valid", pairReceipt()],
    ["commit not S", pairReceipt({ commit: "b".repeat(40) })],
    ["releaseRunId wrong", pairReceipt({ releaseRunId: 123 })],
    ["launcher is rc", pairReceipt({ launcherVersion: `${VERSION}-rc.1` })],
  ];
  const flipped = cases
    .filter(([, doc]) => pairVerdict(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateCandidatePairReceipt(doc, {
          version: VERSION,
          candidate: candidateEvidence(),
        }).problems.length === 0,
    )
    .map(([label]) => label);
  // PREDICTION: exactly the commit-not-S row flips green.
  expect(flipped).toEqual(["commit not S"]);
});

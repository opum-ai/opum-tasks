import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  ALIAS,
  evaluateStoredCandidateReceipt,
  expectedCandidateTarballNames,
  RECEIPT_KIND,
  storedCandidateAccountabilityProblems,
  tarballName,
  TRACKER_QUALIFICATION_ROW_NAME,
} from "../scripts/qualification/e2e-receipt.mjs";
import {
  candidateTarballNames,
  evaluateCandidatePairReceipt,
  PAIR_RECEIPT_KIND,
} from "../scripts/qualification/pair-receipt.mjs";

/**
 * OTSK-695 / DEC-317 (a55): the stored-candidate readers must refuse a
 * dry-run document, a receipt missing its harness, counts or qualifiedAt
 * evidence, a verdict other than QUALIFIED, and any aliasSubstitution,
 * launcherSubstitution or override* field anywhere in the document.
 * Refusal and acceptance rows for both readers, plus a mutation control that
 * disables each check and proves exactly its predicted rows flip green.
 */

const X = "1.0.0";
const S = "a".repeat(40);
const CANDIDATE_RUN = 50530920741;
const NAMES = expectedCandidateTarballNames(X);
const ALIAS_FILE = tarballName(ALIAS, X);
const INTEGRITY = `sha512-${"A".repeat(86)}==`;

const integrityOf = (name: string) =>
  `sha512-${createHash("sha512").update(name).digest("base64")}`;

const digests = Object.fromEntries(
  NAMES.map((name, index) => [name, String(index + 1).padStart(64, "0")]),
);

const HARNESS = {
  commit: "c".repeat(40),
  commitMeaning:
    "the opum-e2e commit that landed the diff baseline, not the commit that executed the run",
  baseline: "baselines/v0.14.1-pair",
  task: "TASK-188",
};
const COUNTS = { pass: 463, fail: 0, blocked: 1, notApplicable: 0 };
// OE2E-316: the record opum-e2e writes when the one Tracker row failed. The
// name must be the constant's text letter for letter.
const TRACKER_FAIL = {
  name: TRACKER_QUALIFICATION_ROW_NAME,
  verdict: "FAIL",
  actual: "row 32 FAILED: fixture tasks store differs from task list output",
};
const QUALIFIED_AT = "2026-12-20T15:00:00.000Z";
const OPERATOR_OVERRIDE = {
  by: "jdnewhouse",
  reason: "waived for the test",
  task: "OTSK-695",
  adr: "docs/adr/x.md@abc",
};
const SUBSTITUTION = {
  verdict: "MATCH",
  finalTarball: { filename: ALIAS_FILE, sha256: "d".repeat(64) },
  method: "entry-by-entry",
  mismatches: [],
};

const storedReceipt = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  kind: RECEIPT_KIND,
  product: "quest",
  version: X,
  commit: S,
  releaseRunId: CANDIDATE_RUN,
  runAttempt: 2,
  tarballs: { ...digests },
  launcherVersion: X,
  aliasIntegrity: { filename: ALIAS_FILE, integrity: INTEGRITY },
  verdict: "QUALIFIED",
  counts: { ...COUNTS },
  blocked: [],
  harness: { ...HARNESS },
  diff: {
    against: HARNESS.baseline,
    result: "0 REGRESSED, 1 ADDED, 0 REMOVED",
  },
  qualifiedAt: QUALIFIED_AT,
  ...overrides,
});

const storedFacts = {
  version: X,
  commit: S,
  candidateRunId: CANDIDATE_RUN,
  aliasIntegrity: INTEGRITY,
  tarballs: digests,
};
const evalStored = (doc: unknown) =>
  evaluateStoredCandidateReceipt(doc, storedFacts);

const pairIntegrities = Object.fromEntries(
  NAMES.map((name) => [name, integrityOf(name)]),
);
const pairTarballs = Object.fromEntries(
  NAMES.map((name) => [
    name,
    { sha256: digests[name], distIntegrity: pairIntegrities[name] },
  ]),
);
const candidateEvidence = {
  sha: S,
  runId: CANDIDATE_RUN,
  integrities: pairIntegrities,
};

const pairDoc = (
  questOverrides: Record<string, unknown> = {},
  topOverrides: Record<string, unknown> = {},
) => ({
  schemaVersion: 1,
  kind: PAIR_RECEIPT_KIND,
  pair: {
    lore: {
      version: X,
      commit: "b".repeat(40),
      releaseRunId: 7,
      tarballs: {},
    },
    quest: {
      version: X,
      commit: S,
      releaseRunId: CANDIDATE_RUN,
      launcherVersion: X,
      tarballs: { ...pairTarballs },
      ...questOverrides,
    },
  },
  installedFrom: {
    lore: { source: "registry" },
    quest: { source: "candidate" },
  },
  verdict: "QUALIFIED",
  counts: { ...COUNTS },
  blocked: [],
  harness: { ...HARNESS },
  qualifiedAt: QUALIFIED_AT,
  ...topOverrides,
});
const evalPair = (doc: unknown) =>
  evaluateCandidatePairReceipt(doc, {
    version: X,
    candidate: candidateEvidence,
  });

const refusedWith = (
  label: string,
  result: { ok: boolean; problems: string[] },
  needle: RegExp,
) => {
  expect(result.ok, `${label}: nothing refused`).toBe(false);
  expect(result.problems.join("\n"), label).toMatch(needle);
};

test("acceptance: complete stored-candidate and pair receipts pass; dryRun false and unrelated keys are tolerated", () => {
  const stored = evalStored(storedReceipt());
  expect(stored.problems).toEqual([]);
  expect(stored.ok).toBe(true);
  expect(stored.override).toBeNull();
  expect(evalStored(storedReceipt({ dryRun: false })).ok).toBe(true);
  expect(
    evalStored(storedReceipt({ dryRun: false, unrelated: { note: "ignored" } }))
      .ok,
  ).toBe(true);

  const pair = evalPair(pairDoc());
  expect(pair.problems).toEqual([]);
  expect(pair.ok).toBe(true);
  expect(pair.override).toBeNull();
  expect(evalPair(pairDoc({}, { dryRun: false })).ok).toBe(true);

  // The pair route's eight names are exactly the stored-candidate receipt's.
  expect(candidateTarballNames(X)).toEqual(NAMES);
});

test("(a55) storedCandidateAccountabilityProblems refuses a non-object document without throwing", () => {
  const nonObjects: Array<[string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["array", []],
    ["string", "x"],
    ["number", 42],
  ];
  for (const [label, doc] of nonObjects) {
    const problems = storedCandidateAccountabilityProblems(doc);
    expect(problems.length, label).toBeGreaterThan(0);
    expect(problems, label).toEqual(["receipt is not a JSON object"]);
  }
  expect(storedCandidateAccountabilityProblems(null, "pair receipt")).toEqual([
    "pair receipt is not a JSON object",
  ]);
});

test("(a55) evaluateStoredCandidateReceipt refuses dryRun, missing harness/counts/qualifiedAt, and a non-QUALIFIED verdict", () => {
  const red: Array<[string, unknown, RegExp]> = [
    [
      "dryRun true",
      storedReceipt({ dryRun: true }),
      /carries dryRun true at dryRun.*DEC-317 \(a55\)/,
    ],
    ["dryRun string", storedReceipt({ dryRun: "false" }), /carries dryRun/],
    ["dryRun null", storedReceipt({ dryRun: null }), /carries dryRun/],
    ["dryRun zero", storedReceipt({ dryRun: 0 }), /carries dryRun/],
    [
      "dryRun nested",
      storedReceipt({ harness: { ...HARNESS, dryRun: true } }),
      /carries dryRun true at harness\.dryRun/,
    ],
    [
      "no harness",
      storedReceipt({ harness: undefined }),
      /no complete harness block/,
    ],
    [
      "empty harness",
      storedReceipt({ harness: {} }),
      /no complete harness block/,
    ],
    [
      "harness commit not 40-hex",
      storedReceipt({ harness: { ...HARNESS, commit: "not-hex" } }),
      /no complete harness block/,
    ],
    [
      "harness commit as a list",
      storedReceipt({ harness: { ...HARNESS, commit: ["c".repeat(40)] } }),
      /no complete harness block/,
    ],
    [
      "harness missing commitMeaning",
      storedReceipt({ harness: { ...HARNESS, commitMeaning: "" } }),
      /no complete harness block/,
    ],
    [
      "harness missing baseline",
      storedReceipt({ harness: { ...HARNESS, baseline: "" } }),
      /no complete harness block/,
    ],
    [
      "harness missing task",
      storedReceipt({ harness: { ...HARNESS, task: "" } }),
      /no complete harness block/,
    ],
    [
      "no counts",
      storedReceipt({ counts: undefined }),
      /no complete counts block/,
    ],
    [
      "counts not integers",
      storedReceipt({ counts: { ...COUNTS, pass: "463" } }),
      /no complete counts block/,
    ],
    [
      "counts missing blocked",
      storedReceipt({
        counts: { pass: 463, fail: 0, notApplicable: 0 },
      }),
      /no complete counts block/,
    ],
    [
      "no qualifiedAt",
      storedReceipt({ qualifiedAt: undefined }),
      /no qualifiedAt timestamp/,
    ],
    [
      "qualifiedAt not a timestamp",
      storedReceipt({ qualifiedAt: "not-a-date" }),
      /no qualifiedAt timestamp/,
    ],
    [
      "qualifiedAt null",
      storedReceipt({ qualifiedAt: null }),
      /no qualifiedAt timestamp/,
    ],
    [
      "verdict NOT QUALIFIED",
      storedReceipt({ verdict: "NOT QUALIFIED" }),
      /not "QUALIFIED".*DEC-317 \(a49\)/,
    ],
  ];
  for (const [label, doc, needle] of red)
    refusedWith(label, evalStored(doc), needle);

  // A well-formed four-field override cannot waive a NOT QUALIFIED verdict
  // here, the override field itself is refused, and no override is returned.
  const overridden = evalStored(
    storedReceipt({ verdict: "NOT QUALIFIED", override: OPERATOR_OVERRIDE }),
  );
  expect(overridden.ok).toBe(false);
  expect(overridden.override).toBeNull();
  expect(overridden.problems.join("\n")).toMatch(
    /carries override at override/,
  );
  expect(overridden.problems.join("\n")).toMatch(/not "QUALIFIED"/);
});

test("(OE2E-316) fail 1 with the recorded Tracker row FAIL passes; every other failed-row shape refuses", () => {
  const accepted = evalStored(
    storedReceipt({
      counts: { ...COUNTS, pass: COUNTS.pass - 1, fail: 1 },
      nonGatingTracker: TRACKER_FAIL,
    }),
  );
  expect(accepted.problems).toEqual([]);
  expect(accepted.ok).toBe(true);
  expect(accepted.override).toBeNull();

  const red: Array<[string, unknown, RegExp]> = [
    [
      "fail 1 without the record",
      storedReceipt({ counts: { ...COUNTS, fail: 1 } }),
      /records 1 failed row.*only the recorded Tracker row may fail.*Repeat the run/,
    ],
    [
      "fail 1 with another row name",
      storedReceipt({
        counts: { ...COUNTS, fail: 1 },
        nonGatingTracker: { ...TRACKER_FAIL, name: "some other row" },
      }),
      /records 1 failed row.*only the recorded Tracker row may fail.*Repeat the run/,
    ],
    [
      "fail 1 with recorded verdict PASS",
      storedReceipt({
        counts: { ...COUNTS, fail: 1 },
        nonGatingTracker: { ...TRACKER_FAIL, verdict: "PASS" },
      }),
      /records 1 failed row.*but 0 is permitted.*verdict "PASS"\).*Repeat the run/,
    ],
    [
      "fail 1 with a record whose actual is not text",
      storedReceipt({
        counts: { ...COUNTS, fail: 1 },
        nonGatingTracker: { ...TRACKER_FAIL, actual: null },
      }),
      /records 1 failed row.*but 0 is permitted.*Repeat the run/,
    ],
    [
      "fail 2 with the record",
      storedReceipt({
        counts: { ...COUNTS, fail: 2 },
        nonGatingTracker: TRACKER_FAIL,
      }),
      /records 2 failed row.*only the recorded Tracker row may fail.*Repeat the run/,
    ],
    [
      "fail 0 with recorded verdict FAIL",
      storedReceipt({
        counts: { ...COUNTS, fail: 0 },
        nonGatingTracker: TRACKER_FAIL,
      }),
      /records 0 failed row.*only the recorded Tracker row may fail.*Repeat the run/,
    ],
  ];
  for (const [label, doc, needle] of red)
    refusedWith(label, evalStored(doc), needle);
});

test("(a55) evaluateCandidatePairReceipt refuses the same set of gaps and a non-QUALIFIED verdict", () => {
  const red: Array<[string, unknown, RegExp]> = [
    [
      "pair dryRun true",
      pairDoc({}, { dryRun: true }),
      /pair receipt carries dryRun true at dryRun.*DEC-317 \(a55\)/,
    ],
    [
      "pair dryRun nested",
      pairDoc({ dryRun: "yes" }),
      /pair receipt carries dryRun "yes" at pair\.quest\.dryRun/,
    ],
    [
      "pair no harness",
      pairDoc({}, { harness: undefined }),
      /pair receipt carries no complete harness block/,
    ],
    [
      "pair empty harness",
      pairDoc({}, { harness: {} }),
      /pair receipt carries no complete harness block/,
    ],
    [
      "pair no counts",
      pairDoc({}, { counts: undefined }),
      /pair receipt carries no complete counts block/,
    ],
    [
      "pair counts fail 1 without the Tracker record",
      pairDoc({}, { counts: { ...COUNTS, fail: 1 } }),
      /pair receipt records 1 failed row.*only the recorded Tracker row may fail.*Repeat the run/,
    ],
    [
      "pair counts FAIL",
      pairDoc({}, { counts: { ...COUNTS, fail: 2 } }),
      /pair receipt records 2 failed row.*only the recorded Tracker row may fail.*Repeat the run/,
    ],
    [
      "pair no qualifiedAt",
      pairDoc({}, { qualifiedAt: undefined }),
      /pair receipt has no qualifiedAt timestamp/,
    ],
    [
      "pair bad qualifiedAt",
      pairDoc({}, { qualifiedAt: "yesterday" }),
      /pair receipt has no qualifiedAt timestamp/,
    ],
    [
      "pair verdict NOT QUALIFIED",
      pairDoc({}, { verdict: "NOT QUALIFIED" }),
      /not "QUALIFIED".*DEC-317 \(a49\)/,
    ],
  ];
  for (const [label, doc, needle] of red)
    refusedWith(label, evalPair(doc), needle);

  const overridden = evalPair(
    pairDoc({}, { verdict: "NOT QUALIFIED", override: OPERATOR_OVERRIDE }),
  );
  expect(overridden.ok).toBe(false);
  expect(overridden.override).toBeNull();
  expect(overridden.problems.join("\n")).toMatch(
    /carries override at override/,
  );
});

test("(a45)/(a49)/(a55) both readers refuse aliasSubstitution, launcherSubstitution and every override* key at any depth", () => {
  const basePair = pairDoc();
  const storedRows: Array<[string, unknown, RegExp]> = [
    [
      "stored aliasSubstitution top",
      storedReceipt({ aliasSubstitution: SUBSTITUTION }),
      /aliasSubstitution at aliasSubstitution.*DEC-317 \(a45\)/,
    ],
    [
      "stored aliasSubstitution nested",
      storedReceipt({ extra: { aliasSubstitution: SUBSTITUTION } }),
      /aliasSubstitution at extra\.aliasSubstitution/,
    ],
    [
      "stored aliasSubstitution in array",
      storedReceipt({ notes: [{ aliasSubstitution: SUBSTITUTION }] }),
      /aliasSubstitution at notes\[0\]\.aliasSubstitution/,
    ],
    [
      "stored launcherSubstitution top",
      storedReceipt({ launcherSubstitution: SUBSTITUTION }),
      /launcherSubstitution at launcherSubstitution.*DEC-317 \(a38\)/,
    ],
    [
      "stored launcherSubstitution nested",
      storedReceipt({
        diff: { ...storedReceipt().diff, launcherSubstitution: SUBSTITUTION },
      }),
      /launcherSubstitution at diff\.launcherSubstitution/,
    ],
    [
      "stored override",
      storedReceipt({ override: OPERATOR_OVERRIDE }),
      /carries override at override.*DEC-317 \(a49\)/,
    ],
    [
      "stored overrideReason",
      storedReceipt({ overrideReason: "waived" }),
      /carries overrideReason at overrideReason/,
    ],
    [
      "stored overrides",
      storedReceipt({ overrides: [OPERATOR_OVERRIDE] }),
      /carries overrides at overrides/,
    ],
    [
      "stored Override case",
      storedReceipt({ Override: true }),
      /carries Override at Override/,
    ],
    [
      "stored override nested in array",
      storedReceipt({ notes: [{ override: OPERATOR_OVERRIDE }] }),
      /carries override at notes\[0\]\.override/,
    ],
  ];
  for (const [label, doc, needle] of storedRows)
    refusedWith(label, evalStored(doc), needle);

  const pairRows: Array<[string, unknown, RegExp]> = [
    [
      "pair aliasSubstitution top",
      pairDoc({}, { aliasSubstitution: SUBSTITUTION }),
      /aliasSubstitution at aliasSubstitution.*DEC-317 \(a45\)/,
    ],
    [
      "pair aliasSubstitution pair.quest",
      pairDoc({ aliasSubstitution: SUBSTITUTION }),
      /aliasSubstitution at pair\.quest\.aliasSubstitution.*DEC-317 \(a45\)/,
    ],
    [
      "pair launcherSubstitution pair.quest",
      pairDoc({ launcherSubstitution: SUBSTITUTION }),
      /launcherSubstitution at pair\.quest\.launcherSubstitution/,
    ],
    [
      "pair override top",
      pairDoc({}, { override: OPERATOR_OVERRIDE }),
      /carries override at override.*DEC-317 \(a49\)/,
    ],
    [
      "pair pair.lore override nested",
      pairDoc(
        {},
        {
          pair: {
            ...basePair.pair,
            lore: { ...basePair.pair.lore, override: OPERATOR_OVERRIDE },
          },
        },
      ),
      /carries override at pair\.lore\.override/,
    ],
    [
      "pair pair.quest overrideReason",
      pairDoc({ overrideReason: "waived" }),
      /carries overrideReason at pair\.quest\.overrideReason/,
    ],
  ];
  for (const [label, doc, needle] of pairRows)
    refusedWith(label, evalPair(doc), needle);
});

test("the opum-e2e dry-run document shape is refused only by the (a55) checks", () => {
  // This row reproduces the pre-(a55) reader bug (verdict-e2e130 B2): an
  // otherwise complete, valid stored-candidate receipt -- version X, commit S,
  // releaseRunId CANDIDATE_RUN, launcherVersion X, aliasIntegrity, the real
  // tarball digests and verdict QUALIFIED -- with harness, counts and
  // qualifiedAt removed and dryRun: true added. The old reader accepted that
  // document; the new reader must refuse it, and only for the four (a55) gaps.
  const dryRun = { ...storedReceipt(), dryRun: true };
  delete (dryRun as Record<string, unknown>).harness;
  delete (dryRun as Record<string, unknown>).counts;
  delete (dryRun as Record<string, unknown>).qualifiedAt;

  const result = evalStored(dryRun);
  expect(result.ok).toBe(false);
  expect(result.override).toBeNull();
  expect(result.problems).toHaveLength(4);
  const text = result.problems.join("\n");
  expect(text).toMatch(/carries dryRun true at dryRun.*DEC-317 \(a55\)/);
  expect(text).toMatch(/no complete harness block/);
  expect(text).toMatch(/no complete counts block/);
  expect(text).toMatch(/no qualifiedAt timestamp/);
  for (const unrelated of [
    /receipt describes commit/,
    /receipt describes run/,
    /launcherVersion must be/,
    /aliasIntegrity/,
    /not in the receipt|named in the receipt|receipt digest|the stored bundle|receipt says|no tarballs object/,
    /verdict is /,
    /schemaVersion must be/,
    /kind must be/,
    /receipt is for product/,
    /receipt describes version/,
  ])
    expect(text).not.toMatch(unrelated);

  // The minimal opum-e2e dryRunStoredCandidateReceipt shape (tarballs: {}) is
  // also refused by the (a55) checks, but it would already have been refused
  // by the old reader on the digest binding, so it is only an extra case.
  const minimal = {
    schemaVersion: 1,
    kind: RECEIPT_KIND,
    product: "quest",
    version: X,
    commit: S,
    releaseRunId: CANDIDATE_RUN,
    runAttempt: 2,
    tarballs: {},
    verdict: "QUALIFIED",
    launcherVersion: X,
    aliasIntegrity: { filename: ALIAS_FILE, integrity: INTEGRITY },
    dryRun: true,
  };
  const minimalResult = evalStored(minimal);
  expect(minimalResult.ok).toBe(false);
  expect(minimalResult.override).toBeNull();
  const minimalText = minimalResult.problems.join("\n");
  expect(minimalText).toMatch(/carries dryRun true at dryRun.*DEC-317 \(a55\)/);
  expect(minimalText).toMatch(/no complete harness block/);
  expect(minimalText).toMatch(/no complete counts block/);
  expect(minimalText).toMatch(/no qualifiedAt timestamp/);
});

// --- mutation control: disable one check; exactly its rows flip green

const root = join(import.meta.dir, "..");
const e2eSource = await readFile(
  join(root, "scripts", "qualification", "e2e-receipt.mjs"),
  "utf8",
);
const pairSource = await readFile(
  join(root, "scripts", "qualification", "pair-receipt.mjs"),
  "utf8",
);

async function importMutant(source: string, name: string) {
  // Written beside the source so its relative imports resolve; removed in the
  // finally, so the tree is left clean.
  const file = join(
    root,
    "scripts",
    "qualification",
    `.otsk695-mutant-${process.pid}-${name}.mjs`,
  );
  await writeFile(file, source);
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    await rm(file, { force: true });
  }
}

const storedCases = (
  entries: Array<[string, Record<string, unknown>]>,
): Array<[string, unknown]> => entries;

test("mutant M1 (disable the dryRun check): predicted dryRun rows flip green; the rest stay refused", async () => {
  const mutated = e2eSource.replace("if (child !== false)", "if (false)");
  expect(mutated).not.toBe(e2eSource);
  const mutant = (await importMutant(mutated, "m1")) as {
    evaluateStoredCandidateReceipt: typeof evaluateStoredCandidateReceipt;
  };
  const cases = storedCases([
    ["dryRun true", storedReceipt({ dryRun: true })],
    ["dryRun nested", storedReceipt({ harness: { ...HARNESS, dryRun: true } })],
    ["dryRun false", storedReceipt({ dryRun: false })],
    ["harness missing", storedReceipt({ harness: undefined })],
    ["override", storedReceipt({ override: OPERATOR_OVERRIDE })],
  ]);
  const flipped = cases
    .filter(([, doc]) => evalStored(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateStoredCandidateReceipt(doc, storedFacts).problems
          .length === 0,
    )
    .map(([label]) => label);
  expect(flipped).toEqual(["dryRun true", "dryRun nested"]);
});

test("mutant M2 (disable the harness check): predicted harness rows flip green; the rest stay refused", async () => {
  const mutated = e2eSource.replace("if (!harnessOk)", "if (false)");
  expect(mutated).not.toBe(e2eSource);
  const mutant = (await importMutant(mutated, "m2")) as {
    evaluateStoredCandidateReceipt: typeof evaluateStoredCandidateReceipt;
  };
  const cases = storedCases([
    ["harness missing", storedReceipt({ harness: undefined })],
    ["empty harness", storedReceipt({ harness: {} })],
    [
      "harness bad commit",
      storedReceipt({ harness: { ...HARNESS, commit: "x" } }),
    ],
    ["dryRun true", storedReceipt({ dryRun: true })],
    ["counts missing", storedReceipt({ counts: undefined })],
  ]);
  const flipped = cases
    .filter(([, doc]) => evalStored(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateStoredCandidateReceipt(doc, storedFacts).problems
          .length === 0,
    )
    .map(([label]) => label);
  expect(flipped).toEqual([
    "harness missing",
    "empty harness",
    "harness bad commit",
  ]);
});

test("mutant M3 (disable the counts check): predicted counts rows flip green; the rest stay refused", async () => {
  const mutated = e2eSource.replace("if (!countsOk)", "if (false)");
  expect(mutated).not.toBe(e2eSource);
  const mutant = (await importMutant(mutated, "m3")) as {
    evaluateStoredCandidateReceipt: typeof evaluateStoredCandidateReceipt;
  };
  const cases = storedCases([
    ["counts missing", storedReceipt({ counts: undefined })],
    ["counts FAIL", storedReceipt({ counts: { ...COUNTS, fail: 1 } })],
    ["counts non-integer", storedReceipt({ counts: { ...COUNTS, pass: 1.5 } })],
    ["harness missing", storedReceipt({ harness: undefined })],
    ["qualifiedAt missing", storedReceipt({ qualifiedAt: undefined })],
  ]);
  const flipped = cases
    .filter(([, doc]) => evalStored(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateStoredCandidateReceipt(doc, storedFacts).problems
          .length === 0,
    )
    .map(([label]) => label);
  expect(flipped).toEqual([
    "counts missing",
    "counts FAIL",
    "counts non-integer",
  ]);
});

test("mutant M4 (disable the qualifiedAt check): predicted qualifiedAt rows flip green; the rest stay refused", async () => {
  const mutated = e2eSource.replace("if (!qualifiedAtOk)", "if (false)");
  expect(mutated).not.toBe(e2eSource);
  const mutant = (await importMutant(mutated, "m4")) as {
    evaluateStoredCandidateReceipt: typeof evaluateStoredCandidateReceipt;
  };
  const cases = storedCases([
    ["qualifiedAt missing", storedReceipt({ qualifiedAt: undefined })],
    ["qualifiedAt bad", storedReceipt({ qualifiedAt: "nope" })],
    ["counts missing", storedReceipt({ counts: undefined })],
    ["override", storedReceipt({ override: OPERATOR_OVERRIDE })],
  ]);
  const flipped = cases
    .filter(([, doc]) => evalStored(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateStoredCandidateReceipt(doc, storedFacts).problems
          .length === 0,
    )
    .map(([label]) => label);
  expect(flipped).toEqual(["qualifiedAt missing", "qualifiedAt bad"]);
});

test("mutant M5 (disable aliasSubstitution): predicted aliasSubstitution rows flip green; the rest stay refused", async () => {
  const mutated = e2eSource.replace(
    '} else if (key === "aliasSubstitution") {',
    "} else if (false) {",
  );
  expect(mutated).not.toBe(e2eSource);
  const mutant = (await importMutant(mutated, "m5")) as {
    evaluateStoredCandidateReceipt: typeof evaluateStoredCandidateReceipt;
  };
  const cases = storedCases([
    [
      "aliasSubstitution top",
      storedReceipt({ aliasSubstitution: SUBSTITUTION }),
    ],
    [
      "aliasSubstitution nested",
      storedReceipt({ extra: { aliasSubstitution: SUBSTITUTION } }),
    ],
    [
      "launcherSubstitution",
      storedReceipt({ launcherSubstitution: SUBSTITUTION }),
    ],
    ["override", storedReceipt({ override: OPERATOR_OVERRIDE })],
  ]);
  const flipped = cases
    .filter(([, doc]) => evalStored(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateStoredCandidateReceipt(doc, storedFacts).problems
          .length === 0,
    )
    .map(([label]) => label);
  expect(flipped).toEqual([
    "aliasSubstitution top",
    "aliasSubstitution nested",
  ]);
});

test("mutant M6 (disable launcherSubstitution): predicted launcherSubstitution rows flip green; the rest stay refused", async () => {
  const mutated = e2eSource.replace(
    '} else if (key === "launcherSubstitution") {',
    "} else if (false) {",
  );
  expect(mutated).not.toBe(e2eSource);
  const mutant = (await importMutant(mutated, "m6")) as {
    evaluateStoredCandidateReceipt: typeof evaluateStoredCandidateReceipt;
  };
  const cases = storedCases([
    [
      "launcherSubstitution top",
      storedReceipt({ launcherSubstitution: SUBSTITUTION }),
    ],
    ["aliasSubstitution", storedReceipt({ aliasSubstitution: SUBSTITUTION })],
    ["override", storedReceipt({ override: OPERATOR_OVERRIDE })],
  ]);
  const flipped = cases
    .filter(([, doc]) => evalStored(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateStoredCandidateReceipt(doc, storedFacts).problems
          .length === 0,
    )
    .map(([label]) => label);
  expect(flipped).toEqual(["launcherSubstitution top"]);
});

test("mutant M7 (disable override*): predicted override rows flip green; the rest stay refused", async () => {
  const mutated = e2eSource.replace("/^override/i.test(key)", "false");
  expect(mutated).not.toBe(e2eSource);
  const mutant = (await importMutant(mutated, "m7")) as {
    evaluateStoredCandidateReceipt: typeof evaluateStoredCandidateReceipt;
  };
  const cases = storedCases([
    ["override top", storedReceipt({ override: OPERATOR_OVERRIDE })],
    ["overrideReason", storedReceipt({ overrideReason: "waived" })],
    [
      "override nested array",
      storedReceipt({ notes: [{ override: OPERATOR_OVERRIDE }] }),
    ],
    ["aliasSubstitution", storedReceipt({ aliasSubstitution: SUBSTITUTION })],
    [
      "launcherSubstitution",
      storedReceipt({ launcherSubstitution: SUBSTITUTION }),
    ],
  ]);
  const flipped = cases
    .filter(([, doc]) => evalStored(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateStoredCandidateReceipt(doc, storedFacts).problems
          .length === 0,
    )
    .map(([label]) => label);
  expect(flipped).toEqual([
    "override top",
    "overrideReason",
    "override nested array",
  ]);
});

test("mutant M8 (disconnect the pair reader from the shared (a55) checks): predicted pair rows flip green; binding refusals stay", async () => {
  const anchor = 'storedCandidateAccountabilityProblems(doc, "pair receipt")';
  const mutated = pairSource.replace(anchor, "[]");
  expect(mutated).not.toBe(pairSource);
  const mutant = (await importMutant(mutated, "m8")) as {
    evaluateCandidatePairReceipt: typeof evaluateCandidatePairReceipt;
  };
  const cases: Array<[string, unknown]> = [
    ["pair dryRun true", pairDoc({}, { dryRun: true })],
    ["pair no harness", pairDoc({}, { harness: undefined })],
    ["pair override", pairDoc({}, { override: OPERATOR_OVERRIDE })],
    ["pair aliasSubstitution", pairDoc({ aliasSubstitution: SUBSTITUTION })],
    ["pair commit not S", pairDoc({ commit: "b".repeat(40) })],
    ["pair valid", pairDoc()],
  ];
  const flipped = cases
    .filter(([, doc]) => evalPair(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateCandidatePairReceipt(doc, {
          version: X,
          candidate: candidateEvidence,
        }).problems.length === 0,
    )
    .map(([label]) => label);
  expect(flipped).toEqual([
    "pair dryRun true",
    "pair no harness",
    "pair override",
    "pair aliasSubstitution",
  ]);
});

test("mutant M9 (drop the Tracker row name check): only the other-name row flips green; the rest stay refused", async () => {
  const mutated = e2eSource.replace(
    "trackerRecord.name === TRACKER_QUALIFICATION_ROW_NAME",
    "true",
  );
  expect(mutated).not.toBe(e2eSource);
  const mutant = (await importMutant(mutated, "m9")) as {
    evaluateStoredCandidateReceipt: typeof evaluateStoredCandidateReceipt;
  };
  const cases = storedCases([
    [
      "fail 1 with another row name",
      storedReceipt({
        counts: { ...COUNTS, fail: 1 },
        nonGatingTracker: { ...TRACKER_FAIL, name: "some other row" },
      }),
    ],
    [
      "fail 1 without the record",
      storedReceipt({ counts: { ...COUNTS, fail: 1 } }),
    ],
    [
      "fail 1 with recorded verdict PASS",
      storedReceipt({
        counts: { ...COUNTS, fail: 1 },
        nonGatingTracker: { ...TRACKER_FAIL, verdict: "PASS" },
      }),
    ],
    [
      "fail 1 with the record",
      storedReceipt({
        counts: { ...COUNTS, fail: 1 },
        nonGatingTracker: TRACKER_FAIL,
      }),
    ],
  ]);
  const flipped = cases
    .filter(([, doc]) => evalStored(doc).problems.length > 0)
    .filter(
      ([, doc]) =>
        mutant.evaluateStoredCandidateReceipt(doc, storedFacts).problems
          .length === 0,
    )
    .map(([label]) => label);
  expect(flipped).toEqual(["fail 1 with another row name"]);
});

test("OE2E-316: the Tracker row's name is the one opum-e2e writes", () => {
  // Written out on purpose: every other test takes the name from the reader.
  expect(TRACKER_QUALIFICATION_ROW_NAME).toBe(
    "tracker :: R32 Opum Tracker reads a fixture tasks store through `opum-tracker --json --root <store>`: issues[].id and issues[].status equal `opum tasks task list --json` data[].id and data[].status, and the store tree is unchanged",
  );
});

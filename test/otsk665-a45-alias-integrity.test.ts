// OTSK-665 / OTSK-684 / DEC-317 (a45): the stored-candidate stage gate reads
// the opum-e2e quest receipt's top-level aliasIntegrity object and requires it
// EQUAL the candidate receipt's @opum-ai/quest alias row. A receipt carrying
// aliasSubstitution is refused BY NAME; the receipt is candidate-shaped
// (DEC-317 (a38)): commit = S, releaseRunId = the candidate run, launcher X,
// and the eight X tarballs' sha256. The ordinary tag-dispatched rc receipt
// (launcherVersion X-rc.N, launcherSubstitution, aliasSubstitution) stays
// accepted by evaluateReceipt.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as yaml from "js-yaml";

import {
  evaluateReceipt,
  evaluateStoredCandidateReceipt,
  expectedCandidateTarballNames,
  expectedTarballNames,
  RECEIPT_KIND,
  requireStoredCandidateQualification,
} from "../scripts/qualification/e2e-receipt.mjs";
import {
  candidateTarballNames,
  evaluateCandidatePairReceipt,
  PAIR_RECEIPT_KIND,
} from "../scripts/qualification/pair-receipt.mjs";
import {
  expectedTarballs,
  sha512Integrity,
} from "../scripts/verify-candidate.mjs";

const ROOT = join(import.meta.dir, "..");
const RELEASE = join(ROOT, ".github", "workflows", "release.yml");

const X = "1.0.0";
const S = "a".repeat(40);
const CANDIDATE_RUN = 4242;
const QUALIFICATION_RUN = 5555;
const LAUNCHER_FILE = "opum-ai-tasks-1.0.0.tgz";
const ALIAS_FILE = "opum-ai-quest-1.0.0.tgz";
const SOURCE = `opum-ai/opum-e2e@main:receipts/quest/${X}.json`;
const OPERATOR_OVERRIDE = {
  by: "operator",
  reason: "scale row unbound",
  task: "TASK-107",
  adr: "docs/adr/x.md@9222079",
};

interface StoredRow {
  name: string;
  version: string;
  filename: string;
  integrity: string;
  attestation_id: string;
}

const sha256Hex = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

let bundleDir: string;
let candidateReceiptPath: string;
let digests: Record<string, string>;
let rows: StoredRow[];
let bytesBy: Record<string, Buffer>;
let aliasIntegrity: string;

const metadataObject = (overrides: Record<string, unknown> = {}) => ({
  sourceCommit: S,
  version: X,
  artifactProvenance: "committed",
  packages: [],
  launcher: {
    name: "@opum-ai/tasks",
    stagedVersion: X,
    stagedTarball: LAUNCHER_FILE,
    finalVersion: X,
    finalTarball: `final/${LAUNCHER_FILE}`,
    finalSha256: sha256Hex(bytesBy[LAUNCHER_FILE] ?? ""),
    equivalence:
      "the staged and final archives carry the same version (candidate mode)",
  },
  alias: {
    name: "@opum-ai/quest",
    stagedVersion: X,
    stagedTarball: ALIAS_FILE,
    finalVersion: X,
    finalTarball: `final/${ALIAS_FILE}`,
    finalSha256: sha256Hex(bytesBy[ALIAS_FILE] ?? ""),
    equivalence:
      "the staged and final archives carry the same version (candidate mode)",
  },
  ...overrides,
});

async function writeMetadata(overrides: Record<string, unknown> = {}) {
  await writeFile(
    join(bundleDir, "evidence", "package-metadata.json"),
    JSON.stringify(metadataObject(overrides), null, 2),
  );
}

const candidateReceipt = (overrides: Record<string, unknown> = {}) => ({
  repository: "opum-ai/opum-tasks",
  workflow: ".github/workflows/release.yml",
  run_id: CANDIDATE_RUN,
  run_attempt: 1,
  ref: "refs/heads/release/1.0.0",
  sha: S,
  rc: 1,
  tarballs: rows.map((row) => ({ ...row })),
  ...overrides,
});

async function writeCandidateReceipt(overrides: Record<string, unknown> = {}) {
  await writeFile(
    candidateReceiptPath,
    JSON.stringify(candidateReceipt(overrides), null, 2),
  );
}

const storedHarness = {
  commit: "c".repeat(40),
  commitMeaning:
    "the opum-e2e commit that landed the diff baseline, not the commit that executed the run",
  baseline: "baselines/v0.14.1-pair",
  task: "TASK-188",
};

const storedReceipt = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  kind: RECEIPT_KIND,
  product: "quest",
  version: X,
  commit: S,
  releaseRunId: CANDIDATE_RUN,
  runAttempt: 1,
  tarballs: { ...digests },
  launcherVersion: X,
  aliasIntegrity: { filename: ALIAS_FILE, integrity: aliasIntegrity },
  verdict: "QUALIFIED",
  counts: { pass: 463, fail: 0, blocked: 1 },
  harness: { ...storedHarness },
  qualifiedAt: "2026-12-20T00:00:00.000Z",
  ...overrides,
});

const fetched = (doc: unknown) => async () =>
  doc === null
    ? { doc: null, source: SOURCE, error: "HTTP 404" }
    : { doc, source: SOURCE };

const gate = (
  doc: unknown = storedReceipt(),
  extra: Record<string, unknown> = {},
) =>
  requireStoredCandidateQualification({
    bundleDir,
    candidateReceiptPath,
    version: X,
    commit: S,
    candidateRunId: String(CANDIDATE_RUN),
    fetch: fetched(doc),
    ...extra,
  });

type StoredFacts = {
  version: string;
  commit: string;
  candidateRunId: string | number;
  aliasIntegrity: string | null | undefined;
  tarballs: Record<string, string>;
};

const evaluate = (doc: unknown, facts: Partial<StoredFacts> = {}) =>
  evaluateStoredCandidateReceipt(doc, {
    version: X,
    commit: S,
    candidateRunId: CANDIDATE_RUN,
    aliasIntegrity,
    tarballs: digests,
    ...facts,
  });

const refused = (problems: string[], pattern: RegExp) => {
  expect(problems.length).toBeGreaterThan(0);
  expect(problems.join("\n")).toMatch(pattern);
};

beforeEach(async () => {
  bundleDir = await mkdtemp(join(tmpdir(), "otsk665-a45-bundle-"));
  await mkdir(join(bundleDir, "tarballs"));
  await mkdir(join(bundleDir, "final"));
  await mkdir(join(bundleDir, "evidence"));
  digests = {};
  rows = [];
  bytesBy = {};
  for (const entry of expectedTarballs(X)) {
    const bytes = Buffer.from(`stored candidate archive ${entry.name}`);
    bytesBy[entry.filename] = bytes;
    await writeFile(join(bundleDir, "tarballs", entry.filename), bytes);
    digests[entry.filename] = sha256Hex(bytes);
    rows.push({
      name: entry.name,
      version: X,
      filename: entry.filename,
      integrity: sha512Integrity(bytes),
      attestation_id: "12345",
    });
  }
  await writeFile(
    join(bundleDir, "final", LAUNCHER_FILE),
    bytesBy[LAUNCHER_FILE],
  );
  await writeFile(join(bundleDir, "final", ALIAS_FILE), bytesBy[ALIAS_FILE]);
  const aliasRow = rows.find((row) => row.name === "@opum-ai/quest");
  if (aliasRow === undefined) throw new Error("fixture has no quest alias row");
  aliasIntegrity = aliasRow.integrity;
  await writeMetadata({});
  candidateReceiptPath = join(bundleDir, "candidate-receipt.json");
  await writeCandidateReceipt({});
});

afterEach(async () => {
  await rm(bundleDir, { recursive: true, force: true });
});

test("expectedCandidateTarballNames lists the eight X archives and refuses a non-X version", () => {
  const names = expectedCandidateTarballNames(X);
  expect(names).toHaveLength(8);
  expect(names[0]).toBe(LAUNCHER_FILE);
  expect(names[1]).toBe(ALIAS_FILE);
  expect(names).toEqual(candidateTarballNames(X));
  expect(names).toEqual(expectedTarballs(X).map((entry) => entry.filename));
  expect(names.filter((name) => name.includes("-rc."))).toEqual([]);
  for (const bad of [
    `${X}-rc.1`,
    "v1.0.0",
    "1.0",
    "1.0.0-beta.1",
    "",
    null,
    undefined,
  ])
    expect(() =>
      expectedCandidateTarballNames(bad as unknown as string),
    ).toThrow();
});

test("a valid stored-candidate receipt and bundle pass, binding aliasIntegrity to the candidate row", async () => {
  const pure = evaluate(storedReceipt());
  expect(pure.problems).toEqual([]);
  expect(pure.ok).toBe(true);
  expect(pure.override).toBeNull();

  const result = await gate();
  expect(result.problems).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.override).toBeNull();
  expect(result.source).toBe(SOURCE);
  expect(result.source).toContain("opum-ai/opum-e2e");
  expect(result.source).toContain("@main");
  expect(result.source).toContain("receipts/quest/1.0.0.json");
  expect(Object.keys(result.bundle.tarballs)).toHaveLength(8);
});

test("no opum-e2e receipt refuses rather than passing", async () => {
  const result = await gate(null);
  expect(result.ok).toBe(false);
  expect(result.problems.join("\n")).toContain(
    "no opum-e2e qualification receipt",
  );
  expect(result.source).toBe(SOURCE);
});

test("aliasSubstitution is refused by name on the stored-candidate route (DEC-317 (a45))", async () => {
  const substitution = {
    verdict: "MATCH",
    finalTarball: { filename: ALIAS_FILE, sha256: "d".repeat(64) },
    method: "entry-by-entry after substituting 1.0.0-rc.2 with 1.0.0",
    mismatches: [],
  };
  const named = (problems: string[]) =>
    problems.some(
      (problem) =>
        problem.includes("aliasSubstitution") &&
        problem.includes("DEC-317 (a45)"),
    );

  const withSubstitution = evaluate(
    storedReceipt({ aliasSubstitution: substitution }),
  );
  expect(withSubstitution.ok).toBe(false);
  expect(named(withSubstitution.problems)).toBe(true);
  expect(withSubstitution.problems.join("\n")).toMatch(/stored-candidate/);

  // Even with aliasIntegrity absent, the receipt is refused BY NAME for
  // carrying aliasSubstitution.
  const both = evaluate(
    storedReceipt({
      aliasSubstitution: substitution,
      aliasIntegrity: undefined,
    }),
  );
  expect(both.ok).toBe(false);
  expect(named(both.problems)).toBe(true);

  // The gate refuses it, and an override does not waive it.
  const gated = await gate(
    storedReceipt({
      aliasSubstitution: substitution,
      verdict: "NOT QUALIFIED",
      override: OPERATOR_OVERRIDE,
    }),
  );
  expect(gated.ok).toBe(false);
  expect(named(gated.problems)).toBe(true);
});

test("missing or malformed aliasIntegrity is refused; the key set is exactly {filename, integrity} (OE2E-204, DEC-317 (a45)/(a49))", () => {
  const missing = evaluate(storedReceipt({ aliasIntegrity: undefined }));
  expect(missing.ok).toBe(false);
  refused(missing.problems, /aliasIntegrity/);
  refused(missing.problems, /OE2E-204/);
  refused(missing.problems, /DEC-317 \(a45\)/);

  const red: Array<[string, unknown, RegExp]> = [
    ["null", null, /aliasIntegrity/],
    ["string", "sha512-abc", /aliasIntegrity is not an object/],
    [
      "array",
      [{ filename: ALIAS_FILE, integrity: aliasIntegrity }],
      /aliasIntegrity is not an object/,
    ],
    [
      "missing integrity key",
      { filename: ALIAS_FILE },
      /missing key\(s\) aliasIntegrity\.integrity/,
    ],
    [
      "missing filename key",
      { integrity: aliasIntegrity },
      /missing key\(s\) aliasIntegrity\.filename/,
    ],
    [
      "unexpected key",
      {
        filename: ALIAS_FILE,
        integrity: aliasIntegrity,
        sha256: "e".repeat(64),
      },
      /unexpected key\(s\) aliasIntegrity\.sha256/,
    ],
  ];
  for (const [label, value, pattern] of red) {
    const result = evaluate(storedReceipt({ aliasIntegrity: value }));
    expect(result.ok, label).toBe(false);
    refused(result.problems, pattern);
  }

  // DEC-317 (a49): the refusal names the unexpected key and cites (a49).
  const extraKey = evaluate(
    storedReceipt({
      aliasIntegrity: {
        filename: ALIAS_FILE,
        integrity: aliasIntegrity,
        extra: "x",
      },
    }),
  );
  expect(extraKey.ok).toBe(false);
  refused(extraKey.problems, /unexpected key\(s\) aliasIntegrity\.extra/);
  refused(extraKey.problems, /DEC-317 \(a49\)/);
});

test("aliasIntegrity filename, shape and value bind separately to the candidate receipt's @opum-ai/quest row", async () => {
  const rcAlias = `opum-ai-quest-${X}-rc.1.tgz`;
  const wrongFilename = evaluate(
    storedReceipt({
      aliasIntegrity: { filename: rcAlias, integrity: aliasIntegrity },
    }),
  );
  expect(wrongFilename.ok).toBe(false);
  refused(wrongFilename.problems, /aliasIntegrity\.filename/);
  refused(wrongFilename.problems, new RegExp(rcAlias.replace(/\./g, "\\.")));

  const malformed = evaluate(
    storedReceipt({
      aliasIntegrity: { filename: ALIAS_FILE, integrity: "sha512-not-base64" },
    }),
  );
  expect(malformed.ok).toBe(false);
  refused(malformed.problems, /aliasIntegrity\.integrity/);
  refused(malformed.problems, /sha512/);

  const otherIntegrity = `sha512-${"A".repeat(86)}==`;
  expect(otherIntegrity).not.toBe(aliasIntegrity);
  const mismatch = evaluate(storedReceipt(), {
    aliasIntegrity: otherIntegrity,
  });
  expect(mismatch.ok).toBe(false);
  refused(mismatch.problems, /aliasIntegrity\.integrity is/);
  refused(mismatch.problems, /@opum-ai\/quest row binds/);

  // Through the gate, a candidate receipt whose @opum-ai/quest row differs
  // from the opum-e2e aliasIntegrity refuses on the binding.
  await writeCandidateReceipt({
    tarballs: rows.map((row) =>
      row.name === "@opum-ai/quest"
        ? { ...row, integrity: otherIntegrity }
        : row,
    ),
  });
  const gatedMismatch = await gate();
  expect(gatedMismatch.ok).toBe(false);
  refused(gatedMismatch.problems, /aliasIntegrity\.integrity is/);

  await writeCandidateReceipt({
    tarballs: rows.filter((row) => row.name !== "@opum-ai/quest"),
  });
  const gatedMissing = await gate();
  expect(gatedMissing.ok).toBe(false);
  refused(gatedMissing.problems, /no @opum-ai\/quest row/);

  await writeCandidateReceipt({
    tarballs: rows.map((row) =>
      row.name === "@opum-ai/quest"
        ? { ...row, integrity: "not-a-sha512" }
        : row,
    ),
  });
  const gatedMalformed = await gate();
  expect(gatedMalformed.ok).toBe(false);
  refused(gatedMalformed.problems, /@opum-ai\/quest row integrity/);
});

test("the stored receipt is candidate-shaped: commit S, candidate run id, launcher X, eight X tarballs", () => {
  const [first, second] = expectedCandidateTarballNames(X);
  const red: Array<[string, unknown, RegExp]> = [
    [
      "commit not S",
      storedReceipt({ commit: "b".repeat(40) }),
      /receipt describes commit/,
    ],
    [
      "qualification run id",
      storedReceipt({ releaseRunId: QUALIFICATION_RUN }),
      /receipt describes run/,
    ],
    [
      "missing run id",
      storedReceipt({ releaseRunId: undefined }),
      /receipt describes run/,
    ],
    [
      "array-wrapped run id",
      storedReceipt({ releaseRunId: [CANDIDATE_RUN] }),
      /receipt describes run/,
    ],
    [
      "leading-zero string run id",
      storedReceipt({ releaseRunId: `0${CANDIDATE_RUN}` }),
      /receipt describes run/,
    ],
    [
      "rc launcher",
      storedReceipt({ launcherVersion: `${X}-rc.2` }),
      /launcherVersion must be 1\.0\.0/,
    ],
    [
      "schemaVersion",
      storedReceipt({ schemaVersion: 2 }),
      /schemaVersion must be 1/,
    ],
    [
      "kind",
      storedReceipt({ kind: "opum.native-execution-receipt.v1" }),
      /kind must be/,
    ],
    ["product", storedReceipt({ product: "lore" }), /not quest/],
    [
      "version",
      storedReceipt({ version: "1.0.1" }),
      /receipt describes version/,
    ],
  ];
  for (const [label, doc, pattern] of red) {
    const result = evaluate(doc);
    expect(result.ok, label).toBe(false);
    refused(result.problems, pattern);
  }
  const rcLauncher = evaluate(storedReceipt({ launcherVersion: `${X}-rc.2` }));
  refused(rcLauncher.problems, /no 1\.0\.0-rc\.N launcher/);

  const { [first]: _omitted, ...missingOne } = digests;
  const missing = evaluate(storedReceipt({ tarballs: missingOne }));
  expect(missing.ok).toBe(false);
  refused(missing.problems, new RegExp(`${first}: not in the receipt`));

  const extra = evaluate(
    storedReceipt({
      tarballs: { ...digests, "stray.tgz": "1".repeat(64) },
    }),
  );
  expect(extra.ok).toBe(false);
  refused(extra.problems, /stray\.tgz: named in the receipt/);

  const mismatched = evaluate(
    storedReceipt({
      tarballs: { ...digests, [second]: "0".repeat(64) },
    }),
  );
  expect(mismatched.ok).toBe(false);
  refused(mismatched.problems, new RegExp(`${second}: receipt says`));

  const malformedDigest = evaluate(
    storedReceipt({
      tarballs: { ...digests, [second]: "z".repeat(64) },
    }),
  );
  expect(malformedDigest.ok).toBe(false);
  refused(
    malformedDigest.problems,
    new RegExp(`${second}: receipt digest is not a sha256 hex digest`),
  );

  const noTarballs = evaluate(storedReceipt({ tarballs: undefined }));
  expect(noTarballs.ok).toBe(false);
  refused(noTarballs.problems, /receipt has no tarballs object/);
});

test("the stored-candidate route honours no verdict override: NOT QUALIFIED refuses even with a valid four-field override (DEC-317 (a49))", async () => {
  // A valid four-field override is still refused on this route: QUALIFIED only.
  const refusedOverride = evaluate(
    storedReceipt({ verdict: "NOT QUALIFIED", override: OPERATOR_OVERRIDE }),
  );
  expect(refusedOverride.ok).toBe(false);
  expect(refusedOverride.override).toBeNull();
  refused(refusedOverride.problems, /not "QUALIFIED"/);
  refused(refusedOverride.problems, /honours no verdict override/);
  refused(refusedOverride.problems, /DEC-317 \(a49\)/);

  // The same refusal through the gate (no override honoured there either).
  const gatedOverride = await gate(
    storedReceipt({ verdict: "NOT QUALIFIED", override: OPERATOR_OVERRIDE }),
  );
  expect(gatedOverride.ok).toBe(false);
  expect(gatedOverride.override).toBeNull();
  refused(gatedOverride.problems, /DEC-317 \(a49\)/);

  // The alias binding is still refused alongside the verdict.
  const stillBound = evaluate(
    storedReceipt({
      verdict: "NOT QUALIFIED",
      override: OPERATOR_OVERRIDE,
      aliasIntegrity: {
        filename: `opum-ai-quest-${X}-rc.1.tgz`,
        integrity: aliasIntegrity,
      },
    }),
  );
  expect(stillBound.ok).toBe(false);
  refused(stillBound.problems, /aliasIntegrity\.filename/);

  const noAlias = evaluate(
    storedReceipt({
      verdict: "NOT QUALIFIED",
      override: OPERATOR_OVERRIDE,
      aliasIntegrity: undefined,
    }),
  );
  expect(noAlias.ok).toBe(false);
  refused(noAlias.problems, /aliasIntegrity/);
});

test("the ordinary rc receipt with launcherSubstitution and aliasSubstitution still passes evaluateReceipt", () => {
  const rc = `${X}-rc.2`;
  const rcNames = expectedTarballNames(X, rc);
  const rcDigests = Object.fromEntries(
    rcNames.map((name) => [name, "1".repeat(64)]),
  );
  const finalSha256 = "2".repeat(64);
  const aliasFinalSha256 = "3".repeat(64);
  const doc = {
    schemaVersion: 1,
    kind: RECEIPT_KIND,
    product: "quest",
    version: X,
    commit: S,
    releaseRunId: QUALIFICATION_RUN,
    runAttempt: 1,
    tarballs: rcDigests,
    launcherVersion: rc,
    launcherSubstitution: {
      verdict: "MATCH",
      finalTarball: { filename: LAUNCHER_FILE, sha256: finalSha256 },
      method: "entry-by-entry after substituting 1.0.0-rc.2 with 1.0.0",
      mismatches: [],
    },
    aliasSubstitution: {
      verdict: "MATCH",
      finalTarball: { filename: ALIAS_FILE, sha256: aliasFinalSha256 },
      method: "entry-by-entry after substituting 1.0.0-rc.2 with 1.0.0",
      mismatches: [],
    },
    verdict: "QUALIFIED",
    counts: { pass: 1, fail: 0, blocked: 0 },
  };
  const verdict = evaluateReceipt(doc, {
    version: X,
    commit: S,
    releaseRunId: QUALIFICATION_RUN,
    tarballs: rcDigests,
    launcherVersion: rc,
    finalTarball: { filename: LAUNCHER_FILE, sha256: finalSha256 },
    aliasFinalTarball: { filename: ALIAS_FILE, sha256: aliasFinalSha256 },
  });
  expect(verdict.problems).toEqual([]);
  expect(verdict.ok).toBe(true);

  // releaseRunId is a positive integer or a decimal string, never an array
  // coerced by String() (DEC-317 (a45) parity with Context's reader).
  const coerced = evaluateReceipt(
    { ...doc, releaseRunId: [QUALIFICATION_RUN] },
    {
      version: X,
      commit: S,
      releaseRunId: [QUALIFICATION_RUN] as unknown as number,
      tarballs: rcDigests,
      launcherVersion: rc,
      finalTarball: { filename: LAUNCHER_FILE, sha256: finalSha256 },
      aliasFinalTarball: { filename: ALIAS_FILE, sha256: aliasFinalSha256 },
    },
  );
  expect(coerced.ok).toBe(false);
  expect(coerced.problems.join("\n")).toMatch(/describes run/);
});

test("the stored bundle must be a candidate-mode X bundle of S with exactly the eight X archives", async () => {
  expect((await gate()).ok).toBe(true);
  const base = metadataObject();
  const red: Array<[string, Record<string, unknown>, RegExp]> = [
    ["version", { version: "1.0.1" }, /bundle is version/],
    ["sourceCommit", { sourceCommit: "c".repeat(40) }, /bundle was built from/],
    ["provenance", { artifactProvenance: "rebuilt" }, /provenance/],
    [
      "launcher rc stage",
      { launcher: { ...base.launcher, stagedVersion: `${X}-rc.1` } },
      /bundle launcher stages as/,
    ],
    [
      "launcher rc final",
      { launcher: { ...base.launcher, finalVersion: `${X}-rc.1` } },
      /bundle launcher's final version/,
    ],
    [
      "launcher name",
      { launcher: { ...base.launcher, name: "@opum-ai/other" } },
      /bundle launcher is/,
    ],
    [
      "alias rc stage",
      { alias: { ...base.alias, stagedVersion: `${X}-rc.1` } },
      /bundle alias stages as/,
    ],
    [
      "alias rc final",
      { alias: { ...base.alias, finalVersion: `${X}-rc.1` } },
      /bundle alias's final version/,
    ],
    [
      "alias name",
      { alias: { ...base.alias, name: "@opum-ai/other" } },
      /bundle alias is/,
    ],
  ];
  for (const [label, overrides, pattern] of red) {
    await writeMetadata(overrides);
    const result = await gate();
    expect(result.ok, label).toBe(false);
    refused(result.problems, pattern);
  }
  await writeMetadata({});

  await writeFile(join(bundleDir, "final", ALIAS_FILE), "tampered final");
  const finalMismatch = await gate();
  expect(finalMismatch.ok).toBe(false);
  refused(finalMismatch.problems, /bundle alias\.finalSha256 is/);
  await writeFile(join(bundleDir, "final", ALIAS_FILE), bytesBy[ALIAS_FILE]);

  await writeFile(join(bundleDir, "tarballs", "stray.tgz"), "x");
  const extra = await gate();
  expect(extra.ok).toBe(false);
  refused(extra.problems, /bundle carries an unexpected archive stray\.tgz/);
  await rm(join(bundleDir, "tarballs", "stray.tgz"));

  const [first] = expectedCandidateTarballNames(X);
  await rm(join(bundleDir, "tarballs", first));
  const missing = await gate();
  expect(missing.ok).toBe(false);
  refused(missing.problems, new RegExp(`bundle is missing ${first}`));
});

test("the retained candidate receipt must bind S and the candidate run and carry the @opum-ai/quest integrity", async () => {
  const red: Array<[string, Record<string, unknown>, RegExp]> = [
    ["sha", { sha: "b".repeat(40) }, /candidate receipt sha is/],
    ["run_id", { run_id: QUALIFICATION_RUN }, /candidate receipt run_id is/],
    [
      "no tarballs array",
      { tarballs: "nope" },
      /candidate receipt carries no tarballs array/,
    ],
  ];
  for (const [label, overrides, pattern] of red) {
    await writeCandidateReceipt(overrides);
    const result = await gate();
    expect(result.ok, label).toBe(false);
    refused(result.problems, pattern);
  }

  await writeFile(candidateReceiptPath, "{not json");
  const malformed = await gate();
  expect(malformed.ok).toBe(false);
  refused(malformed.problems, /candidate receipt at .* is unreadable/);

  await writeFile(candidateReceiptPath, "null");
  const notObject = await gate();
  expect(notObject.ok).toBe(false);
  refused(notObject.problems, /candidate receipt is not a JSON object/);

  await rm(candidateReceiptPath);
  const missingFile = await gate();
  expect(missingFile.ok).toBe(false);
  refused(missingFile.problems, /candidate receipt at .* is unreadable/);
});

type WorkflowStep = {
  id?: string;
  name?: string;
  uses?: string;
  env?: Record<string, string>;
  run?: string;
};

type WorkflowJob = {
  steps?: WorkflowStep[];
  permissions?: Record<string, string>;
  env?: Record<string, string>;
};

const stepNamed = (job: WorkflowJob, name: string): WorkflowStep => {
  const step = (job.steps ?? []).find((entry) => entry.name === name);
  if (step === undefined) throw new Error(`no gate step named ${name}`);
  return step;
};

const loadRelease = async () => {
  const text = await readFile(RELEASE, "utf8");
  const doc = yaml.load(text) as { jobs: Record<string, WorkflowJob> };
  return { text, gate: doc.jobs.gate };
};

test("release.yml gate reads aliasIntegrity only on the stored-candidate route and keeps the ordinary command", async () => {
  const { text, gate: gateJob } = await loadRelease();
  expect(gateJob).toBeDefined();

  // DEC-317 (a45)/(a38) comments cite both rulings.
  expect(text).toContain("DEC-317 (a45)");
  expect(text).toContain("DEC-317 (a38)");

  // Artifact pick: always the qualification run's native receipt; the
  // qualification rc bundle only on the ordinary route.
  const artifacts = stepNamed(
    gateJob as WorkflowJob,
    "Record the artifact ids and digests to be verified",
  );
  expect(artifacts.env).toMatchObject({
    CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
    QUALIFICATION_RUN_ID: "${{ steps.qualification.outputs.run_id }}",
  });
  const artifactsRun = artifacts.run ?? "";
  expect(artifactsRun).toContain("pick native-execution-receipt receipt");
  expect(
    artifactsRun.match(/pick quest-candidate-bundle bundle/g)?.length,
  ).toBe(1);
  expect(artifactsRun).toMatch(
    /if \[ -z "\$CANDIDATE_RUN_ID" \]; then\s+pick quest-candidate-bundle bundle\s+fi/,
  );
  const nativePickAt = artifactsRun.indexOf(
    "pick native-execution-receipt receipt",
  );
  const bundleGuardAt = artifactsRun.indexOf(
    'if [ -z "$CANDIDATE_RUN_ID" ]; then',
  );
  expect(bundleGuardAt).toBeGreaterThan(nativePickAt);
  expect(
    artifactsRun.indexOf("pick quest-candidate-bundle bundle"),
  ).toBeGreaterThan(bundleGuardAt);

  // Download: native receipt always; candidate bundle+receipt from
  // stage-candidate on the candidate route; ordinary bundle otherwise.
  const download = stepNamed(
    gateJob as WorkflowJob,
    "Download the artifacts by id, bind them to the digests, and unpack",
  );
  expect(download.env).toMatchObject({
    BUNDLE_ID: "${{ steps.artifacts.outputs.bundle_id }}",
    BUNDLE_DIGEST: "${{ steps.artifacts.outputs.bundle_digest }}",
    RECEIPT_ID: "${{ steps.artifacts.outputs.receipt_id }}",
    RECEIPT_DIGEST: "${{ steps.artifacts.outputs.receipt_digest }}",
    CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
    STAGE_BUNDLE_ID: "${{ needs.stage-candidate.outputs.bundle_artifact_id }}",
    STAGE_BUNDLE_DIGEST: "${{ needs.stage-candidate.outputs.bundle_digest }}",
    STAGE_RECEIPT_ID:
      "${{ needs.stage-candidate.outputs.receipt_artifact_id }}",
    STAGE_RECEIPT_DIGEST: "${{ needs.stage-candidate.outputs.receipt_digest }}",
  });
  const downloadRun = download.run ?? "";
  expect(downloadRun).toContain(
    'fetch_artifact "$RECEIPT_ID" "$RECEIPT_DIGEST" receipt native-execution-receipt',
  );
  expect(downloadRun).toContain(
    'fetch_artifact "$STAGE_BUNDLE_ID" "$STAGE_BUNDLE_DIGEST" candidate stored-candidate-bundle',
  );
  expect(downloadRun).toContain(
    'fetch_artifact "$STAGE_RECEIPT_ID" "$STAGE_RECEIPT_DIGEST" candidate-receipt-dl release-candidate-receipt',
  );
  expect(downloadRun).toContain(
    '[ "$(ls -A candidate-receipt-dl)" = "candidate-receipt.json" ]',
  );
  expect(downloadRun).toContain(
    'fetch_artifact "$BUNDLE_ID" "$BUNDLE_DIGEST" candidate quest-candidate-bundle',
  );
  expect(downloadRun).toContain('if [ -n "$CANDIDATE_RUN_ID" ]; then');
  expect(downloadRun).toContain("actions/artifacts/${id}/zip");
  expect(downloadRun).not.toContain("gh run download");
  expect(downloadRun).not.toContain("actions/download-artifact");

  // Receipt gate: single token read, both commands, stage consistency check.
  expect(text.split("secrets.E2E_RECEIPT_READ_TOKEN").length - 1).toBe(1);
  const receiptStep = stepNamed(
    gateJob as WorkflowJob,
    "Gate on the opum-e2e qualification receipt",
  );
  expect(receiptStep.env).toMatchObject({
    GH_TOKEN: "${{ secrets.E2E_RECEIPT_READ_TOKEN }}",
    QUALIFICATION_RUN_ID: "${{ steps.qualification.outputs.run_id }}",
    CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
    CANDIDATE_SHA: "${{ needs.stage-candidate.outputs.sha }}",
  });
  const receiptRun = receiptStep.run ?? "";
  expect(
    receiptRun.indexOf("E2E_RECEIPT_READ_TOKEN is not set"),
  ).toBeGreaterThan(-1);
  expect(receiptRun.indexOf("E2E_RECEIPT_READ_TOKEN is not set")).toBeLessThan(
    receiptRun.indexOf("e2e-receipt.mjs --require"),
  );
  expect(receiptRun).toContain('[ "$CANDIDATE_SHA" = "${GITHUB_SHA}" ]');
  const branches =
    /if \[ -n "\$CANDIDATE_RUN_ID" \]; then([\s\S]*?)\n\s*else\s+([\s\S]*?)\n\s*fi/.exec(
      receiptRun,
    );
  expect(branches).not.toBeNull();
  const candidateBranch = branches?.[1] ?? "";
  const ordinaryBranch = branches?.[2] ?? "";
  for (const piece of [
    "e2e-receipt.mjs --require",
    "--stored-candidate",
    "--bundle candidate",
    "--candidate-receipt candidate-receipt-dl/candidate-receipt.json",
    '--run-id "$CANDIDATE_RUN_ID"',
    '--commit "$CANDIDATE_SHA"',
    '--version "$version"',
  ])
    expect(candidateBranch, piece).toContain(piece);
  expect(candidateBranch).not.toContain('--run-id "$QUALIFICATION_RUN_ID"');
  expect(candidateBranch).not.toContain('--commit "${GITHUB_SHA}"');
  for (const piece of [
    "e2e-receipt.mjs --require",
    "--bundle candidate",
    '--run-id "$QUALIFICATION_RUN_ID"',
    '--commit "${GITHUB_SHA}"',
    '--version "$version"',
  ])
    expect(ordinaryBranch, piece).toContain(piece);
  expect(ordinaryBranch).not.toContain("--stored-candidate");
  expect(ordinaryBranch).not.toContain("--candidate-receipt");

  // The gate stays credential-free: contents/actions read only.
  expect(gateJob?.permissions).toEqual({
    contents: "read",
    actions: "read",
  });
  expect(gateJob?.env).toBeUndefined();
  expect(receiptStep.env).not.toHaveProperty("NODE_AUTH_TOKEN");
  expect(receiptStep.env).not.toHaveProperty("NPM_STAGE_TOKEN");
});

const candidatePairFixture = () => {
  const pairs = expectedTarballs(X);
  const integrities = Object.fromEntries(
    pairs.map((entry) => [entry.filename, sha512Integrity(entry.name)]),
  );
  const evidence = {
    sha: S,
    runId: CANDIDATE_RUN,
    integrities,
  };
  const pairTarballs = Object.fromEntries(
    pairs.map((entry) => [
      entry.filename,
      { sha256: "d".repeat(64), distIntegrity: integrities[entry.filename] },
    ]),
  );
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
        tarballs: pairTarballs,
        ...questOverrides,
      },
    },
    installedFrom: {
      lore: { source: "registry" },
      quest: { source: "candidate" },
    },
    verdict: "QUALIFIED",
    counts: { pass: 463, fail: 0, blocked: 1 },
    harness: { ...storedHarness },
    qualifiedAt: "2026-12-20T00:00:00.000Z",
    ...topOverrides,
  });
  const verify = (doc: unknown) =>
    evaluateCandidatePairReceipt(doc, { version: X, candidate: evidence });
  return { pairDoc, verify };
};

test("the release-promote candidate pair gate refuses aliasSubstitution by name (DEC-317 (a45))", () => {
  const { pairDoc, verify } = candidatePairFixture();

  const baseline = verify(pairDoc());
  expect(baseline.problems).toEqual([]);
  expect(baseline.ok).toBe(true);
  expect(baseline.override).toBeNull();

  const substitution = {
    verdict: "MATCH",
    finalTarball: { filename: ALIAS_FILE, sha256: "e".repeat(64) },
    method: "entry-by-entry",
    mismatches: [],
  };
  for (const [label, doc] of [
    ["top-level", pairDoc({}, { aliasSubstitution: substitution })],
    ["pair.quest", pairDoc({ aliasSubstitution: substitution })],
  ] as const) {
    const verdict = verify(doc);
    expect(verdict.ok, label).toBe(false);
    expect(verdict.problems.join("\n"), label).toContain("aliasSubstitution");
    expect(verdict.problems.join("\n"), label).toContain("DEC-317 (a45)");
  }
});

test("the stored-candidate pair gate honours no verdict override and tightens releaseRunId (DEC-317 (a49)/(a45))", () => {
  const { pairDoc, verify } = candidatePairFixture();

  // DEC-317 (a49)(1): the stored-candidate route honours NO verdict override,
  // on the promote half as much as at stage. A valid four-field override
  // cannot waive a NOT QUALIFIED pair verdict, and no override is returned.
  const overridden = verify(
    pairDoc({}, { verdict: "NOT QUALIFIED", override: OPERATOR_OVERRIDE }),
  );
  expect(overridden.ok).toBe(false);
  expect(overridden.override).toBeNull();
  expect(overridden.problems.join("\n")).toContain('not "QUALIFIED"');
  expect(overridden.problems.join("\n")).toContain(
    "honours no verdict override",
  );
  expect(overridden.problems.join("\n")).toContain("DEC-317 (a49)");

  // N1: releaseRunId is a safe positive integer or a decimal string, never an
  // array or leading-zero spelling that String() would coerce into a match.
  for (const [label, runId] of [
    ["array-wrapped run id", [CANDIDATE_RUN]],
    ["leading-zero string run id", `0${CANDIDATE_RUN}`],
  ] as const) {
    const verdict = verify(pairDoc({ releaseRunId: runId }));
    expect(verdict.ok, label).toBe(false);
    expect(verdict.override, label).toBeNull();
    expect(verdict.problems.join("\n"), label).toContain(
      "not the candidate run",
    );
  }
  // A decimal string of the candidate run id still passes.
  expect(verify(pairDoc({ releaseRunId: String(CANDIDATE_RUN) })).ok).toBe(
    true,
  );
});

test("the stored-candidate gate refuses a non-positive candidate run id and duplicate @opum-ai/quest rows", async () => {
  await writeCandidateReceipt({ run_id: 0 });
  const zeroRun = await requireStoredCandidateQualification({
    bundleDir,
    candidateReceiptPath,
    version: X,
    commit: S,
    candidateRunId: "0",
    fetch: fetched(storedReceipt({ releaseRunId: 0 })),
  });
  expect(zeroRun.ok).toBe(false);
  refused(zeroRun.problems, /candidate run id "0" is not a positive integer/);

  await writeCandidateReceipt({});
  const aliasRow = rows.find((row) => row.name === "@opum-ai/quest");
  if (aliasRow === undefined) throw new Error("fixture has no quest alias row");
  await writeCandidateReceipt({ tarballs: [...rows, { ...aliasRow }] });
  const duplicate = await gate();
  expect(duplicate.ok).toBe(false);
  refused(
    duplicate.problems,
    /candidate receipt carries 2 @opum-ai\/quest rows; expected exactly one/,
  );
});

test("the stored-candidate CLI branch accepts a valid candidate, refuses aliasSubstitution, and rejects malformed options", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otsk665-a45-cli-"));
  const node = Bun.which("node") ?? "node";
  const script = join(ROOT, "scripts", "qualification", "e2e-receipt.mjs");
  try {
    const bin = join(dir, "bin");
    await mkdir(bin);
    const receiptFile = join(dir, "quest-receipt.json");
    const gh = join(bin, "gh");
    await writeFile(gh, '#!/bin/sh\ncat "$RECEIPT_FILE"\n');
    await chmod(gh, 0o755);
    const run = async (args: string[], doc: unknown) => {
      await writeFile(receiptFile, JSON.stringify(doc));
      return spawnSync(node, [script, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          RECEIPT_FILE: receiptFile,
        },
      });
    };
    const goodArgs = [
      "--require",
      "--stored-candidate",
      "--bundle",
      bundleDir,
      "--candidate-receipt",
      candidateReceiptPath,
      "--run-id",
      String(CANDIDATE_RUN),
      "--commit",
      S,
      "--version",
      X,
    ];

    const accepted = await run(goodArgs, storedReceipt());
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(accepted.stdout).toContain(`binds stored candidate ${X}`);
    expect(accepted.stdout).toContain("aliasIntegrity");

    const oldStyle = await run(
      goodArgs,
      storedReceipt({
        aliasSubstitution: {
          verdict: "MATCH",
          finalTarball: { filename: ALIAS_FILE, sha256: "e".repeat(64) },
          method: "entry-by-entry",
          mismatches: [],
        },
      }),
    );
    expect(oldStyle.status).toBe(1);
    expect(oldStyle.stderr).toContain("aliasSubstitution");
    expect(oldStyle.stderr).toContain("DEC-317 (a45)");

    const withoutFlag = await run(
      [
        "--require",
        "--bundle",
        bundleDir,
        "--run-id",
        String(CANDIDATE_RUN),
        "--commit",
        S,
        "--version",
        X,
        "--candidate-receipt",
        candidateReceiptPath,
      ],
      storedReceipt(),
    );
    expect(withoutFlag.status).toBe(2);
    expect(withoutFlag.stderr).toContain(
      "--candidate-receipt is only accepted with --stored-candidate",
    );

    const withoutReceipt = await run(
      [
        "--require",
        "--stored-candidate",
        "--bundle",
        bundleDir,
        "--run-id",
        String(CANDIDATE_RUN),
        "--commit",
        S,
        "--version",
        X,
      ],
      storedReceipt(),
    );
    expect(withoutReceipt.status).toBe(2);
    expect(withoutReceipt.stderr).toContain(
      "--stored-candidate requires --candidate-receipt",
    );

    const unknown = await run([...goodArgs, "--wat"], storedReceipt());
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("unknown option");

    const missingValue = await run(
      [
        "--require",
        "--stored-candidate",
        "--bundle",
        bundleDir,
        "--candidate-receipt",
        "--run-id",
        String(CANDIDATE_RUN),
        "--commit",
        S,
        "--version",
        X,
      ],
      storedReceipt(),
    );
    expect(missingValue.status).toBe(2);
    expect(missingValue.stderr).toContain(
      "--candidate-receipt requires a value",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

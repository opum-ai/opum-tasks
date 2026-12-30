// The opum-cli-e2e qualification gate on publication (QCLI-366).
//
// Binding record: opum-doc docs/adr/harden-fleet-ci-against-a-single-runner-
// outage-and-unqualified-publication.md, ruling 3, at main 9222079. The
// publisher HARD-REFUSES without a qualification receipt from opum-cli-e2e
// unless an explicit override is written to the record it reads. A
// warning-only mode was considered there and rejected: lore 0.9.0 shipped over
// a recorded NOT QUALIFIED result.
//
// The receipt format is opum-cli-e2e's, agreed with lore-cli on LCLI-578 and
// deliberately not redesigned here. It lives at receipts/quest/<version>.json
// on opum-ai/opum-e2e (RECEIPT_REPOSITORY, read at RECEIPT_REF) and binds
// version, commit, releaseRunId and the sha256 of every tarball.
//
// For quest, "the release run" is the prepublication-qualification run on the
// tag that uploaded quest-candidate-bundle, because that is the run whose
// tarballs opum-cli-e2e qualifies (--quest-candidate). release.yml builds no
// tarballs of its own. The gate only means something if those exact files are
// what npm receives, so the publishers publish the bundle's .tgz files
// byte-for-byte rather than repacking the working tree -- the repack is how
// the win32 packages came to differ from the qualified bytes (QCLI-368).
//
// Two routes share this reader:
//
//   - ORDINARY tag dispatch (empty candidate_run_id): the rc-staging route.
//     The bundle stages the launcher and alias at X-rc.N, and the receipt
//     carries launcherVersion X-rc.N with launcherSubstitution and
//     aliasSubstitution. This is evaluateReceipt / requireQualification, kept
//     unchanged for the ordinary route.
//   - STORED-CANDIDATE route (candidate_run_id set, OTSK-665): the candidate
//     bundle is materialized from the stored X tarballs, so no rc launcher or
//     rc alias exists. The receipt is candidate-shaped (DEC-317 (a38)): commit
//     = S, releaseRunId = the candidate run id, launcherVersion = X, the eight
//     X tarballs' sha256. DEC-317 (a45) binds the X alias through the
//     top-level aliasIntegrity object ({ filename, integrity }) and requires
//     it EQUAL the candidate receipt's @opum-ai/quest alias row; a receipt
//     carrying aliasSubstitution is refused by name on this route.
//     This is evaluateStoredCandidateReceipt / requireStoredCandidateQualification.
//
// This file never decides that a missing receipt is fine. A 404, a 403 (the
// repository is private, so an unprivileged token gets one), a network error
// and a malformed document all read as NO RECEIPT, and no receipt refuses.

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { checkLauncherEquivalence } from "./launcher-equivalence.mjs";
import { REQUIRED_PLATFORMS } from "./native-execution-receipt.mjs";

const execFile = promisify(execFileCallback);

export const RECEIPT_KIND = "opum.qualification-receipt.v1";
// DEC-316 item 4 freezes opum-cli-e2e; 1.0.0 qualification receipts land in
// opum-ai/opum-e2e (OTSK-616).
export const RECEIPT_REPOSITORY = "opum-ai/opum-e2e";
// The consumer's contract has always been "the harness's main", and main is
// the fleet's promoted ref, so the reader keeps reading main. Measured
// 2026-12-09: opum-e2e's main was still the DEC-305 seed commit while dev held
// every receipt (receipts/pair/, receipts/quest/, 0.10.0-0.15.1); promoting
// dev to main is that repository's fix, not a second ref to read here. Until
// it lands, every receipt reads ABSENT and the publisher refuses -- the
// intended failure direction, since an unreadable receipt is no receipt.
export const RECEIPT_REF = "main";
export const PRODUCT = "quest";
export const LAUNCHER = "@opum-ai/tasks";
// OTSK-594 / DEC-317 (a1) clause 1: the alias stages and promotes with the
// launcher and is covered by the same qualification verdict.
export const ALIAS = "@opum-ai/quest";

const OVERRIDE_FIELDS = Object.freeze(["by", "reason", "task", "adr"]);
const COMMIT_HEX = /^[0-9a-f]{40}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const VERSION_X = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const INTEGRITY_SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const ALIAS_INTEGRITY_KEYS = Object.freeze(["filename", "integrity"]);

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A receipt value for a refusal message, shortened to 80 characters. */
const shortText = (value) => {
  const text =
    value === undefined ? "missing" : (JSON.stringify(value) ?? String(value));
  return text.length > 80 ? `${text.slice(0, 80)}...` : text;
};

// OE2E-316 (opum-e2e f45b7bd, operator ruling of 22 December): the one
// Tracker qualification row does not gate a Context and Tasks run. opum-e2e
// then writes verdict QUALIFIED with counts.fail 1 and records the row in
// nonGatingTracker as { name, verdict: "FAIL", actual }. The name is one
// constant, letter for letter, so the reader and its tests share the text.
export const TRACKER_QUALIFICATION_ROW_NAME =
  "tracker :: R32 Opum Tracker reads a fixture tasks store through `opum-tracker --json --root <store>`: issues[].id and issues[].status equal `opum tasks task list --json` data[].id and data[].status, and the store tree is unchanged";

/**
 * DEC-317 (a45): a run id is a safe positive integer, or a decimal string
 * matching /^[1-9][0-9]*$/ -- never an array, float or leading-zero spelling
 * that String() would coerce into a match.
 */
export const releaseRunIdText = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === "string" && /^[1-9][0-9]*$/.test(value)
      ? value
      : null;

export function receiptPath(version) {
  return `receipts/${PRODUCT}/${version}.json`;
}

/**
 * QCLI-399: is `launcherVersion` an rc of exactly `version`? opum-cli-e2e's
 * receipts/README.md ("Root launcher rc-staging") validates it against
 * ^<X>-rc\.[1-9][0-9]*$ with X taken from the release, never a bare pattern
 * that an rc of some other release would also satisfy.
 */
export function isLauncherVersionOf(version, launcherVersion) {
  const prefix = `${version}-rc.`;
  return (
    typeof launcherVersion === "string" &&
    launcherVersion.startsWith(prefix) &&
    /^[1-9][0-9]*$/.test(launcherVersion.slice(prefix.length))
  );
}

/** `@opum-ai/tasks-linux-x64` -> `opum-ai-tasks-linux-x64-<v>.tgz`, as npm pack names it. */
export function tarballName(pkgName, version) {
  return `${pkgName.replace("@", "").replace("/", "-")}-${version}.tgz`;
}

/**
 * The eight archives a quest release STAGES, named as `npm pack` names them:
 * the root launcher and the quest alias at the launcher's rc version (QCLI-399,
 * OTSK-594) and the six platforms at X. The X launcher and X alias are not
 * among them; they are published only on promotion.
 */
export function expectedTarballNames(version, launcherVersion) {
  if (!isLauncherVersionOf(version, launcherVersion))
    throw new Error(
      `the launcher version must be ${version}-rc.<N>, got ${JSON.stringify(launcherVersion)}`,
    );
  return [
    tarballName(LAUNCHER, launcherVersion),
    tarballName(ALIAS, launcherVersion),
    ...REQUIRED_PLATFORMS.map((platform) =>
      tarballName(`${LAUNCHER}-${platform}`, version),
    ),
  ];
}

/**
 * OTSK-614 RULING 9 (DEC-317 (a38)): the eight archives a stored candidate
 * ships, all at X -- the launcher, the alias and the six platforms. No rc
 * launcher and no rc alias exist on this route.
 */
export function expectedCandidateTarballNames(version) {
  if (typeof version !== "string" || !VERSION_X.test(version))
    throw new Error(
      `the release version ${JSON.stringify(version)} is not X.Y.Z (a stored candidate carries X, never an rc)`,
    );
  return [
    tarballName(LAUNCHER, version),
    tarballName(ALIAS, version),
    ...REQUIRED_PLATFORMS.map((platform) =>
      tarballName(`${LAUNCHER}-${platform}`, version),
    ),
  ];
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function digestTgz(directory) {
  const digests = {};
  for (const name of (await readdir(directory)).sort())
    if (name.endsWith(".tgz"))
      digests[name] = sha256(await readFile(join(directory, name)));
  return digests;
}

/**
 * Reads a downloaded quest-candidate-bundle and re-derives every tarball
 * digest from the bytes on disk, the never-staged X launcher in final/
 * included. The bundle's own sha256.txt files are not consulted: a document
 * agreeing with itself proves nothing about the files beside it.
 */
export async function readBundle(bundleDir) {
  const metadata = JSON.parse(
    await readFile(
      join(bundleDir, "evidence", "package-metadata.json"),
      "utf8",
    ),
  );
  const directory = join(bundleDir, "tarballs");
  const finalDirectory = join(bundleDir, "final");
  return {
    metadata,
    directory,
    tarballs: await digestTgz(directory),
    finalDirectory,
    final: await digestTgz(finalDirectory).catch(() => ({})),
  };
}

/**
 * QCLI-399: the bundle's launcher block, checked against the release rather
 * than trusted. Returns the staged rc version and the final X launcher's
 * file, or the problems that make them unusable.
 */
export function bundleLauncher(bundle, version) {
  const launcher = bundle.metadata?.launcher;
  if (!launcher || typeof launcher !== "object" || Array.isArray(launcher))
    return {
      ok: false,
      problems: [
        "bundle metadata has no launcher block; it predates root-launcher rc-staging (QCLI-399) and cannot be published",
      ],
    };
  const problems = [];
  const stagedVersion = launcher.stagedVersion;
  if (launcher.name !== LAUNCHER)
    problems.push(
      `bundle launcher is ${JSON.stringify(launcher.name)}, not ${LAUNCHER}`,
    );
  if (!isLauncherVersionOf(version, stagedVersion))
    problems.push(
      `bundle launcher stages as ${JSON.stringify(stagedVersion)}, not ${version}-rc.<N>`,
    );
  if (launcher.finalVersion !== version)
    problems.push(
      `bundle launcher's final version is ${JSON.stringify(launcher.finalVersion)}, the release is ${version}`,
    );
  const finalName = tarballName(LAUNCHER, version);
  const aliasFinalName = tarballName(ALIAS, version);
  const finalFiles = Object.keys(bundle.final ?? {}).sort();
  const wantedFinal = [aliasFinalName, finalName].sort();
  if (JSON.stringify(finalFiles) !== JSON.stringify(wantedFinal))
    problems.push(
      `bundle final/ must hold exactly ${wantedFinal.join(" and ")}, holds ${JSON.stringify(finalFiles)}`,
    );
  // The metadata's own digest is checked against the hashed file, never
  // trusted: a field nobody reads is a field that can be wrong unnoticed.
  for (const [label, block, file] of [
    ["launcher", launcher, finalName],
    ["alias", bundle.metadata?.alias, aliasFinalName],
  ]) {
    if (!block || typeof block !== "object") continue;
    const actual = bundle.final?.[file];
    if (!SHA256_HEX.test(String(block.finalSha256 ?? "")))
      problems.push(`bundle ${label} records no finalSha256`);
    else if (actual && block.finalSha256 !== actual)
      problems.push(
        `bundle ${label}.finalSha256 is ${block.finalSha256}, the hashed final/${file} is ${actual}`,
      );
  }
  const alias = bundle.metadata?.alias;
  if (!alias || typeof alias !== "object" || Array.isArray(alias))
    problems.push(
      "bundle metadata has no alias block; it predates the quest alias (OTSK-594) and cannot be published",
    );
  else {
    if (alias.name !== ALIAS)
      problems.push(
        `bundle alias is ${JSON.stringify(alias.name)}, not ${ALIAS}`,
      );
    if (alias.stagedVersion !== stagedVersion)
      problems.push(
        `bundle alias stages as ${JSON.stringify(alias.stagedVersion)}, the launcher as ${JSON.stringify(stagedVersion)}; they stage together`,
      );
    if (alias.finalVersion !== version)
      problems.push(
        `bundle alias's final version is ${JSON.stringify(alias.finalVersion)}, the release is ${version}`,
      );
  }
  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    problems,
    stagedVersion,
    stagedTarball: join(bundle.directory, tarballName(LAUNCHER, stagedVersion)),
    final: {
      filename: finalName,
      path: join(bundle.finalDirectory, finalName),
      sha256: bundle.final[finalName],
    },
    alias: {
      stagedTarball: join(bundle.directory, tarballName(ALIAS, stagedVersion)),
      final: {
        filename: aliasFinalName,
        path: join(bundle.finalDirectory, aliasFinalName),
        sha256: bundle.final[aliasFinalName],
      },
    },
  };
}

/**
 * Pure verdict over a receipt and the facts of the release about to happen.
 *
 * The override waives the VERDICT and nothing else. A receipt still has to be
 * about these bytes: an override written for a different commit or a
 * different tarball set is not an override for this one.
 */
export function evaluateReceipt(
  doc,
  {
    version,
    commit,
    releaseRunId,
    tarballs,
    launcherVersion,
    finalTarball,
    aliasFinalTarball,
  },
) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc))
    return {
      ok: false,
      problems: ["receipt is not a JSON object"],
      override: null,
    };
  const problems = [];
  if (doc.schemaVersion !== 1)
    problems.push(
      `schemaVersion must be 1, got ${JSON.stringify(doc.schemaVersion)}`,
    );
  if (doc.kind !== RECEIPT_KIND)
    problems.push(
      `kind must be ${RECEIPT_KIND}, got ${JSON.stringify(doc.kind)}`,
    );
  if (doc.product !== PRODUCT)
    problems.push(
      `receipt is for product ${JSON.stringify(doc.product)}, not ${PRODUCT}`,
    );
  if (doc.version !== version)
    problems.push(
      `receipt describes version ${JSON.stringify(doc.version)}, the release is ${version}`,
    );
  if (!COMMIT_HEX.test(String(doc.commit ?? "")) || doc.commit !== commit)
    problems.push(
      `receipt describes commit ${JSON.stringify(doc.commit)}, the release is ${commit}`,
    );
  const recordedRun = releaseRunIdText(doc.releaseRunId);
  const expectedRun = releaseRunIdText(releaseRunId);
  if (
    recordedRun === null ||
    expectedRun === null ||
    recordedRun !== expectedRun
  )
    problems.push(
      `receipt describes run ${JSON.stringify(doc.releaseRunId)}, the tarballs come from run ${releaseRunId}`,
    );

  // Set equality, in both directions. A receipt that omits a tarball did not
  // qualify it; one that names an extra describes a different release.
  const recorded =
    doc.tarballs &&
    typeof doc.tarballs === "object" &&
    !Array.isArray(doc.tarballs)
      ? doc.tarballs
      : {};
  if (recorded !== doc.tarballs)
    problems.push("receipt has no tarballs object");
  // Object.hasOwn, never `in`: `in` also finds inherited properties, so a
  // receipt naming `constructor` or `__proto__` would pass as a known archive.
  for (const [name, digest] of Object.entries(tarballs)) {
    if (!Object.hasOwn(recorded, name))
      problems.push(`${name}: not in the receipt, so it was never qualified`);
    else if (!SHA256_HEX.test(String(recorded[name])))
      problems.push(`${name}: receipt digest is not a sha256 hex digest`);
    else if (recorded[name] !== digest)
      problems.push(
        `${name}: receipt says ${recorded[name]}, the file being published is ${digest}`,
      );
  }
  for (const name of Object.keys(recorded))
    if (!Object.hasOwn(tarballs, name))
      problems.push(
        `${name}: named in the receipt but not part of this release`,
      );

  problems.push(
    ...evaluateLauncher(doc, { version, launcherVersion, finalTarball }),
    ...evaluateSubstitution(doc, {
      key: "aliasSubstitution",
      finalTarball: aliasFinalTarball,
      what: `the ${version} alias`,
    }),
  );

  const verdict = evaluateVerdict(doc);
  problems.push(...verdict.problems);
  return {
    ok: problems.length === 0,
    problems,
    override: verdict.override,
  };
}

/**
 * DEC-317 (a55): the stored-candidate reader's evidence and forbidden-field
 * refusals, shared by evaluateStoredCandidateReceipt and
 * evaluateCandidatePairReceipt. A candidate-binding-only reader accepts a
 * dry-run document or a hand-typed stub that carries only the reader fields
 * (verdict-e2e130 B2), so the stored-candidate route refuses:
 *
 *   - `dryRun` present and not exactly `false` (a dry run is not a receipt);
 *   - a `harness`, `counts` or `qualifiedAt` block that is missing or
 *     incomplete. harness mirrors opum-e2e's own pre-commit validator (commit
 *     as 40-hex TEXT, commitMeaning, baseline, task); counts needs integer
 *     pass, fail and blocked, and no failed rows beyond the one recorded
 *     non-gating Tracker row; qualifiedAt is a timestamp;
 *   - OE2E-316: a failed row is permitted only when `nonGatingTracker`
 *     records the Tracker row exactly as opum-e2e writes it (name
 *     TRACKER_QUALIFICATION_ROW_NAME, verdict "FAIL", text actual) and
 *     `counts.fail` equals the permitted number (1 with the record, else 0).
 *     opum-e2e does not write that record into pair receipts yet, so a pair
 *     receipt whose Tracker row failed is refused until it does;
 *   - any `aliasSubstitution`, `launcherSubstitution` or `override*` field
 *     (a key beginning with `override`, case-insensitive) at ANY nesting
 *     depth, refused by name with its path: DEC-317 (a45)/(a38) allow no
 *     substitution on this route and (a49) honours no override;
 *   - a non-object document (null, undefined, array or primitive), refused as
 *     a non-JSON object rather than throwing.
 *
 * The rc-staging readers (evaluateReceipt / evaluatePairReceipt) are not
 * affected.
 */
export function storedCandidateAccountabilityProblems(doc, what = "receipt") {
  if (!isPlainObject(doc)) return [`${what} is not a JSON object`];
  const problems = [];
  // Recursive walk: the forbidden fields and dryRun are refused wherever they
  // appear. `seen` guards against a cyclic object passed by a test; a JSON
  // document from the receipt file can never be cyclic.
  const seen = new Set();
  const walk = (value, path) => {
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        walk(item, path === "" ? `[${index}]` : `${path}[${index}]`);
      });
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      const at = path === "" ? key : `${path}.${key}`;
      if (key === "dryRun") {
        if (child !== false)
          problems.push(
            `${what} carries dryRun ${JSON.stringify(child)} at ${at}; a dry-run document is not a qualification receipt and is refused on the stored-candidate route (DEC-317 (a55))`,
          );
      } else if (key === "aliasSubstitution") {
        problems.push(
          `${what} carries aliasSubstitution at ${at}, refused on the stored-candidate route: the rc-alias substitution is refused by name and DEC-317 (a45) binds the X alias through the candidate receipt row, not an rc substitution`,
        );
      } else if (key === "launcherSubstitution") {
        problems.push(
          `${what} carries launcherSubstitution at ${at}, refused on the stored-candidate route: no X-rc.N launcher exists to substitute and launcherVersion is X (DEC-317 (a38)/(a55))`,
        );
      } else if (/^override/i.test(key)) {
        problems.push(
          `${what} carries ${key} at ${at}, refused on the stored-candidate route: the stored-candidate route honours NO verdict override (DEC-317 (a49)/(a55)): a flaky leg is re-run, never waived`,
        );
      }
      walk(child, at);
    }
  };
  walk(doc, "");

  const harness = doc.harness;
  const harnessProblems = [];
  if (!isPlainObject(harness)) {
    harnessProblems.push(`harness is ${shortText(harness)}`);
  } else {
    if (typeof harness.commit !== "string" || !COMMIT_HEX.test(harness.commit))
      harnessProblems.push(
        `harness.commit is ${shortText(harness.commit)}, not a 40-hex commit`,
      );
    for (const field of ["commitMeaning", "baseline", "task"])
      if (typeof harness[field] !== "string" || harness[field].trim() === "")
        harnessProblems.push(
          `harness.${field} is ${shortText(harness[field])}, not text`,
        );
  }
  const harnessOk = harnessProblems.length === 0;
  if (!harnessOk)
    problems.push(
      `${what} carries no complete harness block: ${harnessProblems.join("; ")}. Write the receipt again with opum-e2e's receipt command; do not edit it by hand.`,
    );

  const counts = doc.counts;
  const countsShapeOk =
    isPlainObject(counts) &&
    Number.isInteger(counts.pass) &&
    Number.isInteger(counts.fail) &&
    Number.isInteger(counts.blocked);
  const countsProblems = [];
  if (!isPlainObject(counts)) {
    countsProblems.push(`counts is ${shortText(counts)}`);
  } else {
    for (const field of ["pass", "fail", "blocked"])
      if (!Number.isInteger(counts[field]))
        countsProblems.push(
          `counts.${field} is ${shortText(counts[field])}, not an integer`,
        );
  }
  // OE2E-316: the one Tracker row does not gate the run; opum-e2e records it
  // as nonGatingTracker. A failed row is permitted only when that record is
  // present and shaped exactly as opum-e2e writes it, and counts.fail equals
  // the permitted number. opum-e2e does not write the record into pair
  // receipts yet, so a pair receipt whose Tracker row failed is refused here.
  const trackerRecord = doc.nonGatingTracker;
  const trackerRecordOk =
    isPlainObject(trackerRecord) &&
    trackerRecord.name === TRACKER_QUALIFICATION_ROW_NAME &&
    trackerRecord.verdict === "FAIL" &&
    typeof trackerRecord.actual === "string";
  const countsOk = countsShapeOk && counts.fail === (trackerRecordOk ? 1 : 0);
  if (!countsOk) {
    if (!countsShapeOk)
      problems.push(
        `${what} carries no complete counts block: ${countsProblems.join("; ")}. Write the receipt again with opum-e2e's receipt command; do not edit it by hand.`,
      );
    else
      problems.push(
        `${what} records ${counts.fail} failed row(s), but ${trackerRecordOk ? 1 : 0} is permitted: only the recorded Tracker row may fail, and only when nonGatingTracker records it as FAIL (found: name ${shortText(trackerRecord?.name)}, verdict ${shortText(trackerRecord?.verdict)}). Repeat the run.`,
      );
  }

  const qualifiedAtOk =
    typeof doc.qualifiedAt === "string" &&
    !Number.isNaN(Date.parse(doc.qualifiedAt));
  if (!qualifiedAtOk)
    problems.push(
      `${what} has no qualifiedAt timestamp: qualifiedAt is ${shortText(doc.qualifiedAt)}. Write the receipt again with opum-e2e's receipt command; do not edit it by hand.`,
    );

  return problems;
}

/**
 * DEC-317 (a45): the pure verdict for the stored-candidate opum-e2e receipt.
 * The receipt must be candidate-shaped (DEC-317 (a38)):
 *
 *   - commit = S (the candidate commit), 40-hex;
 *   - releaseRunId = the candidate run id (never the qualification run);
 *   - launcherVersion = X exactly (no X-rc.N launcher or rc alias exists);
 *   - tarballs = the eight X archives' sha256, equal to the stored bundle's
 *     recomputed digests in both directions;
 *   - top-level aliasIntegrity { filename, integrity }, EXACTLY those two
 *     keys: filename is the X alias tarball basename and integrity is the npm
 *     sha512 integrity of the candidate receipt's @opum-ai/quest row. Any other
 *     key refuses by name (DEC-317 (a49));
 *   - verdict = QUALIFIED, with NO override honoured on this route: a flaky
 *     leg is re-run, never waived (DEC-317 (a49));
 *   - accountability evidence and forbidden fields per (a55): no non-false
 *     dryRun, complete harness/counts/qualifiedAt, and no aliasSubstitution,
 *     launcherSubstitution or override* field anywhere in the document.
 *
 * A receipt carrying aliasSubstitution is refused BY NAME (DEC-317 (a45)):
 * the rc-alias substitution is refused on the stored-candidate route.
 */
export function evaluateStoredCandidateReceipt(
  doc,
  { version, commit, candidateRunId, aliasIntegrity, tarballs },
) {
  if (!isPlainObject(doc))
    return {
      ok: false,
      problems: ["receipt is not a JSON object"],
      override: null,
    };
  const problems = [];
  if (doc.schemaVersion !== 1)
    problems.push(
      `schemaVersion must be 1, got ${JSON.stringify(doc.schemaVersion)}`,
    );
  if (doc.kind !== RECEIPT_KIND)
    problems.push(
      `kind must be ${RECEIPT_KIND}, got ${JSON.stringify(doc.kind)}`,
    );
  if (doc.product !== PRODUCT)
    problems.push(
      `receipt is for product ${JSON.stringify(doc.product)}, not ${PRODUCT}`,
    );
  if (doc.version !== version)
    problems.push(
      `receipt describes version ${JSON.stringify(doc.version)}, the release is ${version}`,
    );
  problems.push(...storedCandidateAccountabilityProblems(doc, "receipt"));
  if (!COMMIT_HEX.test(String(doc.commit ?? "")) || doc.commit !== commit)
    problems.push(
      `receipt describes commit ${JSON.stringify(doc.commit)}, the release is ${commit}`,
    );
  const recordedRun = releaseRunIdText(doc.releaseRunId);
  const expectedRun = releaseRunIdText(candidateRunId);
  if (
    recordedRun === null ||
    expectedRun === null ||
    recordedRun !== expectedRun
  )
    problems.push(
      `receipt describes run ${JSON.stringify(doc.releaseRunId)}, the candidate run is ${candidateRunId}`,
    );
  if (doc.launcherVersion !== version)
    problems.push(
      `launcherVersion must be ${version} on the stored-candidate route (no ${version}-rc.N launcher or rc alias exists here; DEC-317 (a38)), got ${JSON.stringify(doc.launcherVersion)}`,
    );

  // DEC-317 (a45)/(a49): aliasIntegrity is the top-level object { filename,
  // integrity } with EXACTLY those two keys; any other key is refused by name
  // (the (a45) emitter writes exactly those two; both modules adopted this).
  const aliasFile =
    typeof version === "string" ? tarballName(ALIAS, version) : null;
  const recordedAlias = doc.aliasIntegrity;
  if (recordedAlias === undefined || recordedAlias === null)
    problems.push(
      "receipt has no top-level aliasIntegrity object; the stored-candidate contract (OE2E-204, DEC-317 (a45)) requires { filename, integrity }",
    );
  else if (!isPlainObject(recordedAlias))
    problems.push(
      "receipt aliasIntegrity is not an object; the stored-candidate contract (OE2E-204, DEC-317 (a45)) requires { filename, integrity }",
    );
  else {
    const aliasKeys = Object.keys(recordedAlias);
    const unexpectedKeys = aliasKeys.filter(
      (key) => !ALIAS_INTEGRITY_KEYS.includes(key),
    );
    const missingKeys = ALIAS_INTEGRITY_KEYS.filter(
      (key) => !aliasKeys.includes(key),
    );
    if (unexpectedKeys.length || missingKeys.length)
      problems.push(
        `aliasIntegrity keys [${aliasKeys.join(", ")}] are not exactly [${ALIAS_INTEGRITY_KEYS.join(", ")}]${unexpectedKeys.length ? `; unexpected key(s) ${unexpectedKeys.map((key) => `aliasIntegrity.${key}`).join(", ")}` : ""}${missingKeys.length ? `; missing key(s) ${missingKeys.map((key) => `aliasIntegrity.${key}`).join(", ")}` : ""}; DEC-317 (a49) requires exactly those two keys and refuses any other key; refusing`,
      );
    if (recordedAlias.filename !== aliasFile)
      problems.push(
        `aliasIntegrity.filename is ${JSON.stringify(recordedAlias.filename)}, not the X alias tarball ${JSON.stringify(aliasFile)}`,
      );
    if (!INTEGRITY_SHA512.test(String(recordedAlias.integrity ?? "")))
      problems.push(
        `aliasIntegrity.integrity is ${JSON.stringify(recordedAlias.integrity)}, not an npm sha512 integrity`,
      );
    else if (
      typeof aliasIntegrity !== "string" ||
      !INTEGRITY_SHA512.test(aliasIntegrity)
    )
      problems.push(
        `aliasIntegrity.integrity cannot be bound: the candidate receipt's ${ALIAS} row carries no sha512 integrity (got ${JSON.stringify(aliasIntegrity)})`,
      );
    else if (recordedAlias.integrity !== aliasIntegrity)
      problems.push(
        `aliasIntegrity.integrity is ${JSON.stringify(recordedAlias.integrity)}, the candidate receipt's ${ALIAS} row binds ${JSON.stringify(aliasIntegrity)}`,
      );
  }

  let expected = [];
  if (!VERSION_X.test(String(version ?? "")))
    problems.push(
      `the release version ${JSON.stringify(version)} is not X.Y.Z`,
    );
  else expected = expectedCandidateTarballNames(version);

  // Set equality in both directions against the eight X archives (a38), with
  // each digest equal to the stored bundle's recomputed sha256.
  const recorded = isPlainObject(doc.tarballs) ? doc.tarballs : {};
  if (recorded !== doc.tarballs)
    problems.push("receipt has no tarballs object");
  const bundleTarballs = isPlainObject(tarballs) ? tarballs : {};
  for (const name of expected)
    if (!Object.hasOwn(recorded, name))
      problems.push(`${name}: not in the receipt, so it was never qualified`);
  for (const name of Object.keys(recorded))
    if (!expected.includes(name))
      problems.push(
        `${name}: named in the receipt but not part of this release`,
      );
  for (const name of expected) {
    if (!Object.hasOwn(recorded, name)) continue;
    if (!SHA256_HEX.test(String(recorded[name])))
      problems.push(`${name}: receipt digest is not a sha256 hex digest`);
    else if (!Object.hasOwn(bundleTarballs, name))
      problems.push(
        `${name}: the stored bundle has no recomputed digest for this archive`,
      );
    else if (recorded[name] !== bundleTarballs[name])
      problems.push(
        `${name}: receipt says ${recorded[name]}, the file being published is ${bundleTarballs[name]}`,
      );
  }
  for (const name of Object.keys(bundleTarballs))
    if (!expected.includes(name))
      problems.push(
        `${name}: in the stored bundle but not part of this release`,
      );

  // DEC-317 (a49): the stored-candidate route honours NO verdict override.
  // It stages only on QUALIFIED; a flaky leg is re-run, never waived.
  if (doc.verdict !== "QUALIFIED")
    problems.push(
      `verdict is ${JSON.stringify(doc.verdict)}, not "QUALIFIED"; the stored-candidate route honours no verdict override (DEC-317 (a49)): a flaky leg is re-run, never waived; refusing`,
    );
  return {
    ok: problems.length === 0,
    problems,
    override: null,
  };
}

/**
 * QCLI-399, opum-cli-e2e TASK-126 (receipts/README.md blob 241ac885, "Root
 * launcher rc-staging"): the pass-1 receipt names the staged rc launcher and
 * carries opum-cli-e2e's OWN substitution verdict over the bundle's rc and X
 * launchers, with the X launcher's digest. An override waives the verdict
 * field only; it does not waive this, because Article 3 clause 5 is what
 * makes publishing X to `latest` legitimate at all.
 */
function evaluateLauncher(doc, { version, launcherVersion, finalTarball }) {
  const problems = [];
  // Against the release's X, which the receipt's own version must equal (a
  // difference there is already its own problem, and is not reported twice).
  if (!isLauncherVersionOf(version, doc.launcherVersion))
    problems.push(
      `launcherVersion must be ${version}-rc.<N>, got ${JSON.stringify(doc.launcherVersion)}`,
    );
  else if (doc.launcherVersion !== launcherVersion)
    problems.push(
      `receipt qualified launcher ${doc.launcherVersion}, the bundle stages ${launcherVersion}`,
    );
  problems.push(
    ...evaluateSubstitution(doc, {
      key: "launcherSubstitution",
      finalTarball,
      what: `the ${version} launcher`,
    }),
  );
  return problems;
}

/**
 * The substitution block one package role carries (OTSK-594, DEC-317 (a1)
 * clause 1: the alias is held to clause 5's version-string-only check exactly
 * as the launcher is). `launcherSubstitution` and `aliasSubstitution` have the
 * same shape -- verdict, finalTarball {filename, sha256}, method, mismatches --
 * and one set of rules. The override waives the verdict field only; it does
 * not waive these.
 */
function evaluateSubstitution(doc, { key, finalTarball, what }) {
  const problems = [];
  const substitution = doc[key];
  if (
    !substitution ||
    typeof substitution !== "object" ||
    Array.isArray(substitution)
  ) {
    problems.push(
      `receipt has no ${key}, so nothing re-derived that ${what} is the qualified rc with only its version changed`,
    );
    return problems;
  }
  if (
    substitution.verdict === "MATCH" &&
    Array.isArray(substitution.mismatches) &&
    substitution.mismatches.length
  )
    problems.push(
      `${key}.verdict is "MATCH" but lists ${substitution.mismatches.length} mismatch(es); a MATCH has none`,
    );
  if (substitution.verdict !== "MATCH")
    problems.push(
      `${key}.verdict is ${JSON.stringify(substitution.verdict)}, not "MATCH"${Array.isArray(substitution.mismatches) && substitution.mismatches.length ? `: ${substitution.mismatches.map((entry) => JSON.stringify(entry)).join("; ")}` : ""}`,
    );
  const recordedFinal = substitution.finalTarball;
  if (recordedFinal?.filename !== finalTarball?.filename)
    problems.push(
      `${key}.finalTarball.filename is ${JSON.stringify(recordedFinal?.filename)}, the bundle's is ${JSON.stringify(finalTarball?.filename)}`,
    );
  if (
    !SHA256_HEX.test(String(recordedFinal?.sha256 ?? "")) ||
    recordedFinal.sha256 !== finalTarball?.sha256
  )
    problems.push(
      `${key}.finalTarball.sha256 is ${JSON.stringify(recordedFinal?.sha256)}, the bundle's ${finalTarball?.filename} is ${finalTarball?.sha256}`,
    );
  return problems;
}

/**
 * The verdict half every opum-cli-e2e receipt shares, the per-product and
 * the pair receipt (QCLI-388) alike: QUALIFIED, or a well-formed override.
 */
export function evaluateVerdict(doc) {
  const problems = [];
  // An override is a signed waiver, not a truthy value: it must carry the four
  // fields the agreed format names, each a non-empty string, or it waives
  // nothing and its banner would print an empty object.
  let override = null;
  if (doc.override !== undefined) {
    const candidate = doc.override;
    const shaped =
      candidate && typeof candidate === "object" && !Array.isArray(candidate);
    const missing = OVERRIDE_FIELDS.filter(
      (field) =>
        !shaped ||
        typeof candidate[field] !== "string" ||
        !candidate[field].trim(),
    );
    if (missing.length)
      problems.push(
        `override must name ${OVERRIDE_FIELDS.join(", ")} as non-empty strings; missing or empty: ${missing.join(", ")}`,
      );
    else override = candidate;
  }
  // The key is verdict alone. The harness summary line can read NOT QUALIFIED
  // for reasons the verdict field already accounts for (opum-cli-e2e TASK-107).
  if (doc.verdict !== "QUALIFIED" && !override && doc.override === undefined)
    problems.push(
      `verdict is ${JSON.stringify(doc.verdict)}, not "QUALIFIED", and the receipt carries no override`,
    );
  return { problems, override };
}

/**
 * Reads the receipt from RECEIPT_REPOSITORY at RECEIPT_REF. Every failure is
 * returned as `doc: null` with the reason, never thrown and never retried into
 * a pass.
 */
export async function fetchReceipt(
  version,
  { execFile: execFileFn = execFile, path = receiptPath(version) } = {},
) {
  try {
    const { stdout } = await execFileFn(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "-H",
        "Accept: application/vnd.github.raw",
        `repos/${RECEIPT_REPOSITORY}/contents/${path}?ref=${RECEIPT_REF}`,
      ],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    return {
      doc: JSON.parse(stdout),
      source: `${RECEIPT_REPOSITORY}@${RECEIPT_REF}:${path}`,
    };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return {
      doc: null,
      source: `${RECEIPT_REPOSITORY}@${RECEIPT_REF}:${path}`,
      error: detail,
    };
  }
}

/**
 * The whole gate: the bundle must be a release bundle of this commit and
 * version, carry exactly the seven archives to stage plus the X launcher,
 * pass the launcher substitution check here as well as at build, and match a
 * receipt.
 */
export async function requireQualification({
  bundleDir,
  version,
  commit,
  releaseRunId,
  fetch = (v) => fetchReceipt(v),
  checkEquivalence = checkLauncherEquivalence,
}) {
  const problems = [];
  const bundle = await readBundle(bundleDir);
  if (bundle.metadata.sourceCommit !== commit)
    problems.push(
      `bundle was built from ${bundle.metadata.sourceCommit}, the release is ${commit}`,
    );
  if (bundle.metadata.version !== version)
    problems.push(
      `bundle is version ${bundle.metadata.version}, the release is ${version}`,
    );
  if (bundle.metadata.artifactProvenance !== "committed")
    problems.push(
      `bundle provenance is ${JSON.stringify(bundle.metadata.artifactProvenance)}; only a bundle of the committed binaries can be published`,
    );
  const launcher = bundleLauncher(bundle, version);
  if (!launcher.ok) {
    problems.push(...launcher.problems);
    return { ok: false, problems, override: null, bundle, source: null };
  }
  const expected = expectedTarballNames(version, launcher.stagedVersion);
  const present = Object.keys(bundle.tarballs);
  for (const name of expected)
    if (!present.includes(name)) problems.push(`bundle is missing ${name}`);
  for (const name of present)
    if (!expected.includes(name))
      problems.push(`bundle carries an unexpected archive ${name}`);
  // Article 3 clause 5, checked mechanically on the exact files that publish,
  // not only when the bundle was built.
  if (present.includes(expected[0])) {
    const equivalence = await checkEquivalence({
      rcTarball: launcher.stagedTarball,
      finalTarball: launcher.final.path,
      rcVersion: launcher.stagedVersion,
      version,
    });
    for (const problem of equivalence.problems)
      problems.push(`launcher substitution: ${problem}`);
  }
  // OTSK-594: the alias is held to the same mechanical check, on the files that
  // publish, with its own manifest rule (pin equal to its own version).
  if (present.includes(expected[1])) {
    const aliasEquivalence = await checkEquivalence({
      rcTarball: launcher.alias.stagedTarball,
      finalTarball: launcher.alias.final.path,
      rcVersion: launcher.stagedVersion,
      version,
      role: "alias",
    });
    for (const problem of aliasEquivalence.problems)
      problems.push(`alias substitution: ${problem}`);
  }

  const fetched = await fetch(version);
  if (!fetched.doc) {
    problems.push(
      `no opum-e2e qualification receipt at ${fetched.source} (${fetched.error ?? "unreadable"})`,
    );
    return {
      ok: false,
      problems,
      override: null,
      bundle,
      launcher,
      source: fetched.source,
    };
  }
  const verdict = evaluateReceipt(fetched.doc, {
    version,
    commit,
    releaseRunId,
    tarballs: bundle.tarballs,
    launcherVersion: launcher.stagedVersion,
    finalTarball: launcher.final,
    aliasFinalTarball: launcher.alias.final,
  });
  problems.push(...verdict.problems);
  return {
    ok: problems.length === 0,
    problems,
    override: verdict.override,
    bundle,
    launcher,
    source: fetched.source,
  };
}

/**
 * DEC-317 (a38): on the stored-candidate route the bundle's metadata carries
 * candidate-mode X blocks -- no rc version anywhere -- and the launcher and
 * alias names are the two that stage at X. final/ copies are optional here;
 * when present they must be the two X archives and agree with finalSha256.
 */
function candidateBundleBlockProblems(bundle, version) {
  const problems = [];
  const launcherFile = tarballName(LAUNCHER, version);
  const aliasFile = tarballName(ALIAS, version);
  const launcher = bundle.metadata?.launcher;
  if (!isPlainObject(launcher))
    problems.push(
      "bundle metadata has no launcher block; the stored-candidate bundle must carry the X launcher block (DEC-317 (a38))",
    );
  else {
    if (launcher.name !== LAUNCHER)
      problems.push(
        `bundle launcher is ${JSON.stringify(launcher.name)}, not ${LAUNCHER}`,
      );
    if (launcher.stagedVersion !== version)
      problems.push(
        `bundle launcher stages as ${JSON.stringify(launcher.stagedVersion)}, not the stored candidate's launcher X ${JSON.stringify(version)} (no rc launcher exists on this route)`,
      );
    if (launcher.finalVersion !== version)
      problems.push(
        `bundle launcher's final version is ${JSON.stringify(launcher.finalVersion)}, the release is ${version}`,
      );
    if (
      launcher.stagedTarball !== undefined &&
      launcher.stagedTarball !== launcherFile
    )
      problems.push(
        `bundle launcher stagedTarball is ${JSON.stringify(launcher.stagedTarball)}, not ${launcherFile}`,
      );
  }
  const alias = bundle.metadata?.alias;
  if (!isPlainObject(alias))
    problems.push(
      "bundle metadata has no alias block; the stored-candidate bundle must carry the X alias block (DEC-317 (a38))",
    );
  else {
    if (alias.name !== ALIAS)
      problems.push(
        `bundle alias is ${JSON.stringify(alias.name)}, not ${ALIAS}`,
      );
    if (alias.stagedVersion !== version)
      problems.push(
        `bundle alias stages as ${JSON.stringify(alias.stagedVersion)}, not the stored candidate's alias X ${JSON.stringify(version)} (no rc alias exists on this route)`,
      );
    if (alias.finalVersion !== version)
      problems.push(
        `bundle alias's final version is ${JSON.stringify(alias.finalVersion)}, the release is ${version}`,
      );
    if (alias.stagedTarball !== undefined && alias.stagedTarball !== aliasFile)
      problems.push(
        `bundle alias stagedTarball is ${JSON.stringify(alias.stagedTarball)}, not ${aliasFile}`,
      );
  }
  const finalFiles = Object.keys(bundle.final ?? {}).sort();
  if (finalFiles.length) {
    const wantedFinal = [aliasFile, launcherFile].sort();
    if (JSON.stringify(finalFiles) !== JSON.stringify(wantedFinal))
      problems.push(
        `bundle final/ must hold exactly ${wantedFinal.join(" and ")}, holds ${JSON.stringify(finalFiles)}`,
      );
    else {
      for (const [label, block, file] of [
        ["launcher", launcher, launcherFile],
        ["alias", alias, aliasFile],
      ]) {
        if (!isPlainObject(block) || block.finalSha256 === undefined) continue;
        const actual = bundle.final?.[file];
        if (block.finalSha256 !== actual)
          problems.push(
            `bundle ${label}.finalSha256 is ${JSON.stringify(block.finalSha256)}, the hashed final/${file} is ${actual}`,
          );
      }
    }
  }
  return problems;
}

/**
 * The stored-candidate stage gate (OTSK-665): read the stored-candidate bundle
 * materialized from the eight X tarballs, read the retained candidate receipt
 * for S, the candidate run and the @opum-ai/quest alias integrity, fetch the
 * opum-e2e quest receipt, and bind them with evaluateStoredCandidateReceipt.
 *
 * DEC-317 (a45)/(a49): aliasIntegrity (exactly { filename, integrity }) must
 * equal the candidate receipt's @opum-ai/quest row, a receipt carrying
 * aliasSubstitution is refused by name, and no verdict override is honoured on
 * this route (QUALIFIED only; a flaky leg is re-run, never waived).
 */
export async function requireStoredCandidateQualification({
  bundleDir,
  candidateReceiptPath,
  version,
  commit,
  candidateRunId,
  fetch = (v) => fetchReceipt(v),
}) {
  const problems = [];
  const bundle = await readBundle(bundleDir);
  if (bundle.metadata.sourceCommit !== commit)
    problems.push(
      `bundle was built from ${bundle.metadata.sourceCommit}, the release is ${commit}`,
    );
  if (bundle.metadata.version !== version)
    problems.push(
      `bundle is version ${bundle.metadata.version}, the release is ${version}`,
    );
  if (bundle.metadata.artifactProvenance !== "committed")
    problems.push(
      `bundle provenance is ${JSON.stringify(bundle.metadata.artifactProvenance)}; only a bundle of the committed binaries can be published`,
    );

  let expected = null;
  if (!VERSION_X.test(String(version ?? "")))
    problems.push(
      `the release version ${JSON.stringify(version)} is not X.Y.Z`,
    );
  else expected = expectedCandidateTarballNames(version);

  problems.push(...candidateBundleBlockProblems(bundle, version));

  if (expected !== null) {
    const present = Object.keys(bundle.tarballs);
    for (const name of expected)
      if (!present.includes(name)) problems.push(`bundle is missing ${name}`);
    for (const name of present)
      if (!expected.includes(name))
        problems.push(`bundle carries an unexpected archive ${name}`);
  }

  let candidateAliasIntegrity = null;
  let candidateReceipt;
  try {
    candidateReceipt = JSON.parse(await readFile(candidateReceiptPath, "utf8"));
  } catch (error) {
    problems.push(
      `candidate receipt at ${candidateReceiptPath} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (candidateReceipt !== undefined) {
    if (!isPlainObject(candidateReceipt))
      problems.push("candidate receipt is not a JSON object");
    else {
      if (
        !COMMIT_HEX.test(String(candidateReceipt.sha ?? "")) ||
        candidateReceipt.sha !== commit
      )
        problems.push(
          `candidate receipt sha is ${JSON.stringify(candidateReceipt.sha)}, the candidate commit S is ${commit}`,
        );
      const requestedRun = Number(candidateRunId);
      if (!/^[1-9][0-9]*$/.test(String(candidateRunId ?? "")))
        problems.push(
          `candidate run id ${JSON.stringify(candidateRunId)} is not a positive integer`,
        );
      else if (candidateReceipt.run_id !== requestedRun)
        problems.push(
          `candidate receipt run_id is ${JSON.stringify(candidateReceipt.run_id)}, not the candidate run ${requestedRun}`,
        );
      const rows = Array.isArray(candidateReceipt.tarballs)
        ? candidateReceipt.tarballs
        : null;
      if (rows === null)
        problems.push("candidate receipt carries no tarballs array");
      else {
        const aliasRows = rows.filter(
          (row) => isPlainObject(row) && row.name === ALIAS,
        );
        if (aliasRows.length === 0)
          problems.push(
            `candidate receipt has no ${ALIAS} row to bind aliasIntegrity against`,
          );
        else if (aliasRows.length > 1)
          problems.push(
            `candidate receipt carries ${aliasRows.length} ${ALIAS} rows; expected exactly one`,
          );
        else if (!INTEGRITY_SHA512.test(String(aliasRows[0].integrity ?? "")))
          problems.push(
            `candidate receipt's ${ALIAS} row integrity ${JSON.stringify(aliasRows[0].integrity)} is not an npm sha512 integrity`,
          );
        else candidateAliasIntegrity = aliasRows[0].integrity;
      }
    }
  }

  const fetched = await fetch(version);
  if (!fetched.doc) {
    problems.push(
      `no opum-e2e qualification receipt at ${fetched.source} (${fetched.error ?? "unreadable"})`,
    );
    return {
      ok: false,
      problems,
      override: null,
      bundle,
      source: fetched.source,
    };
  }
  const verdict = evaluateStoredCandidateReceipt(fetched.doc, {
    version,
    commit,
    candidateRunId,
    aliasIntegrity: candidateAliasIntegrity,
    tarballs: bundle.tarballs,
  });
  problems.push(...verdict.problems);
  return {
    ok: problems.length === 0,
    problems,
    override: verdict.override,
    bundle,
    source: fetched.source,
  };
}

/** Printed verbatim whenever an override is what let a publish proceed. */
export function describeOverride(override, source) {
  return [
    "",
    "!!! QUALIFICATION OVERRIDE IN USE !!!",
    `The receipt at ${source} does not record QUALIFIED. It carries this override, printed verbatim:`,
    JSON.stringify(override, null, 2),
    "",
  ].join("\n");
}

async function main(argv) {
  const usage =
    "usage: e2e-receipt.mjs --require --bundle <dir> --run-id <id> --commit <sha> --version <v> [--stored-candidate --candidate-receipt <candidate-receipt.json>]";
  const booleanFlags = new Set(["--require", "--stored-candidate"]);
  const valueFlags = new Set([
    "--bundle",
    "--run-id",
    "--commit",
    "--version",
    "--candidate-receipt",
  ]);
  const values = {};
  const booleans = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (booleanFlags.has(arg)) {
      booleans.add(arg);
      continue;
    }
    if (!valueFlags.has(arg))
      throw new Error(`unknown option ${JSON.stringify(arg)}; ${usage}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`${arg} requires a value`);
    values[arg] = value;
    index += 1;
  }
  if (!booleans.has("--require")) throw new Error(usage);
  const bundleDir = values["--bundle"];
  const releaseRunId = values["--run-id"];
  const commit = values["--commit"];
  const version = values["--version"];
  if (!bundleDir || !releaseRunId || !commit || !version)
    throw new Error(
      "--bundle, --run-id, --commit and --version are all required",
    );
  const storedCandidate = booleans.has("--stored-candidate");
  const candidateReceiptPath = values["--candidate-receipt"];
  if (!storedCandidate && candidateReceiptPath !== undefined)
    throw new Error(
      "--candidate-receipt is only accepted with --stored-candidate",
    );
  if (storedCandidate && !candidateReceiptPath)
    throw new Error(
      "--stored-candidate requires --candidate-receipt <candidate-receipt.json>",
    );
  if (storedCandidate) {
    const gate = await requireStoredCandidateQualification({
      bundleDir,
      candidateReceiptPath,
      version,
      commit,
      candidateRunId: releaseRunId,
    });
    if (!gate.ok) {
      console.error(
        `Refusing to publish ${version} at ${commit.slice(0, 7)}: no opum-e2e qualification receipt binds this stored candidate (DEC-317 (a45)).`,
      );
      for (const problem of gate.problems) console.error(`  - ${problem}`);
      process.exit(1);
    }
    console.log(
      `opum-e2e receipt ${gate.source} binds stored candidate ${version} at ${commit.slice(0, 7)}, candidate run ${releaseRunId}, all ${Object.keys(gate.bundle.tarballs).length} X tarballs and the X alias (aliasIntegrity).`,
    );
    return;
  }
  const gate = await requireQualification({
    bundleDir,
    version,
    commit,
    releaseRunId,
  });
  if (!gate.ok) {
    console.error(
      `Refusing to publish ${version} at ${commit.slice(0, 7)}: no opum-e2e qualification receipt binds these bytes.`,
    );
    for (const problem of gate.problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  if (gate.override) console.log(describeOverride(gate.override, gate.source));
  console.log(
    `opum-e2e receipt ${gate.source} binds ${version} at ${commit.slice(0, 7)}, run ${releaseRunId}, all ${Object.keys(gate.bundle.tarballs).length} staged tarballs (launcher ${gate.launcher.stagedVersion}), and the ${version} launcher.`,
  );
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

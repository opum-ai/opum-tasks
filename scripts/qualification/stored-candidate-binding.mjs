#!/usr/bin/env node
// OTSK-614 RULING 9 (DEC-317 (a38)): the stored-candidate binding for the
// release-promote gate.
//
// 1.0.0 takes the STORED-CANDIDATE route of DEC-317 (a13): the release run
// stages a qualified candidate's own bytes, never a repack. The gate therefore
// binds THAT release run the way opum-context does:
//
//   1. the release run carries the stored-candidate stage job, and that job
//      concluded success -- the witness that this run staged a stored
//      candidate rather than an ordinary repack; and
//   2. the release run's retained candidate-receipt artifact carries S (the
//      candidate commit), the candidate run, the launcher at X and the X
//      alias's integrity.
//
// THE JOB AND ARTIFACT NAMES ARE FIXED JOINTLY WITH OTSK-665. release.yml
// (OTSK-665) must carry a job whose display name is exactly
// CANDIDATE_STAGE_JOB_NAME (opum-context uses the job key `stage-candidate`)
// equal to `stage from a stored candidate (verify; no credential)`, and that
// job must upload the candidate's candidate-receipt.json as the retained
// artifact CANDIDATE_RECEIPT_ARTIFACT (`release-candidate-receipt`). Until
// OTSK-665 lands neither exists, so the gate refuses -- it fails closed.
//
// The candidate run is the receipt's run_id: the stage job runs only when the
// release run was dispatched with candidate_run_id, and OTSK-665's stage job
// verifies that the receipt it downloads from that candidate run names the run
// id it was dispatched with (scripts/verify-candidate.mjs does). The Actions
// run object carries no inputs field, so the retained receipt plus the job's
// own success is the witness the gate can read (measured 2026-12-19: a
// workflow_dispatch run object has no `inputs` key).
//
// The receipt is validated structurally here; the bytes are not downloaded.
// OTSK-665's stage job verifies the stored tarballs against the receipt and
// their attestations before it uploads the retained copy.
//
// Exit codes: 0 bound (prints GITHUB_OUTPUT lines), 1 refuse, 2 usage.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The release.yml job display name fixed jointly with OTSK-665. */
export const CANDIDATE_STAGE_JOB_NAME =
  "stage from a stored candidate (verify; no credential)";

/** The retained artifact the release run uploads, fixed jointly with OTSK-665. */
export const CANDIDATE_RECEIPT_ARTIFACT = "release-candidate-receipt";

/** The receipt file inside that artifact (scripts/candidate-receipt.mjs). */
export const CANDIDATE_RECEIPT_FILE = "candidate-receipt.json";

export const LAUNCHER_NAME = "@opum-ai/tasks";
export const ALIAS_NAME = "@opum-ai/quest";
export const PLATFORM_NAMES = Object.freeze([
  "@opum-ai/tasks-darwin-arm64",
  "@opum-ai/tasks-darwin-x64",
  "@opum-ai/tasks-linux-arm64",
  "@opum-ai/tasks-linux-x64",
  "@opum-ai/tasks-win32-arm64",
  "@opum-ai/tasks-win32-x64",
]);
export const CANDIDATE_NAMES = Object.freeze([
  LAUNCHER_NAME,
  ALIAS_NAME,
  ...PLATFORM_NAMES,
]);

const RECEIPT_KEYS = Object.freeze([
  "repository",
  "workflow",
  "run_id",
  "run_attempt",
  "ref",
  "sha",
  "rc",
  "tarballs",
]);
const ROW_KEYS = Object.freeze(["name", "version", "filename", "integrity"]);
const ATTESTED_ROW_KEYS = Object.freeze([...ROW_KEYS, "attestation_id"]);
const ATTESTATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]+=*$/;
const SHA = /^[0-9a-f]{40}$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RECEIPT_WORKFLOW = ".github/workflows/release.yml";

const str = (value) => (typeof value === "string" ? value : "");

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Every reason the release run's jobs payload does not prove a stored
 * candidate was staged; empty when the stored-candidate stage job is present
 * exactly once and concluded success.
 *
 * The payload is the release run's own jobs answer (filter=latest, the API's
 * default, so it is the current attempt's jobs). A renamed or missing job
 * refuses rather than being read as "not a candidate": the gate is for the
 * stored-candidate route, so its absence is a refusal, which is how it fails
 * closed until OTSK-665 lands.
 */
export function stageJobProblems(jobs) {
  if (jobs === null || typeof jobs !== "object" || Array.isArray(jobs))
    return [
      "the jobs payload is not an object; the stored-candidate stage job cannot be checked",
    ];
  const list = Array.isArray(jobs.jobs) ? jobs.jobs : null;
  if (list === null)
    return [
      "the jobs payload carries no jobs array; the stored-candidate stage job cannot be checked",
    ];
  if (list.length >= 100)
    return [
      `the jobs payload fills a 100-job page (total_count ${JSON.stringify(jobs.total_count)}); a truncated read cannot prove the stored-candidate stage job concluded success`,
    ];
  const named = list.filter(
    (job) =>
      job !== null &&
      typeof job === "object" &&
      !Array.isArray(job) &&
      job.name === CANDIDATE_STAGE_JOB_NAME,
  );
  if (named.length === 0)
    return [
      `the release run carries no stored-candidate stage job named ${JSON.stringify(CANDIDATE_STAGE_JOB_NAME)}: release.yml has not landed OTSK-665's stored-candidate stage job, or this run did not stage a stored candidate; refusing`,
    ];
  if (named.length > 1)
    return [
      `the release run carries ${named.length} jobs named ${JSON.stringify(CANDIDATE_STAGE_JOB_NAME)}, expected exactly one; refusing`,
    ];
  const conclusion = str(named[0].conclusion);
  if (conclusion !== "success")
    return [
      `the stored-candidate stage job in the release run concluded ${conclusion === "" ? "(no conclusion yet)" : JSON.stringify(conclusion)}, not "success"; refusing`,
    ];
  return [];
}

/**
 * The binding the retained candidate receipt carries, plus every reason it is
 * not one. `binding` is null whenever `problems` is non-empty.
 *
 * Required of every valid candidate receipt: the exact receipt key set, this
 * repository and release.yml, a positive run id (the candidate run) and
 * attempt, a branch ref, a 40-hex S, a positive rc, and the exact eight
 * tarballs at one release version X (launcher, alias, six platforms) with
 * sha512 integrities and Core's row key shape. A caller may additionally pin
 * the repository, S, version X and the dispatched launcher_rc (N).
 */
export function candidateBindingFromReceipt(
  receipt,
  { repository, sha, version, launcherRc } = {},
) {
  const problems = [];
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt))
    return {
      problems: [
        "the candidate receipt is not an object; an unreadable receipt is not a bound candidate",
      ],
      binding: null,
    };
  const keys = Object.keys(receipt);
  if (keys.slice().sort().join(",") !== RECEIPT_KEYS.slice().sort().join(","))
    problems.push(
      `the receipt keys [${keys}] are not exactly [${RECEIPT_KEYS}]`,
    );
  if (repository !== undefined) {
    if (!REPOSITORY.test(str(repository)))
      problems.push(
        `the expected repository ${JSON.stringify(repository)} is not owner/name`,
      );
    else if (receipt.repository !== repository)
      problems.push(
        `the candidate receipt belongs to ${JSON.stringify(receipt.repository)}, not ${JSON.stringify(repository)}; refusing`,
      );
  } else if (!REPOSITORY.test(str(receipt.repository)))
    problems.push(
      `the receipt's repository ${JSON.stringify(receipt.repository)} is not owner/name`,
    );
  if (receipt.workflow !== RECEIPT_WORKFLOW)
    problems.push(
      `the receipt's workflow is ${JSON.stringify(receipt.workflow)}, not ${JSON.stringify(RECEIPT_WORKFLOW)}; it was not a release.yml candidate`,
    );
  if (!isPositiveInteger(receipt.run_id))
    problems.push(
      `the receipt's run_id ${JSON.stringify(receipt.run_id)} is not the candidate run (a positive integer)`,
    );
  if (!isPositiveInteger(receipt.run_attempt))
    problems.push(
      `the receipt's run_attempt ${JSON.stringify(receipt.run_attempt)} is not a positive integer`,
    );
  if (typeof receipt.ref !== "string" || !receipt.ref.startsWith("refs/heads/"))
    problems.push(
      `the receipt's ref ${JSON.stringify(receipt.ref)} is not a branch ref (refs/heads/...); a candidate is packed from a branch`,
    );
  if (!SHA.test(str(receipt.sha)))
    problems.push(
      `the receipt's sha ${JSON.stringify(receipt.sha)} is not a 40-hex candidate commit S`,
    );
  else if (sha !== undefined && receipt.sha !== sha)
    problems.push(
      `the candidate receipt names commit ${receipt.sha}, not the proven release commit ${sha}; refusing`,
    );
  if (!isPositiveInteger(receipt.rc))
    problems.push(
      `the receipt's rc ${JSON.stringify(receipt.rc)} is not the candidate's positive integer N`,
    );
  else if (
    launcherRc !== undefined &&
    String(receipt.rc) !== String(launcherRc)
  )
    problems.push(
      `the candidate receipt names rc ${receipt.rc}, but the dispatch names launcher_rc ${JSON.stringify(launcherRc)}; refusing`,
    );

  const raw = Array.isArray(receipt.tarballs) ? receipt.tarballs : [];
  const rows = raw.filter(
    (row) => row !== null && typeof row === "object" && !Array.isArray(row),
  );
  if (!Array.isArray(receipt.tarballs))
    problems.push("the receipt carries no tarballs array");
  if (rows.length !== raw.length)
    problems.push("the receipt carries a tarball entry that is not an object");
  const attested = rows.filter((row) => row.attestation_id !== undefined);
  if (attested.length !== 0 && attested.length !== rows.length)
    problems.push(
      `the receipt carries attestation_id on ${attested.length} of ${rows.length} tarballs; every row carries it or none does`,
    );
  const names = rows.map((row) => row.name);
  if (names.length !== CANDIDATE_NAMES.length)
    problems.push(
      `the receipt names ${names.length} tarballs, not the ${CANDIDATE_NAMES.length} a candidate binds`,
    );
  for (const name of CANDIDATE_NAMES)
    if (!names.includes(name))
      problems.push(`the receipt does not bind ${name}`);
  for (const name of names)
    if (!CANDIDATE_NAMES.includes(name))
      problems.push(
        `the receipt binds ${JSON.stringify(name)}, not a candidate package`,
      );
  if (new Set(names).size !== names.length)
    problems.push("the receipt binds the same package name twice");

  const integrities = {};
  let launcherIntegrity = null;
  let aliasIntegrity = null;
  for (const row of rows) {
    const allowedKeys =
      row.attestation_id === undefined ? ROW_KEYS : ATTESTED_ROW_KEYS;
    const extra = Object.keys(row).filter((key) => !allowedKeys.includes(key));
    if (extra.length)
      problems.push(
        `${row.filename}: row keys ${JSON.stringify(extra)} are not exactly ${JSON.stringify(allowedKeys)}`,
      );
    if (
      row.attestation_id !== undefined &&
      (typeof row.attestation_id !== "string" ||
        !ATTESTATION_ID.test(row.attestation_id))
    )
      problems.push(
        `${row.filename}: attestation_id ${JSON.stringify(row.attestation_id)} is not a GitHub attestation id`,
      );
    if (!VERSION.test(str(row.version)))
      problems.push(
        `${row.name}: version ${JSON.stringify(row.version)} is not a release version X (a candidate carries X, never an rc)`,
      );
    else if (version !== undefined && row.version !== version)
      problems.push(
        `${row.name}: version ${row.version} is not this release's ${version}; refusing`,
      );
    const expectedFilename = `${str(row.name).replace(/^@/, "").replace("/", "-")}-${row.version}.tgz`;
    if (row.filename !== expectedFilename)
      problems.push(
        `${row.filename}: the file for ${JSON.stringify(row.name)}@${JSON.stringify(row.version)} must be named ${expectedFilename}`,
      );
    if (!INTEGRITY.test(str(row.integrity)))
      problems.push(
        `${row.name}: integrity ${JSON.stringify(row.integrity)} is not sha512-<base64>`,
      );
    else if (typeof row.filename === "string") {
      integrities[row.filename] = row.integrity;
      if (row.name === LAUNCHER_NAME) launcherIntegrity = row.integrity;
      if (row.name === ALIAS_NAME) aliasIntegrity = row.integrity;
    }
  }
  if (launcherIntegrity === null)
    problems.push(
      `the receipt carries no ${LAUNCHER_NAME} launcher row with a valid integrity (launcher X)`,
    );
  if (aliasIntegrity === null)
    problems.push(
      `the receipt carries no ${ALIAS_NAME} alias row with a valid integrity (the X-alias integrity)`,
    );
  const versions = [...new Set(rows.map((row) => row.version))];
  if (versions.length > 1)
    problems.push(
      `the receipt binds versions ${JSON.stringify(versions)}, not exactly one release version X`,
    );
  if (problems.length) return { problems, binding: null };
  return {
    problems,
    binding: {
      sha: receipt.sha,
      candidateRunId: receipt.run_id,
      rc: receipt.rc,
      launcherIntegrity,
      aliasIntegrity,
      integrities,
    },
  };
}

function main(argv) {
  const usage =
    "usage: stored-candidate-binding.mjs --jobs-json <file> --receipt <file> --repository <owner/name> --sha <40-hex> --version <x.y.z> [--launcher-rc <n>]";
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    if (at === -1) return undefined;
    const value = argv[at + 1];
    return value === undefined || value.startsWith("--") ? undefined : value;
  };
  const known = new Set([
    "--jobs-json",
    "--receipt",
    "--repository",
    "--sha",
    "--version",
    "--launcher-rc",
  ]);
  const stray = argv.filter(
    (arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""),
  );
  const jobsFile = flag("jobs-json");
  const receiptFile = flag("receipt");
  const repository = flag("repository");
  const sha = flag("sha");
  const version = flag("version");
  const launcherRc = flag("launcher-rc");
  if (
    stray.length ||
    !jobsFile ||
    !receiptFile ||
    !repository ||
    !sha ||
    !version ||
    !SHA.test(sha) ||
    !VERSION.test(version) ||
    (launcherRc !== undefined && !/^[1-9][0-9]*$/.test(launcherRc))
  ) {
    console.error(usage);
    return 2;
  }
  let jobs;
  try {
    jobs = JSON.parse(readFileSync(jobsFile, "utf8"));
  } catch (error) {
    console.error(
      `::error::the jobs payload ${JSON.stringify(jobsFile)} is unreadable (${error instanceof Error ? error.message : String(error)}); refusing`,
    );
    return 1;
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptFile, "utf8"));
  } catch (error) {
    console.error(
      `::error::the retained candidate receipt ${JSON.stringify(receiptFile)} is unreadable (${error instanceof Error ? error.message : String(error)}); refusing`,
    );
    return 1;
  }
  const checked = candidateBindingFromReceipt(receipt, {
    repository,
    sha,
    version,
    launcherRc,
  });
  const problems = [...stageJobProblems(jobs), ...checked.problems];
  if (problems.length || checked.binding === null) {
    for (const problem of problems) console.error(`::error::${problem}`);
    console.error(
      "Ruling 9: the release run did not bind its stored candidate; refusing",
    );
    return 1;
  }
  const binding = checked.binding;
  console.error(
    `The release run staged a stored candidate: S=${binding.sha}, candidate run ${binding.candidateRunId}, launcher X, alias integrity bound`,
  );
  console.log(`candidate_sha=${binding.sha}`);
  console.log(`candidate_run_id=${binding.candidateRunId}`);
  console.log(`candidate_rc=${binding.rc}`);
  console.log(`launcher_integrity=${binding.launcherIntegrity}`);
  console.log(`alias_integrity=${binding.aliasIntegrity}`);
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = main(process.argv.slice(2));
}

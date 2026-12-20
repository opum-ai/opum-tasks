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
// DEC-317 (a47) (2026-12-19) supersedes (a44)'s proper-ancestor allowance: the
// release run's head M MUST EQUAL the candidate commit S. Between a module's
// candidate and its stage its main gets NO promotion except the one that brings
// main to S itself; any change that must ship means a new candidate. The gate
// therefore also reads the candidate run record (path, repository, event,
// completed success, head_sha = S, head_branch = receipt.ref branch,
// run_attempt and run id), requires the release tag to resolve to S, requires
// M == S by name (headBindingProblems), and requires M to be reachable from
// origin/main. The tag goes at S and M = S. The checks are pure, exported
// helpers with an injectable git runner so they can be driven without a real
// repository.
//
// Exit codes: 0 bound (prints GITHUB_OUTPUT lines), 1 refuse, 2 usage.
import { spawnSync } from "node:child_process";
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
const RELEASE_WORKFLOW = ".github/workflows/release.yml";
const RECEIPT_WORKFLOW = RELEASE_WORKFLOW;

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
 * the repository, version X and the dispatched launcher_rc (N).
 *
 * It deliberately does NOT compare receipt.sha with the release run head M:
 * this function validates a candidate receipt before any release run is known.
 * The release tag, the candidate run record and the M == S binding are separate
 * helpers below (tagBindingProblems, candidateRunProblems, headBindingProblems,
 * a44Problems); under DEC-317 (a47) the release run's head M must equal S.
 */
export function candidateBindingFromReceipt(
  receipt,
  { repository, version, launcherRc } = {},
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

/**
 * Every reason the candidate run record (`actions/runs/<receipt.run_id>`) does
 * not bind the receipt to that run; empty when it does (DEC-317 (a47), N5).
 *
 * Required: `.github/workflows/release.yml`, head repository equal to this
 * repository, `workflow_dispatch`, completed with conclusion `success`,
 * `head_sha === receipt.sha` (S), `head_branch === receipt.ref` branch,
 * `run_attempt === receipt.run_attempt` and `id === receipt.run_id`.
 */
export function candidateRunProblems(run, { repository, receipt } = {}) {
  if (run === null || typeof run !== "object" || Array.isArray(run))
    return [
      "the candidate run record is not an object; an unreadable run cannot be the candidate run",
    ];
  const problems = [];
  const id = run.id;
  const receiptRunId = receipt?.run_id;
  if (id !== receiptRunId)
    problems.push(
      `the candidate run record is run ${JSON.stringify(id)}, not the receipt's run_id ${JSON.stringify(receiptRunId)}; refusing`,
    );
  const path = str(run.path);
  if (path !== RELEASE_WORKFLOW)
    problems.push(
      `candidate run ${JSON.stringify(id)} was created by ${JSON.stringify(path)}, not ${RELEASE_WORKFLOW}; refusing`,
    );
  if (!REPOSITORY.test(str(repository)))
    problems.push(
      `the expected repository ${JSON.stringify(repository)} is not owner/name; refusing`,
    );
  const headRepository = str(run.head_repository?.full_name);
  if (headRepository !== repository)
    problems.push(
      `candidate run ${JSON.stringify(id)} came from head repository ${JSON.stringify(headRepository)}, not ${JSON.stringify(repository)}; a fork run cannot be the candidate run`,
    );
  if (run.event !== "workflow_dispatch")
    problems.push(
      `candidate run ${JSON.stringify(id)} was triggered by ${JSON.stringify(run.event)}, not workflow_dispatch; refusing`,
    );
  if (run.status !== "completed")
    problems.push(
      `candidate run ${JSON.stringify(id)} has status ${JSON.stringify(run.status)}, not "completed"; refusing`,
    );
  if (run.conclusion !== "success")
    problems.push(
      `candidate run ${JSON.stringify(id)} concluded ${JSON.stringify(run.conclusion)}, not "success"; refusing`,
    );
  if (run.head_sha !== receipt?.sha)
    problems.push(
      `candidate run ${JSON.stringify(id)} ran at ${JSON.stringify(run.head_sha)}, not the candidate receipt's S ${JSON.stringify(receipt?.sha)}; refusing`,
    );
  const ref = str(receipt?.ref);
  const branch = ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : "";
  if (run.head_branch !== branch || branch === "")
    problems.push(
      `candidate run ${JSON.stringify(id)} was dispatched at ${JSON.stringify(run.head_branch)}, not the receipt's ref branch ${JSON.stringify(ref)}; refusing`,
    );
  if (run.run_attempt !== receipt?.run_attempt)
    problems.push(
      `candidate run ${JSON.stringify(id)} attempt ${JSON.stringify(run.run_attempt)} is not the receipt's run_attempt ${JSON.stringify(receipt?.run_attempt)}; refusing`,
    );
  return problems;
}

/**
 * DEC-317 (a47): the release tag goes at S, the receipt's candidate commit.
 * Any other tag commit (a descendant, an unrelated commit, an unreadable ref)
 * refuses.
 */
export function tagBindingProblems(
  tagSha,
  receiptSha,
  tagName = "the release tag",
) {
  if (!SHA.test(str(tagSha)))
    return [
      `${tagName} resolves to ${JSON.stringify(tagSha)}, not a 40-hex commit; refusing`,
    ];
  if (!SHA.test(str(receiptSha)))
    return [
      `the receipt's S ${JSON.stringify(receiptSha)} is not a 40-hex candidate commit; refusing`,
    ];
  if (tagSha !== receiptSha)
    return [
      `${tagName} points at ${tagSha}, not the candidate receipt's S ${receiptSha}; the tag goes at S (DEC-317 (a47)); refusing`,
    ];
  return [];
}

/**
 * DEC-317 (a47): the release run's head M MUST EQUAL the candidate commit S.
 * (a47) supersedes (a44)'s proper-ancestor allowance: a proper ancestor,
 * descendant or unrelated commit refuses by name. Both arguments must be
 * 40-hex commit ids.
 */
export function headBindingProblems(
  releaseSha,
  receiptSha,
  label = "the release run head M",
) {
  if (!SHA.test(str(releaseSha)))
    return [
      `${label} ${JSON.stringify(releaseSha)} is not a 40-hex commit; refusing`,
    ];
  if (!SHA.test(str(receiptSha)))
    return [
      `the receipt's S ${JSON.stringify(receiptSha)} is not a 40-hex candidate commit; refusing`,
    ];
  if (releaseSha !== receiptSha)
    return [
      `${label} ${releaseSha} is not the candidate receipt's S ${receiptSha}; the release run's head M must equal the candidate commit S (DEC-317 (a47)); refusing`,
    ];
  return [];
}

const defaultGitRun = (args) =>
  spawnSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

/**
 * `git merge-base --is-ancestor <sha> <ref>`; fail closed on no result.
 * `run` is injectable: it receives the git argument array after `git` and may
 * return a number status or a spawnSync-like `{ status }` object.
 */
export function reachableProblems(
  sha,
  ref,
  {
    run = defaultGitRun,
    label = "the commit",
    relation = "is not reachable from",
  } = {},
) {
  if (!SHA.test(str(sha)))
    return [
      `${label} ${JSON.stringify(sha)} is not a 40-hex commit id; refusing`,
    ];
  if (typeof ref !== "string" || ref === "")
    return [`no ref was given to check ${label} ${sha} against; refusing`];
  let result;
  try {
    result = run(["merge-base", "--is-ancestor", sha, ref]);
  } catch (error) {
    return [
      `could not check whether ${label} ${sha} is reachable from ${ref}: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  if (result === undefined || result === null)
    return [
      `the reachability check for ${label} ${sha} against ${ref} returned no result; refusing`,
    ];
  const status = typeof result === "number" ? result : result.status;
  if (status !== 0) return [`${label} ${sha} ${relation} ${ref}; refusing`];
  return [];
}

/**
 * The DEC-317 (a47) proofs over the receipt's S, the release tag and the
 * release run head M: the tag resolves to S, M equals S (a47 supersedes
 * (a44)'s proper-ancestor allowance; the exported name is kept for
 * compatibility), and M is reachable from origin/main.
 */
export function a44Problems({
  receipt,
  releaseSha,
  tagSha,
  tagName = "the release tag",
  headRef = "origin/main",
  run = defaultGitRun,
} = {}) {
  const s = receipt && typeof receipt === "object" ? receipt.sha : undefined;
  return [
    ...tagBindingProblems(tagSha, s, tagName),
    ...headBindingProblems(releaseSha, s),
    ...reachableProblems(releaseSha, headRef, {
      run,
      label: "M, the release run head,",
      relation: "is not reachable from",
    }),
  ];
}

/**
 * The stored-candidate staging context (release.yml's `staging-context.json`):
 * the launcher and alias are X, never X-rc.N (DEC-317 (a17)).
 */
export function stagingContextProblems(context, { version } = {}) {
  if (context === null || typeof context !== "object" || Array.isArray(context))
    return [
      "staging-context.json is not an object; an unreadable staging context is not a bound release",
    ];
  const problems = [];
  if (!VERSION.test(str(version)))
    problems.push(
      `the expected release version ${JSON.stringify(version)} is not X.Y.Z; refusing`,
    );
  if (context.launcherVersion !== version)
    problems.push(
      `staging-context.json launcherVersion is ${JSON.stringify(context.launcherVersion)}, not this release's ${JSON.stringify(version)}; the stored-candidate route stages X, never an rc; refusing`,
    );
  if (context.aliasVersion !== version)
    problems.push(
      `staging-context.json aliasVersion is ${JSON.stringify(context.aliasVersion)}, not this release's ${JSON.stringify(version)}; the stored-candidate route stages X, never an rc; refusing`,
    );
  return problems;
}

/**
 * The receipt identity checks plan and finalize make after downloading the
 * retained release-candidate-receipt: S is a valid 40-hex commit, rc matches
 * the dispatched launcher_rc, and (when supplied) S equals the gate's exported
 * candidate_sha. Every receipt row is at X when `version` is supplied.
 */
export function receiptIdentityProblems(
  receipt,
  { version, launcherRc, candidateSha } = {},
) {
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt))
    return [
      "the retained candidate receipt is not an object; an unreadable receipt is not a bound candidate",
    ];
  const problems = [];
  if (!SHA.test(str(receipt.sha)))
    problems.push(
      `the candidate receipt's sha ${JSON.stringify(receipt.sha)} is not a 40-hex candidate commit S`,
    );
  if (candidateSha !== undefined) {
    if (!SHA.test(str(candidateSha)))
      problems.push(
        `the gate's candidate_sha ${JSON.stringify(candidateSha)} is not a 40-hex candidate commit S; refusing`,
      );
    else if (receipt.sha !== candidateSha)
      problems.push(
        `the candidate receipt names commit ${JSON.stringify(receipt.sha)}, not the gate's candidate_sha ${candidateSha}; refusing`,
      );
  }
  if (!isPositiveInteger(receipt.rc))
    problems.push(
      `the candidate receipt's rc ${JSON.stringify(receipt.rc)} is not the candidate's positive integer N`,
    );
  else if (
    launcherRc !== undefined &&
    String(receipt.rc) !== String(launcherRc)
  )
    problems.push(
      `the candidate receipt names rc ${receipt.rc}, but the dispatch names launcher_rc ${JSON.stringify(launcherRc)}; refusing`,
    );
  if (version !== undefined) {
    const rows = Array.isArray(receipt.tarballs) ? receipt.tarballs : [];
    for (const row of rows)
      if (
        row !== null &&
        typeof row === "object" &&
        !Array.isArray(row) &&
        row.version !== version
      )
        problems.push(
          `${row.name}: version ${JSON.stringify(row.version)} is not this release's ${version}; refusing`,
        );
  }
  return problems;
}

function main(argv) {
  const usage =
    "usage: stored-candidate-binding.mjs --jobs-json <file> --candidate-run <file> --receipt <file> --repository <owner/name> --tag-sha <40-hex S> --reachable-from <40-hex M> --head-reachable-from <ref> --version <x.y.z> [--sha <40-hex M>] [--launcher-rc <n>]  (DEC-317 (a47): the release run head M must equal the candidate commit S)";
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    if (at === -1) return undefined;
    const value = argv[at + 1];
    return value === undefined || value.startsWith("--") ? undefined : value;
  };
  const known = new Set([
    "--jobs-json",
    "--candidate-run",
    "--receipt",
    "--repository",
    "--sha",
    "--tag-sha",
    "--reachable-from",
    "--head-reachable-from",
    "--version",
    "--launcher-rc",
  ]);
  const stray = argv.filter(
    (arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""),
  );
  const jobsFile = flag("jobs-json");
  const candidateRunFile = flag("candidate-run");
  const receiptFile = flag("receipt");
  const repository = flag("repository");
  const sha = flag("sha");
  const tagSha = flag("tag-sha");
  const reachableFrom = flag("reachable-from");
  const headReachableFrom = flag("head-reachable-from");
  const version = flag("version");
  const launcherRc = flag("launcher-rc");
  if (
    stray.length ||
    !jobsFile ||
    !candidateRunFile ||
    !receiptFile ||
    !repository ||
    !tagSha ||
    !reachableFrom ||
    !headReachableFrom ||
    !version ||
    !SHA.test(tagSha) ||
    !SHA.test(reachableFrom) ||
    (sha !== undefined && !SHA.test(sha)) ||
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
  let candidateRun;
  try {
    candidateRun = JSON.parse(readFileSync(candidateRunFile, "utf8"));
  } catch (error) {
    console.error(
      `::error::the candidate run record ${JSON.stringify(candidateRunFile)} is unreadable (${error instanceof Error ? error.message : String(error)}); refusing`,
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
    version,
    launcherRc,
  });
  const problems = [
    ...stageJobProblems(jobs),
    ...candidateRunProblems(candidateRun, { repository, receipt }),
    ...checked.problems,
    ...(sha !== undefined && sha !== reachableFrom
      ? [
          `--sha ${sha} is not --reachable-from ${reachableFrom}; under DEC-317 (a47) both name the release run head M, which must equal the candidate commit S; refusing`,
        ]
      : []),
    ...a44Problems({
      receipt,
      releaseSha: reachableFrom,
      tagSha,
      headRef: headReachableFrom,
    }),
  ];
  if (problems.length || checked.binding === null) {
    for (const problem of problems) console.error(`::error::${problem}`);
    console.error(
      "Ruling 9 / DEC-317 (a47): the release run did not bind its stored candidate (M must equal S); refusing",
    );
    return 1;
  }
  const binding = checked.binding;
  console.error(
    `The release run staged a stored candidate: S=${binding.sha}, candidate run ${binding.candidateRunId}, launcher X, alias integrity bound; tag at S, M=S=${reachableFrom}, M reachable from ${headReachableFrom}`,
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

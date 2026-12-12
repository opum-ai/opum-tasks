#!/usr/bin/env node
// OTSK-665 (DEC-317 (a13) Q2 A and (a18)): the declaration cross-check.
//
// The operator declares a candidate-staged release by passing candidate_run_id,
// and that declaration alone decides whether the tag is the candidate's commit
// S or the staging run's commit M. A declaration trusted on the input alone
// would let a candidate-staged release be tagged M by omitting it, so the
// staging run's OWN jobs payload is the witness: the plan job's stored-candidate
// step concluded success when a candidate was staged and skipped when one was
// not, and that record does not expire with the artifacts. Both directions are
// refused when they disagree.
//
// Exit codes: 0 agreed (prints "declared" or "not-declared"), 1 refuse, 2 usage.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The release.yml plan job and the step that stages a stored candidate instead
 * of packing. Both are pinned by name here; release.yml must name them exactly
 * (test/otsk665-stage-from-candidate.test.ts asserts the workflow carries
 * them), so a rename cannot silently disable the cross-check.
 */
export const STAGE_JOB_NAME =
  "plan (stage list and tarball digests -- no credential)";
export const CANDIDATE_STAGE_STEP_NAME =
  "Verify the stored candidate against its receipt and stage those bytes (no re-pack)";
const RUN_ID = /^[1-9][0-9]{0,17}$/;

const str = (value) => (typeof value === "string" ? value : "");

/**
 * Every reason the declaration and the run's own record disagree; empty means
 * they agree and `declared` says which path to take.
 */
export function declarationProblems(jobs, { candidateRunId } = {}) {
  if (jobs === null || typeof jobs !== "object" || Array.isArray(jobs))
    return {
      problems: [
        "the jobs payload is not an object; a declaration cannot be cross-checked",
      ],
      declared: false,
    };
  const list = Array.isArray(jobs.jobs) ? jobs.jobs : null;
  if (list === null)
    return {
      problems: [
        "the jobs payload carries no jobs array; a declaration cannot be cross-checked",
      ],
      declared: false,
    };
  const declared = str(candidateRunId) !== "";
  if (declared && !RUN_ID.test(str(candidateRunId)))
    return {
      problems: [
        `the declared candidate run id ${JSON.stringify(candidateRunId)} is not a plain positive integer`,
      ],
      declared,
    };
  const stageJobs = list.filter(
    (job) =>
      job !== null && typeof job === "object" && job.name === STAGE_JOB_NAME,
  );
  if (stageJobs.length !== 1)
    return {
      problems: [
        `the jobs payload holds ${stageJobs.length} jobs named ${JSON.stringify(STAGE_JOB_NAME)}, expected exactly one`,
      ],
      declared,
    };
  const steps = Array.isArray(stageJobs[0].steps) ? stageJobs[0].steps : [];
  const named = steps.filter(
    (step) =>
      step !== null &&
      typeof step === "object" &&
      step.name === CANDIDATE_STAGE_STEP_NAME,
  );
  if (named.length !== 1)
    return {
      problems: [
        `the plan job carries ${named.length} steps named ${JSON.stringify(CANDIDATE_STAGE_STEP_NAME)}, expected exactly one; a renamed step cannot be cross-checked`,
      ],
      declared,
    };
  const conclusion = str(named[0].conclusion);
  if (declared) {
    if (conclusion !== "success")
      return {
        problems: [
          `candidate_run_id ${candidateRunId} was declared but the staging run's stored-candidate step concluded ${JSON.stringify(conclusion)}, not success`,
        ],
        declared,
      };
    return { problems: [], declared };
  }
  if (conclusion !== "skipped")
    return {
      problems: [
        `the staging run staged a stored candidate (its stored-candidate step concluded ${JSON.stringify(conclusion)}) but no candidate_run_id was declared; refusing to tag the staging run's commit`,
      ],
      declared,
    };
  return { problems: [], declared };
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set(["--jobs-json", "--candidate-run-id"]);
  const stray = argv.filter(
    (arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""),
  );
  if (
    stray.length ||
    argv.length !== 4 ||
    !flag("jobs-json") ||
    flag("candidate-run-id") === undefined
  ) {
    console.error(
      "usage: check-candidate-declaration.mjs --jobs-json <file> --candidate-run-id <digits or empty>",
    );
    return 2;
  }
  let jobs;
  try {
    jobs = JSON.parse(readFileSync(flag("jobs-json"), "utf8"));
  } catch (error) {
    console.error(
      `::error::the jobs payload is unreadable: ${error instanceof Error ? error.message : error}`,
    );
    return 1;
  }
  const { problems, declared } = declarationProblems(jobs, {
    candidateRunId: flag("candidate-run-id"),
  });
  if (problems.length) {
    for (const problem of problems) console.error(`::error::${problem}`);
    return 1;
  }
  console.log(declared ? "declared" : "not-declared");
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  process.exitCode = main(process.argv.slice(2));

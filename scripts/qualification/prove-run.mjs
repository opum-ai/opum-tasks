#!/usr/bin/env node

// OTSK-620, from opum-doc's approval of opum-ai/opum-tasks#43 (required before
// G1). A run whose head_sha is the commit being released is not a run that
// BUILT that commit: prepublication-qualification.yml also runs on
// pull_request, and a pull_request run builds refs/pull/N/merge while
// reporting the PR head as head_sha. A dev-to-main promotion PR whose head is
// the tag commit therefore supplies a bundle from a merge tree that is not the
// tag commit, and the artifact digest binding only proves the bytes belong to
// that run.
//
// Measured 2026-12-10 on this repository, commit
// a33bed93b147dab24414a32e71044edfb19856f0: two successful runs of
// prepublication-qualification.yml, 48441302308 event=pull_request and
// 48441295602 event=push, both reporting head_sha a33bed93, the same workflow
// path and head_repository. Only event distinguishes them, and a picker that
// takes the first success -- or the newest run, which was the pull_request one
// -- selects the merge-tree bundle.
//
// This is the which-run proof release-verify.yml already ran inline, moved
// here so both workflows share ONE implementation rather than two copies: the
// event must be an allowed one, the head repository must be this repository,
// head_sha must be the expected commit, and the workflow path must match. A
// missing or unreadable field refuses, because an unprovable run is not a
// proven run.
//
// Selection is deterministic: when several runs qualify, the newest by
// created_at is chosen, with the database id as the tiebreak, and every other
// qualifying id is printed. That is not a fallback to "any run" -- each
// candidate has passed the proof, so each one built the same commit from the
// same workflow path in this repository -- it is what keeps the ordinary
// release path (a push run at dev, a second push run at the main fast-forward,
// a rerun) from blocking a release.
//
// Exit codes: 0 proven, 1 refuse, 2 usage.

import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** `id` from the runs API; `databaseId` from `gh run list`. */
function runKey(run) {
  if (run === null || typeof run !== "object" || Array.isArray(run)) return "";
  const key = run.id ?? run.databaseId ?? "";
  return key === "" ? "" : String(key);
}

function listAllowed(events) {
  if (events.length === 0) return "no event";
  if (events.length === 1) return events[0];
  return `${events.slice(0, -1).join(", ")} or ${events[events.length - 1]}`;
}

/**
 * Every reason this run does not prove the expected commit; an empty array
 * means it does. Exported so each clause is testable without a token, a run
 * or the network.
 */
export function runProofProblems(
  run,
  { path, events = [], headRepository, headSha, headBranch } = {},
) {
  if (run === null || typeof run !== "object" || Array.isArray(run))
    return [
      "the run record is not an object; an unreadable run is not a proven run, so refusing",
    ];
  const problems = [];
  const label = runKey(run) === "" ? "the run" : `run ${runKey(run)}`;

  const actualPath = typeof run.path === "string" ? run.path : "";
  if (!path) problems.push("no workflow path was given to prove against");
  else if (!actualPath)
    problems.push(`${label} carries no workflow path; refusing`);
  else if (actualPath !== path)
    problems.push(
      `${label} was created by '${actualPath}', not ${path}; refusing`,
    );

  const actualEvent = typeof run.event === "string" ? run.event : "";
  if (events.length === 0)
    problems.push("no allowed event was given to prove against");
  else if (!actualEvent) problems.push(`${label} reports no event; refusing`);
  else if (!events.includes(actualEvent))
    problems.push(
      `${label} was triggered by '${actualEvent}', not ${listAllowed(events)}; a pull_request run builds refs/pull/N/merge while reporting the PR head as head_sha, so its artifacts cannot prove the commit; refusing`,
    );

  const actualRepository =
    typeof run.head_repository?.full_name === "string"
      ? run.head_repository.full_name
      : "";
  if (!headRepository)
    problems.push("no head repository was given to prove against");
  else if (!actualRepository)
    problems.push(`${label} records no head repository; refusing`);
  else if (actualRepository !== headRepository)
    problems.push(
      `${label} came from head repository '${actualRepository}', not ${headRepository}; a fork run cannot prove this repository's commit; refusing`,
    );

  const actualSha = typeof run.head_sha === "string" ? run.head_sha : "";
  if (!headSha) problems.push("no commit was given to prove against");
  else if (!actualSha) problems.push(`${label} records no head sha; refusing`);
  else if (actualSha !== headSha)
    problems.push(`${label} ran at ${actualSha}, not ${headSha}; refusing`);

  if (headBranch !== undefined) {
    const actualBranch =
      typeof run.head_branch === "string" ? run.head_branch : "";
    if (!actualBranch)
      problems.push(`${label} records no head branch; refusing`);
    else if (actualBranch !== headBranch)
      problems.push(
        `${label} was created at '${actualBranch}', not ${headBranch}; refusing`,
      );
  }
  return problems;
}

/** Newest first by created_at, then by database id, so selection is stable. */
function compareRunsNewestFirst(left, right) {
  const leftCreated =
    typeof left.created_at === "string" ? left.created_at : "";
  const rightCreated =
    typeof right.created_at === "string" ? right.created_at : "";
  if (leftCreated !== rightCreated) return leftCreated < rightCreated ? 1 : -1;
  return Number(runKey(right)) - Number(runKey(left));
}

/**
 * Prove every run in the list and choose the newest qualifying one. Returns
 * the chosen run, every qualifying run in choice order, and each rejected run
 * with its reasons, so a refusal can name what was in front of it.
 */
export function selectQualificationRun(runs, expectations) {
  if (!Array.isArray(runs))
    return {
      chosen: null,
      qualifying: [],
      rejected: [],
      problems: [
        "the run list is not an array; an unreadable run list is not a proven run, so refusing",
      ],
    };
  const qualifying = [];
  const rejected = [];
  for (const run of runs) {
    const problems = runProofProblems(run, expectations);
    if (problems.length === 0) qualifying.push(run);
    else rejected.push({ id: runKey(run), problems });
  }
  const ordered = [...qualifying].sort(compareRunsNewestFirst);
  return {
    chosen: ordered[0] ?? null,
    qualifying: ordered,
    rejected,
    problems: [],
  };
}

function flagValues(argv, name) {
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === `--${name}`) {
      const value = argv[index + 1];
      if (value !== undefined) values.push(value);
      index += 1;
    }
  }
  return values;
}

function flagValue(argv, name) {
  return flagValues(argv, name)[0];
}

function usage() {
  console.error(
    [
      "usage: prove-run.mjs --runs-json <file> --path <workflow-path>",
      "  --event <event> [--event <event>] --head-repository <owner/repo>",
      "  --head-sha <sha> [--head-branch <branch>]",
      "",
      "The file holds one run object or an array of them, as returned by",
      "GET /repos/{owner}/{repo}/actions/runs/{run_id}.",
    ].join("\n"),
  );
}

async function main(argv) {
  const runsFile = flagValue(argv, "runs-json");
  const path = flagValue(argv, "path");
  const events = flagValues(argv, "event");
  const headRepository = flagValue(argv, "head-repository");
  const headSha = flagValue(argv, "head-sha");
  const headBranch = flagValue(argv, "head-branch");
  if (
    !runsFile ||
    !path ||
    events.length === 0 ||
    !headRepository ||
    !headSha
  ) {
    usage();
    return 2;
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(runsFile, "utf8"));
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(
      `::error::could not read the run list from ${runsFile} (${message}); an unreadable run is not a proven run, so refusing`,
    );
    return 1;
  }
  const runs = Array.isArray(parsed) ? parsed : [parsed];
  const result = selectQualificationRun(runs, {
    path,
    events,
    headRepository,
    headSha,
    ...(headBranch === undefined ? {} : { headBranch }),
  });
  for (const problem of result.problems) console.error(`::error::${problem}`);
  if (result.problems.length !== 0) return 1;
  if (result.chosen === null) {
    for (const rejected of result.rejected)
      console.error(
        `rejected run ${rejected.id || "(no id)"}: ${rejected.problems.join("; ")}`,
      );
    console.error(
      `::error::no run of ${path} in ${headRepository} triggered by ${listAllowed(events)} built ${headSha}; a pull_request run builds refs/pull/N/merge while reporting the PR head as head_sha, so none of the runs above proves the commit; refusing`,
    );
    return 1;
  }
  console.log(`run_id=${runKey(result.chosen)}`);
  if (result.qualifying.length > 1)
    console.log(
      `qualifying: ${result.qualifying.map(runKey).join(" ")}; chose ${runKey(result.chosen)} (newest by created_at, database id as the tiebreak)`,
    );
  for (const rejected of result.rejected)
    console.log(
      `rejected: run ${rejected.id || "(no id)"}: ${rejected.problems.join("; ")}`,
    );
  console.log(
    `proven: run ${runKey(result.chosen)} of ${path} in ${headRepository} triggered by ${listAllowed(events)} built ${headSha}`,
  );
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

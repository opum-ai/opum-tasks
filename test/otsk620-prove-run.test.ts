import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  runProofProblems,
  selectQualificationRun,
} from "../scripts/qualification/prove-run.mjs";

/**
 * OTSK-620, from opum-doc's approval of opum-ai/opum-tasks#43. A run whose
 * head_sha is the tag commit did not necessarily BUILD that commit: a
 * pull_request qualification run builds refs/pull/N/merge and reports the PR
 * head as head_sha. The two fixtures below are the measured pair on this
 * repository at a33bed9 (the #43 head), with their real events, created_at
 * values and ids: the pull_request run is NEWER than the push run, so a
 * newest-run picker alone would still select the merge-tree bundle.
 */

const repo = join(import.meta.dir, "..");
const releasePath = join(repo, ".github", "workflows", "release.yml");
const verifyPath = join(repo, ".github", "workflows", "release-verify.yml");
const scriptPath = join(repo, "scripts", "qualification", "prove-run.mjs");

const SHA = "a33bed93b147dab24414a32e71044edfb19856f0";
const WORKFLOW = ".github/workflows/prepublication-qualification.yml";
const REPOSITORY = "opum-ai/opum-tasks";

const pushRun = {
  id: 48441295602,
  created_at: "2026-12-10T00:36:59Z",
  event: "push",
  path: WORKFLOW,
  head_sha: SHA,
  head_branch: "fix/OTSK-619-receipt-gate",
  head_repository: { full_name: REPOSITORY },
};

const pullRequestRun = {
  id: 48441302308,
  created_at: "2026-12-10T00:37:01Z",
  event: "pull_request",
  path: WORKFLOW,
  head_sha: SHA,
  head_branch: "fix/OTSK-619-receipt-gate",
  head_repository: { full_name: REPOSITORY },
};

const expectations = {
  path: WORKFLOW,
  events: ["push", "workflow_dispatch"],
  headRepository: REPOSITORY,
  headSha: SHA,
};

const temps: string[] = [];

afterAll(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function runsFile(runs: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "otsk620-"));
  temps.push(dir);
  const path = join(dir, "runs.json");
  await writeFile(path, JSON.stringify(runs));
  return path;
}

async function workflows() {
  const [release, verify] = await Promise.all([
    readFile(releasePath, "utf8"),
    readFile(verifyPath, "utf8"),
  ]);
  return { release, verify };
}

/** Run the gate's own invocation over a runs file, as release.yml does. */
function proveRuns(path: string) {
  return spawnSync(
    Bun.which("node") ?? "node",
    [
      scriptPath,
      "--runs-json",
      path,
      "--path",
      WORKFLOW,
      "--event",
      "push",
      "--event",
      "workflow_dispatch",
      "--head-repository",
      REPOSITORY,
      "--head-sha",
      SHA,
    ],
    { encoding: "utf8" },
  );
}

test("OTSK-620: a push run at the commit is proven", () => {
  expect(runProofProblems(pushRun, expectations)).toEqual([]);
});

test("OTSK-620: a workflow_dispatch run at the commit is proven", () => {
  expect(
    runProofProblems({ ...pushRun, event: "workflow_dispatch" }, expectations),
  ).toEqual([]);
});

test("OTSK-620: a pull_request run with a matching head_sha is REFUSED", () => {
  const problems = runProofProblems(pullRequestRun, expectations);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("pull_request");
  expect(problems[0]).toContain("refs/pull/N/merge");
});

test("OTSK-620: a fork run is refused", () => {
  const problems = runProofProblems(
    { ...pushRun, head_repository: { full_name: "someone/fork" } },
    expectations,
  );
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("someone/fork");
  expect(problems[0]).toContain(REPOSITORY);
});

test("OTSK-620: a run at another commit is refused", () => {
  const problems = runProofProblems(
    { ...pushRun, head_sha: "0".repeat(40) },
    expectations,
  );
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("0".repeat(40));
  expect(problems[0]).toContain(SHA);
});

test("OTSK-620: a run of another workflow is refused", () => {
  const problems = runProofProblems(
    { ...pushRun, path: ".github/workflows/release.yml" },
    expectations,
  );
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(".github/workflows/release.yml");
  expect(problems[0]).toContain(WORKFLOW);
});

test("OTSK-620: a run dispatched at another ref is refused when a branch is required", () => {
  const problems = runProofProblems(pushRun, {
    ...expectations,
    headBranch: "v9.9.9",
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("fix/OTSK-619-receipt-gate");
  expect(problems[0]).toContain("v9.9.9");
  expect(
    runProofProblems(pushRun, {
      ...expectations,
      headBranch: pushRun.head_branch,
    }),
  ).toEqual([]);
});

test("OTSK-620: missing fields are refused, never proven", () => {
  for (const field of ["path", "event", "head_sha", "head_repository"]) {
    const run: Record<string, unknown> = { ...pushRun };
    delete run[field];
    expect(runProofProblems(run, expectations)).not.toEqual([]);
  }
  const noBranch: Record<string, unknown> = { ...pushRun };
  delete noBranch.head_branch;
  expect(
    runProofProblems(noBranch, {
      ...expectations,
      headBranch: pushRun.head_branch,
    }),
  ).not.toEqual([]);
  expect(runProofProblems(null, expectations)).not.toEqual([]);
  expect(runProofProblems([], expectations)).not.toEqual([]);
});

test("OTSK-620: the newest qualifying run is chosen, database id as tiebreak", () => {
  const older = { ...pushRun, id: 100, created_at: "2026-12-10T00:30:00Z" };
  const newer = { ...pushRun, id: 99, created_at: "2026-12-10T00:40:00Z" };
  expect(selectQualificationRun([older, newer], expectations).chosen?.id).toBe(
    99,
  );

  const sameMinute = {
    ...pushRun,
    id: 100,
    created_at: "2026-12-10T00:40:00Z",
  };
  const tie = { ...pushRun, id: 101, created_at: "2026-12-10T00:40:00Z" };
  expect(
    selectQualificationRun([sameMinute, tie], expectations).chosen?.id,
  ).toBe(101);
});

test("OTSK-620: a newer pull_request run at the same sha is never chosen over an older push run", () => {
  const selection = selectQualificationRun(
    [pullRequestRun, pushRun],
    expectations,
  );
  expect(selection.chosen?.id).toBe(pushRun.id);
  expect(selection.qualifying.map((run) => run.id)).toEqual([pushRun.id]);
  expect(selection.rejected.map((entry) => entry.id)).toEqual([
    String(pullRequestRun.id),
  ]);
  expect(selection.rejected[0].problems.join("; ")).toContain("pull_request");
});

test("OTSK-620: the CLI selects the push run over the newer pull_request run", async () => {
  const path = await runsFile([pullRequestRun, pushRun]);
  const run = proveRuns(path);
  expect(run.status).toBe(0);
  expect(String(run.stdout)).toContain(`run_id=${pushRun.id}`);
  expect(String(run.stdout)).not.toContain(`run_id=${pullRequestRun.id}`);
  expect(String(run.stdout)).toContain("rejected: run 48441302308");
});

test("OTSK-620: the CLI refuses when every run is a pull_request run", async () => {
  const path = await runsFile([pullRequestRun]);
  const run = proveRuns(path);
  expect(run.status).toBe(1);
  expect(String(run.stdout)).not.toContain("run_id=");
  expect(String(run.stderr)).toContain("rejected run 48441302308");
  expect(String(run.stderr)).toContain("refs/pull/N/merge");
});

test("OTSK-620: the CLI refuses an empty candidate list", async () => {
  const path = await runsFile([]);
  const run = proveRuns(path);
  expect(run.status).toBe(1);
  expect(String(run.stdout)).not.toContain("run_id=");
  expect(String(run.stderr)).toContain("no run of");
  expect(String(run.stderr)).toContain(SHA);
});

test("OTSK-620: the gate proves the qualification run with the shared script", async () => {
  const { release } = await workflows();
  expect(release).toContain("scripts/qualification/prove-run.mjs");
  expect(release).toContain(`--path ${WORKFLOW}`);
  expect(release).toContain("--event push \\");
  expect(release).toContain("--event workflow_dispatch \\");
  expect(release).toContain('--head-repository "${GITHUB_REPOSITORY}"');
  expect(release).toContain('--head-sha "${GITHUB_SHA}"');
  // The picker this replaced selected by success alone, which is the defect:
  // a pull_request run at the same commit is a success too.
  expect(release).not.toContain(
    'select(.conclusion=="success")][0].databaseId',
  );
});

test("OTSK-620: release-verify proves its run with the same script", async () => {
  const { verify } = await workflows();
  expect(verify).toContain("scripts/qualification/prove-run.mjs");
});

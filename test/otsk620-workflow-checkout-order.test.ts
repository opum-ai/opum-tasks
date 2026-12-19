import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { load } from "js-yaml";

/**
 * OTSK-620 follow-up, from opum-doc's review of #44: release-verify.yml's
 * verify job ran `node scripts/qualification/prove-run.mjs` while its only
 * actions/checkout came later, so the workspace was empty and every dispatch
 * exited 2 before verifying anything. The inline jq clauses it replaced
 * needed no checkout, which is how the reorder slipped through. No test
 * checked step order, so this one makes the class mechanical: in every job of
 * every workflow, a step that runs `node scripts/` must come after a
 * checkout.
 */

const repo = join(import.meta.dir, "..");
const workflowsDir = join(repo, ".github", "workflows");

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  steps?: WorkflowStep[];
}

interface Workflow {
  jobs?: Record<string, WorkflowJob>;
}

interface Scan {
  files: string[];
  scriptStepsByJob: Record<string, number>;
  jobs: number;
  scriptSteps: number;
  violations: string[];
}

const isCheckout = (step: WorkflowStep): boolean =>
  typeof step.uses === "string" && /^actions\/checkout@/.test(step.uses);

/** A step whose run block executes a repository script with `node`. */
const runsRepositoryScript = (step: WorkflowStep): boolean =>
  typeof step.run === "string" &&
  /(?:^|[\s;&|(){}])node\s+scripts\//m.test(step.run);

async function scanWorkflows(): Promise<Scan> {
  const files = (await readdir(workflowsDir))
    .filter((file) => /\.ya?ml$/.test(file))
    .sort();
  const scan: Scan = {
    files,
    scriptStepsByJob: {},
    jobs: 0,
    scriptSteps: 0,
    violations: [],
  };
  for (const file of files) {
    const parsed = load(
      await readFile(join(workflowsDir, file), "utf8"),
    ) as Workflow | null;
    if (!parsed || typeof parsed !== "object") {
      throw new Error(`${file} did not parse as a YAML mapping`);
    }
    const jobs = parsed.jobs ?? {};
    for (const [jobName, job] of Object.entries(jobs)) {
      scan.jobs += 1;
      let checkedOut = false;
      for (const [index, step] of (job.steps ?? []).entries()) {
        if (isCheckout(step)) {
          checkedOut = true;
        } else if (runsRepositoryScript(step)) {
          scan.scriptSteps += 1;
          const key = `${file}::${jobName}`;
          scan.scriptStepsByJob[key] = (scan.scriptStepsByJob[key] ?? 0) + 1;
          if (!checkedOut) {
            scan.violations.push(
              `${file} :: ${jobName} :: step ${index + 1} (${step.name ?? "unnamed"}) runs node scripts/ before any actions/checkout`,
            );
          }
        }
      }
    }
  }
  return scan;
}

test("every job checks out the repository before running node scripts/", async () => {
  const scan = await scanWorkflows();

  // Positive controls: the scan must have read real workflows, real jobs and
  // real run blocks. These floors sit below the 2026-12-10 baseline (8
  // workflows, 14 jobs, 27 node-scripts steps) so a legitimate removal does
  // not redden the guard; a value at or near zero means the parser stopped
  // reading YAML rather than that the workflows are clean.
  expect(scan.files).toContain("release-verify.yml");
  expect(scan.files.length).toBeGreaterThanOrEqual(8);
  expect(scan.jobs).toBeGreaterThanOrEqual(14);
  expect(scan.scriptSteps).toBeGreaterThanOrEqual(20);
  // Sentinel: a known script step in a known job is visible to the scan.
  expect(scan.scriptStepsByJob["release.yml::plan"]).toBeGreaterThan(0);
  // OTSK-630: the credential job runs no repository script at all.
  expect(scan.scriptStepsByJob["release.yml::publish"]).toBeUndefined();

  expect(
    scan.violations,
    `scanned ${scan.files.length} workflows, ${scan.jobs} jobs, ${scan.scriptSteps} node-scripts steps`,
  ).toEqual([]);
});

test("release-verify's verify job checks out the dispatched tag uncredentialed and keeps the proven-sha checkout", async () => {
  const workflow = load(
    await readFile(join(workflowsDir, "release-verify.yml"), "utf8"),
  ) as Workflow;
  const verify = workflow.jobs?.verify;
  expect(verify, "release-verify.yml must have a verify job").toBeDefined();
  const checkouts = (verify?.steps ?? []).filter((step) => isCheckout(step));

  // Both checkouts are kept: the dispatched tag commit, and the sha the proof
  // returned. The generic test above owns their order and the proof step.
  expect(checkouts).toHaveLength(2);

  const dispatched = checkouts.find(
    (step) => step.with?.ref === "${{ github.sha }}",
  );
  expect(dispatched, "a checkout of the dispatched tag commit").toBeDefined();
  expect(dispatched?.with?.["persist-credentials"]).toBe(false);

  const proven = checkouts.find(
    (step) => step.with?.ref === "${{ steps.staging.outputs.sha }}",
  );
  expect(proven, "the proven-sha checkout").toBeDefined();
  expect(proven?.with?.["persist-credentials"]).toBe(false);

  // Both pin the same actions/checkout commit as the rest of the file.
  const pins = checkouts.map((step) => step.uses?.split("@")[1]);
  expect(new Set(pins).size).toBe(1);
});

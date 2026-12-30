// OTSK-665 (DEC-317 (a13) Q2, (a17), (a47); RULING 9 / (a38)): the
// stored-candidate stage path in release.yml, its verifier, the bundle
// materializer, the receipt-derived stage plan and the retained receipt that
// release-promote's gate reads as its witness. DEC-317 (a47) requires the
// release run's head M to EQUAL the candidate commit S at every stage gate.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import * as yaml from "js-yaml";

import {
  credentialJobProblems,
  RELEASE_PROFILE,
} from "../scripts/qualification/credential-job-guard.mjs";
import {
  CANDIDATE_EQUIVALENCE_NOTE,
  stageCandidateBundle,
} from "../scripts/qualification/stage-candidate-bundle.mjs";
import {
  buildReceiptPlan,
  receiptStageSpecs,
} from "../scripts/qualification/stage-plan.mjs";
import {
  candidateRunProblems,
  candidateStagingProblems,
  expectedTarballs,
  reachableProblems,
  sha512Integrity,
} from "../scripts/verify-candidate.mjs";

const ROOT = join(import.meta.dir, "..");
const RELEASE = join(ROOT, ".github", "workflows", "release.yml");
const FIXTURE = join(ROOT, "test", "fixtures", "gh-attestation-verify.json");
const NODE = Bun.which("node") ?? "node";

const TAG_GATE = "startsWith(github.ref, 'refs/tags/v')";
const GATE_IF =
  "!cancelled() && startsWith(github.ref, 'refs/tags/v') && (needs.stage-candidate.result == 'success' || (inputs.candidate_run_id == '' && needs.stage-candidate.result == 'skipped'))";
// B2 / DEC-317 (a18): the four jobs downstream of gate pin !cancelled() plus
// an explicit result check for EVERY need, so the ordinary tag route (where
// stage-candidate is skipped) still runs, a failed upstream job stops it, and
// a cancelled run stops it too (always() stays true on cancel).
const PREFLIGHT_IF =
  "!cancelled() && startsWith(github.ref, 'refs/tags/v') && needs.gate.result == 'success'";
const PLAN_IF =
  "!cancelled() && startsWith(github.ref, 'refs/tags/v') && needs.gate.result == 'success'";
// OTSK-727: publish additionally requires inputs.publish == true, so a dry run
// (publish=false) never enters the credential job.
const PUBLISH_IF =
  "!cancelled() && startsWith(github.ref, 'refs/tags/v') && inputs.publish == true && needs.gate.result == 'success' && needs.preflight.result == 'success' && needs.plan.result == 'success'";
const RECORD_IF =
  "!cancelled() && startsWith(github.ref, 'refs/tags/v') && inputs.publish == true && needs.gate.result == 'success' && needs.plan.result == 'success' && needs.publish.result == 'success'";
const S = "a".repeat(40);
const M = "b".repeat(40);
const X = "1.0.0";

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  run?: string;
};
type Job = {
  name?: string;
  if?: string;
  needs?: string | string[];
  "runs-on"?: string;
  environment?: unknown;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: Step[];
};
type Workflow = {
  on: {
    workflow_dispatch: {
      inputs: Record<
        string,
        {
          description?: string;
          type?: string;
          default?: unknown;
          required?: boolean;
        }
      >;
    };
  };
  jobs: Record<string, Job>;
};

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

function release(): { text: string; doc: Workflow } {
  const text = readFileSync(RELEASE, "utf8");
  return { text, doc: yaml.load(text) as Workflow };
}

function stepNamed(job: Job | undefined, name: string): Step {
  const step = (job?.steps ?? []).find((candidate) => candidate.name === name);
  if (step === undefined)
    throw new Error(`no step named ${JSON.stringify(name)}`);
  return step;
}

function isTagGated(expression: string | undefined): boolean {
  return String(expression ?? "")
    .split("&&")
    .map((conjunct) => conjunct.trim())
    .includes(TAG_GATE);
}

function runBash(
  script: string,
  env: Record<string, string>,
  cwd?: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("bash", ["-c", script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function outputMap(path: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of readFileSync(path, "utf8").split("\n"))
    if (line !== "") {
      const at = line.indexOf("=");
      map.set(line.slice(0, at), line.slice(at + 1));
    }
  return map;
}

// --- tarball fixtures -------------------------------------------------------

type Member = { name: string; body?: string };

function tarBytes(members: Member[]): Buffer {
  const blocks: Buffer[] = [];
  for (const member of members) {
    const content = Buffer.from(member.body ?? "", "utf8");
    const header = Buffer.alloc(512);
    header.write(member.name, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
    blocks.push(
      header,
      content,
      Buffer.alloc((512 - (content.length % 512)) % 512),
    );
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const tarball = (name: string, version = X, extra = true): Buffer =>
  gzipSync(
    tarBytes([
      {
        name: "package/package.json",
        body: `${JSON.stringify({ name, version })}\n`,
      },
      ...(extra ? [{ name: "package/README.md", body: "readme\n" }] : []),
    ]),
  );

type ExpectedRow = ReturnType<typeof expectedTarballs>[number];
type StoredRow = ExpectedRow & { integrity: string };
type Change = { name?: string; version?: string; bytes?: Buffer };

function candidateDirectory(
  over: (row: ExpectedRow, index: number) => Change = () => ({}),
): { dir: string; rows: StoredRow[] } {
  const dir = temp("otsk665-candidate-");
  const rows: StoredRow[] = expectedTarballs(X).map((row, index) => {
    const change = over(row, index);
    const name = change.name ?? row.name;
    const version = change.version ?? row.version;
    writeFileSync(
      join(dir, row.filename),
      change.bytes ?? tarball(name, version),
    );
    return {
      ...row,
      integrity: sha512Integrity(readFileSync(join(dir, row.filename))),
    };
  });
  return { dir, rows };
}

function receiptObject(
  rows: StoredRow[],
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    repository: "opum-ai/opum-tasks",
    workflow: ".github/workflows/release.yml",
    run_id: 4242,
    run_attempt: 1,
    ref: "refs/heads/release/1.0.0",
    sha: S,
    rc: 1,
    tarballs: rows.map((row) => ({ ...row, attestation_id: "12345" })),
    ...over,
  };
}

function writeReceipt(_dir: string, receipt: unknown): string {
  // The workflow keeps the receipt in candidate-receipt-dl/, apart from the
  // eight tarballs in candidate-dl/; the materializer refuses any extra file
  // beside the tarballs.
  const receiptDir = temp("otsk665-receipt-");
  const path = join(receiptDir, "candidate-receipt.json");
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
  return path;
}

const stagingInput = (dir: string, over: Record<string, unknown> = {}) => ({
  dir,
  repository: "opum-ai/opum-tasks",
  runId: "4242",
  // DEC-317 (a47): the release run head M equals the receipt's candidate commit
  // S; the accepted case has M == S.
  sha: S,
  version: X,
  ...over,
});

// --- workflow shape ---------------------------------------------------------

test("release.yml has the candidate_run_id input, the exact stage job, its retained receipt and the branch refusal", async () => {
  const { text, doc } = await release();
  const inputs = doc.on.workflow_dispatch.inputs;
  expect(inputs.candidate_run_id).toEqual({
    description: expect.any(String),
    type: "string",
    default: "",
    required: false,
  });
  expect(inputs.candidate_run_id.description).toContain("stored-candidate");
  expect(RELEASE_PROFILE.inputs).toContainEqual({
    name: "candidate_run_id",
    type: "string",
    default: "",
    required: false,
  });

  // The display name and the retained artifact name are jointly fixed with
  // release-promote's Ruling 9 gate (scripts/qualification/stored-candidate-binding.mjs).
  const stage = doc.jobs["stage-candidate"];
  expect(stage).toBeDefined();
  expect(stage.name).toBe(
    "stage from a stored candidate (verify; no credential)",
  );
  expect(stage.if).toContain(`inputs.candidate_run_id != ''`);
  expect(isTagGated(stage.if)).toBe(true);
  expect(stage.needs).toBeUndefined();
  expect(stage.environment).toBeUndefined();
  expect(stage.permissions).toEqual({
    contents: "read",
    actions: "read",
    attestations: "read",
  });
  expect(stage.outputs).toEqual({
    sha: "${{ steps.verified.outputs.sha }}",
    version: "${{ steps.version.outputs.version }}",
    candidate_run_id: "${{ steps.verified.outputs.candidate_run_id }}",
    candidate_rc: "${{ steps.verified.outputs.candidate_rc }}",
    launcher_integrity: "${{ steps.verified.outputs.launcher_integrity }}",
    alias_integrity: "${{ steps.verified.outputs.alias_integrity }}",
    bundle_artifact_id: "${{ steps.artifacts.outputs.bundle_id }}",
    bundle_digest: "${{ steps.artifacts.outputs.bundle_digest }}",
    receipt_artifact_id: "${{ steps.artifacts.outputs.receipt_id }}",
    receipt_digest: "${{ steps.artifacts.outputs.receipt_digest }}",
  });
  // No credential-bearing scope or environment reaches the stage job.
  const stageText = JSON.stringify(stage);
  expect(stageText).not.toContain("id-token");
  expect(stageText).not.toContain("NPM_STAGE_TOKEN");
  expect(stageText).not.toContain("attestations: write");
  expect(stageText).not.toContain("environment");
  const secretRefs = [
    ...new Set(stageText.match(/secrets\.[A-Za-z0-9_]+/g) ?? []),
  ];
  expect(secretRefs).toEqual(["secrets.GITHUB_TOKEN"]);

  // Full-history checkout first, then node 24.
  const steps = stage.steps ?? [];
  expect(steps[0]?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
  expect(steps[0]?.with).toEqual({
    ref: "${{ github.sha }}",
    "fetch-depth": 0,
    "persist-credentials": false,
  });
  expect(steps[1]?.uses).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/);
  expect(steps[1]?.with).toEqual({ "node-version": 24 });

  // The run steps carry no ${{ }} interpolation and reach the verifier,
  // stage-plan and materializer with the flags the ruling names.
  for (const step of steps)
    if (typeof step.run === "string") expect(step.run).not.toContain("${{");
  const allRuns = steps.map((step) => step.run ?? "").join("\n");
  expect(allRuns).toContain("git rev-parse HEAD");
  expect(allRuns).toContain("refs/tags/v${version}");
  expect(allRuns).toContain(
    'gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${CANDIDATE_RUN_ID}/artifacts"',
  );
  expect(allRuns).toContain(
    "scripts/qualification/require-artifact-binding.mjs",
  );
  expect(allRuns).toContain(
    'git fetch --no-tags origin "+refs/heads/main:refs/remotes/origin/main"',
  );
  expect(allRuns).toContain(
    'gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${CANDIDATE_RUN_ID}" > candidate-run.json',
  );
  for (const flag of [
    "--receipt candidate-receipt-dl/candidate-receipt.json",
    "--run-json candidate-run.json",
    "--dir candidate-dl",
    '--run-id "${CANDIDATE_RUN_ID}"',
    '--sha "${GITHUB_SHA}"',
    '--version "${VERSION}"',
    '--reachable-from "${GITHUB_SHA}"',
    "--head-reachable-from origin/main",
    "--out verified-tarballs",
  ])
    expect(allRuns).toContain(flag);
  for (const flag of [
    "gh attestation verify",
    '--signer-workflow "${GITHUB_REPOSITORY}/.github/workflows/release.yml"',
    '--source-ref "${source_ref}"',
    '--source-digest "${source_digest}"',
    "--deny-self-hosted-runners",
    "--format json",
    ".verificationResult.signature.certificate.runInvocationURI == $uri",
    '[ "$count" = "8" ]',
  ])
    expect(allRuns).toContain(flag);
  expect(allRuns).toContain("scripts/qualification/stage-candidate-bundle.mjs");
  expect(allRuns).toContain("--out candidate");

  // The two uploaded artifacts: the 30-day bundle and the 90-day retained
  // receipt release-promote's gate downloads.
  const uploads = steps.filter((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  expect(
    uploads.map((step) => ({
      name: step.with?.name,
      path: step.with?.path,
      ifNoFiles: step.with?.["if-no-files-found"],
      retention: step.with?.["retention-days"],
    })),
  ).toEqual([
    {
      name: "stored-candidate-bundle",
      path: "candidate",
      ifNoFiles: "error",
      retention: 30,
    },
    {
      name: "release-candidate-receipt",
      path: "candidate-receipt-dl/candidate-receipt.json",
      ifNoFiles: "error",
      retention: 90,
    },
  ]);
  // DEC-317 (a47): the verify step (where M == S is enforced) precedes every
  // upload step, so unverified bytes are never uploaded.
  const verifyIndex = steps.findIndex(
    (step) => step.name === "Verify the stored candidate against its receipt",
  );
  const uploadIndexes = steps
    .map((step, index) =>
      step.uses?.startsWith("actions/upload-artifact@") ? index : -1,
    )
    .filter((index) => index >= 0);
  expect(verifyIndex).toBeGreaterThan(-1);
  expect(uploadIndexes).toHaveLength(2);
  for (const index of uploadIndexes)
    expect(
      verifyIndex,
      `verify step must precede upload step ${index}`,
    ).toBeLessThan(index);

  // A branch dispatch (pack-only) refuses candidate_run_id with exit 2.
  const refuse = stepNamed(
    doc.jobs.pack,
    "Refuse a branch dispatch that asks to publish",
  );
  expect(refuse.env).toEqual({
    PUBLISH_INPUT: "${{ inputs.publish }}",
    CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
  });
  expect(refuse.run).toContain('if [ -n "$CANDIDATE_RUN_ID" ]');
  expect(refuse.run).toContain("candidate_run_id is release-mode");
  expect(refuse.run).toContain("exit 2");

  // The guard still accepts the workflow and rejects attestations: write here.
  expect(credentialJobProblems(text)).toEqual([]);
  const written = text.replace(
    "      attestations: read\n",
    "      attestations: write\n",
  );
  expect(written).not.toBe(text);
  expect(credentialJobProblems(written).join("\n")).toContain(
    "sets attestations",
  );
});

test("gate runs on the ordinary tag dispatch and on a candidate dispatch only when stage-candidate succeeded", async () => {
  const { doc } = await release();
  const gate = doc.jobs.gate;
  expect(gate.needs).toEqual(["stage-candidate"]);
  expect(gate.if).toBe(GATE_IF);
  expect(isTagGated(gate.if)).toBe(true);

  // The truth table of GATE_IF over (tag ref, candidate_run_id, stage result).
  const evaluates = (
    tag: boolean,
    candidateRunId: string,
    result: string,
  ): boolean =>
    true &&
    tag &&
    (result === "success" || (candidateRunId === "" && result === "skipped"));
  expect(evaluates(true, "", "skipped")).toBe(true);
  expect(evaluates(true, "4242", "success")).toBe(true);
  expect(evaluates(true, "4242", "skipped")).toBe(false);
  expect(evaluates(true, "4242", "failure")).toBe(false);
  expect(evaluates(true, "4242", "cancelled")).toBe(false);
  expect(evaluates(true, "", "failure")).toBe(false);
  expect(evaluates(false, "", "skipped")).toBe(false);
  expect(evaluates(false, "4242", "success")).toBe(false);
  // The empty-input/success corner is unreachable because stage-candidate's
  // own tag-gated if requires a non-empty candidate_run_id.
  expect(doc.jobs["stage-candidate"].if).toContain(
    "inputs.candidate_run_id != ''",
  );
});

type NeedsResults = Record<string, string>;

function evaluateJobCondition(
  expression: string | undefined,
  {
    tag,
    publish,
    needs,
    cancelled = false,
  }: {
    tag: boolean;
    publish: boolean;
    needs: NeedsResults;
    cancelled?: boolean;
  },
): boolean {
  const conjuncts = String(expression ?? "")
    .split("&&")
    .map((conjunct) => conjunct.trim());
  if (conjuncts.length === 0) return false;
  return conjuncts.every((conjunct) => {
    // GitHub's always() is true even on a cancelled run; !cancelled() is true
    // when a need was skipped and false once the run is cancelled. Modelling
    // both is what lets a row see the always()-on-cancel defect.
    if (conjunct === "always()") return true;
    if (conjunct === "!cancelled()") return !cancelled;
    if (conjunct === TAG_GATE) return tag;
    if (conjunct === "inputs.publish == true") return publish;
    const match = /^needs\.([a-z0-9-]+)\.result == 'success'$/.exec(conjunct);
    if (match !== null) return needs[match[1]] === "success";
    // Unknown conjunct: fail closed so an unread condition never passes.
    return false;
  });
}

test("B2: the four jobs downstream of gate run on the ordinary tag route and require every need to succeed", async () => {
  const { doc } = await release();
  const jobs = {
    preflight: doc.jobs.preflight,
    plan: doc.jobs.plan,
    publish: doc.jobs.publish,
    record: doc.jobs.record,
  };
  const expected = {
    preflight: PREFLIGHT_IF,
    plan: PLAN_IF,
    publish: PUBLISH_IF,
    record: RECORD_IF,
  };
  for (const [name, job] of Object.entries(jobs)) {
    expect(job?.if, name).toBe(expected[name as keyof typeof expected]);
    expect(isTagGated(job?.if), `${name} isTagGated`).toBe(true);
  }
  // Needs lists are unchanged.
  expect(doc.jobs.preflight.needs).toBe("gate");
  expect(doc.jobs.plan.needs).toBe("gate");
  expect(doc.jobs.publish.needs).toEqual(["gate", "preflight", "plan"]);
  expect(doc.jobs.record.needs).toEqual(["gate", "plan", "publish"]);
  // Every need appears as an explicit result conjunct in its job's if.
  for (const [name, job] of Object.entries(jobs)) {
    const needs =
      job?.needs === undefined
        ? []
        : Array.isArray(job.needs)
          ? job.needs
          : [job.needs];
    expect(needs.length, `${name} needs`).toBeGreaterThan(0);
    const conjuncts = String(job?.if ?? "")
      .split("&&")
      .map((conjunct) => conjunct.trim());
    for (const need of needs)
      expect(conjuncts, `${name} must check needs.${need}.result`).toContain(
        `needs.${need}.result == 'success'`,
      );
  }

  const evalJob = (
    name: keyof typeof jobs,
    env: {
      tag: boolean;
      publish: boolean;
      needs: NeedsResults;
      cancelled?: boolean;
    },
  ): boolean => evaluateJobCondition(jobs[name]?.if, env);
  const nameList = ["preflight", "plan", "publish", "record"] as const;

  // Ordinary tag route: stage-candidate was skipped, gate and downstream
  // succeed, so every downstream job runs.
  const ordinary = {
    tag: true,
    publish: true,
    needs: {
      "stage-candidate": "skipped",
      gate: "success",
      preflight: "success",
      plan: "success",
      publish: "success",
    },
  };
  for (const name of nameList)
    expect(evalJob(name, ordinary), `ordinary tag route: ${name}`).toBe(true);
  // OTSK-727: publish and record still require inputs.publish == true; a dry
  // run (publish=false) must not enter the credential job at all.
  expect(evalJob("publish", { ...ordinary, publish: false })).toBe(false);
  expect(evalJob("record", { ...ordinary, publish: false })).toBe(false);

  // Candidate route: stage-candidate succeeded and gate succeeded.
  const candidate = {
    ...ordinary,
    needs: { ...ordinary.needs, "stage-candidate": "success" },
  };
  for (const name of nameList)
    expect(evalJob(name, candidate), `candidate route: ${name}`).toBe(true);

  const failures = {
    "stage-candidate failed": {
      tag: true,
      publish: true,
      needs: {
        "stage-candidate": "failure",
        gate: "skipped",
        preflight: "skipped",
        plan: "skipped",
        publish: "skipped",
      },
    },
    "gate failed": {
      tag: true,
      publish: true,
      needs: {
        "stage-candidate": "success",
        gate: "failure",
        preflight: "skipped",
        plan: "skipped",
        publish: "skipped",
      },
    },
    "branch ref": {
      tag: false,
      publish: true,
      needs: {
        "stage-candidate": "success",
        gate: "success",
        preflight: "success",
        plan: "success",
        publish: "success",
      },
    },
  } as const;
  for (const [label, env] of Object.entries(failures))
    for (const name of nameList)
      expect(evalJob(name, env), `${label}: ${name}`).toBe(false);

  // Cancellation: !cancelled() is false on a cancelled run even when every
  // need succeeded, so preflight, plan, publish (the npm credential job) and
  // record stop. always() would stay true here and let publish stage after
  // Cancel; the control below shows the evaluator can see that defect.
  const cancelledRun = {
    tag: true,
    publish: true,
    cancelled: true,
    needs: {
      "stage-candidate": "skipped",
      gate: "success",
      preflight: "success",
      plan: "success",
      publish: "success",
    },
  };
  for (const name of nameList)
    expect(evalJob(name, cancelledRun), `cancelled run: ${name}`).toBe(false);
  expect(
    evaluateJobCondition(PUBLISH_IF.replace("!cancelled()", "always()"), {
      ...cancelledRun,
    }),
  ).toBe(true);
});

test("the gate resolve step emits candidate-route and ordinary-route outputs and refuses an inconsistent candidate", async () => {
  const { doc } = await release();
  const step = stepNamed(
    doc.jobs.gate,
    "Resolve the stage source (stored candidate or tag-dispatched rc)",
  );
  expect(step.id).toBe("resolved");
  expect(step.run).toBeDefined();
  expect(step.run).not.toContain("${{");
  const base = {
    GITHUB_REPOSITORY: "opum-ai/opum-tasks",
    GITHUB_SHA: S,
    RUN_ID: "777",
    QUALIFICATION_RUN_ID: "555",
    ORDINARY_BUNDLE_ID: "333",
    ORDINARY_BUNDLE_DIGEST: "sha256:cccc",
  };
  const run = (
    over: Record<string, string>,
  ): {
    status: number | null;
    out: Map<string, string>;
    stdout: string;
    stderr: string;
  } => {
    const dir = temp("otsk665-gate-resolve-");
    const outPath = join(dir, "github-output");
    writeFileSync(outPath, "");
    const result = runBash(step.run as string, {
      ...base,
      ...over,
      GITHUB_OUTPUT: outPath,
    });
    return {
      status: result.status,
      out: outputMap(outPath),
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
  const candidateEnv = {
    CANDIDATE_RUN_ID: "4242",
    STAGE_RESULT: "success",
    STAGE_SHA: S,
    STAGE_CANDIDATE_RUN_ID: "4242",
    STAGE_CANDIDATE_RC: "3",
    STAGE_BUNDLE_ID: "111",
    STAGE_BUNDLE_DIGEST: "sha256:aaaa",
    STAGE_RECEIPT_ID: "222",
    STAGE_RECEIPT_DIGEST: "sha256:bbbb",
  };
  {
    const result = run(candidateEnv);
    expect(result.status, result.stderr).toBe(0);
    expect(Object.fromEntries(result.out)).toEqual({
      qualification_run_id: "555",
      run_id: "777",
      bundle_artifact_id: "111",
      bundle_digest: "sha256:aaaa",
      candidate_sha: S,
      candidate_run_id: "4242",
      candidate_rc: "3",
      candidate_receipt_artifact_id: "222",
      candidate_receipt_digest: "sha256:bbbb",
    });
  }
  {
    // Ordinary route: stage-candidate was skipped; every output is the
    // qualification run's, exactly as before, and no candidate_* key is set.
    const result = run({
      CANDIDATE_RUN_ID: "",
      STAGE_RESULT: "skipped",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(Object.fromEntries(result.out)).toEqual({
      qualification_run_id: "555",
      run_id: "555",
      bundle_artifact_id: "333",
      bundle_digest: "sha256:cccc",
    });
  }
  for (const broken of [
    { ...candidateEnv, STAGE_RESULT: "failure" },
    { ...candidateEnv, STAGE_RESULT: "skipped" },
    { ...candidateEnv, STAGE_BUNDLE_ID: "" },
    { ...candidateEnv, STAGE_SHA: "" },
    { ...candidateEnv, STAGE_SHA: M },
    { ...candidateEnv, STAGE_RECEIPT_DIGEST: "" },
  ]) {
    const result = run(broken);
    expect(result.status, JSON.stringify(broken)).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("::error::");
  }

  // Gate outputs read the resolve step; the qualification receipt stays the
  // qualification run's, and qualification_run_id is exposed for record.
  expect(doc.jobs.gate.outputs).toMatchObject({
    run_id: "${{ steps.resolved.outputs.run_id }}",
    qualification_run_id: "${{ steps.resolved.outputs.qualification_run_id }}",
    bundle_artifact_id: "${{ steps.resolved.outputs.bundle_artifact_id }}",
    bundle_digest: "${{ steps.resolved.outputs.bundle_digest }}",
    receipt_artifact_id: "${{ steps.artifacts.outputs.receipt_id }}",
    receipt_digest: "${{ steps.artifacts.outputs.receipt_digest }}",
    candidate_sha: "${{ steps.resolved.outputs.candidate_sha }}",
    candidate_run_id: "${{ steps.resolved.outputs.candidate_run_id }}",
    candidate_rc: "${{ steps.resolved.outputs.candidate_rc }}",
    candidate_receipt_artifact_id:
      "${{ steps.resolved.outputs.candidate_receipt_artifact_id }}",
    candidate_receipt_digest:
      "${{ steps.resolved.outputs.candidate_receipt_digest }}",
  });
});

test("plan fetches the retained candidate receipt by id and passes --receipt; record uses qualification_run_id and prints the promote dispatch", async () => {
  const { doc } = await release();
  const plan = doc.jobs.plan;
  const download = stepNamed(
    plan,
    "Download the gate's artifacts by id, bind them, and unpack",
  );
  expect(download.env).toMatchObject({
    CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
    CANDIDATE_RECEIPT_ID:
      "${{ needs.gate.outputs.candidate_receipt_artifact_id }}",
    CANDIDATE_RECEIPT_DIGEST:
      "${{ needs.gate.outputs.candidate_receipt_digest }}",
  });
  expect(download.run).toContain(
    'fetch_artifact "$CANDIDATE_RECEIPT_ID" "$CANDIDATE_RECEIPT_DIGEST" candidate-receipt release-candidate-receipt',
  );
  const planStep = stepNamed(plan, "Compute the stage plan");
  expect(planStep.run).toContain(
    "--receipt candidate-receipt/candidate-receipt.json",
  );
  expect(planStep.run).toContain(
    'plan=$(node scripts/qualification/stage-plan.mjs --bundle candidate --version "$VERSION" --launcher "$launcher" --mode "$MODE")',
  );

  const record = doc.jobs.record;
  const context = stepNamed(record, "Record the staging context");
  expect(context.env).toEqual({
    QUALIFICATION_RUN_ID: "${{ needs.gate.outputs.qualification_run_id }}",
  });

  // Execute the record notice both ways.
  const notice = stepNamed(
    record,
    "Print the post-approval verification dispatch",
  );
  expect(notice.run).not.toContain("${{");
  const envBase = {
    GITHUB_REPOSITORY: "opum-ai/opum-tasks",
    GITHUB_REF_NAME: "v1.0.0",
    GITHUB_RUN_ID: "987654",
  };
  {
    const result = runBash(notice.run as string, {
      ...envBase,
      CANDIDATE_RUN_ID: "4242",
      CANDIDATE_RC: "4",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "gh workflow run release-promote.yml --repo opum-ai/opum-tasks --ref v1.0.0 -f phase=promote -f run_id=987654 -f launcher_rc=4",
    );
    expect(result.stdout).not.toContain("release-verify.yml");
    // The candidate route never derives an rc from ${launcher##*-rc.}.
    expect(notice.run).toContain('if [ -n "$CANDIDATE_RUN_ID" ]');
    expect(notice.run).toContain("exit 0");
  }
  {
    const cwd = temp("otsk665-record-");
    mkdirSync(join(cwd, "candidate", "evidence"), { recursive: true });
    writeFileSync(
      join(cwd, "candidate", "evidence", "package-metadata.json"),
      JSON.stringify({ launcher: { stagedVersion: "1.0.0-rc.2" } }),
    );
    const result = runBash(
      notice.run as string,
      { ...envBase, CANDIDATE_RUN_ID: "", CANDIDATE_RC: "" },
      cwd,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "gh workflow run release-verify.yml --repo opum-ai/opum-tasks --ref v1.0.0 -f run_id=987654 -f launcher_rc=2",
    );
    expect(result.stdout).not.toContain("release-promote.yml");
  }
});

// --- verify-candidate -------------------------------------------------------

test("verify-candidate accepts a stored candidate at X and refuses sha512 mismatch, rc receipt/version and wrong run id", () => {
  {
    const { dir, rows } = candidateDirectory();
    expect(
      candidateStagingProblems(receiptObject(rows), stagingInput(dir)),
    ).toEqual([]);
  }
  {
    // DEC-317 (a47): a proper-ancestor S of the release run head M is refused
    // at stage time; (a44)'s ancestor allowance is gone.
    const { dir, rows } = candidateDirectory();
    const problems = candidateStagingProblems(
      receiptObject(rows),
      stagingInput(dir, { sha: M }),
    );
    expect(problems.join("\n")).toMatch(/\(a47\)/);
    expect(problems.join("\n")).toMatch(/M must equal the candidate commit S/);
  }
  {
    // A receipt whose S is not 40 lowercase hex is refused outright.
    const { dir, rows } = candidateDirectory();
    expect(
      candidateStagingProblems(
        receiptObject(rows, { sha: "short" }),
        stagingInput(dir),
      ).join("\n"),
    ).toMatch(/receipt's sha .* is not 40 lowercase hex/);
  }
  {
    // sha512 mismatch: the bytes are valid and self-consistent, but the
    // receipt names another integrity.
    const { dir, rows } = candidateDirectory();
    const wrong = receiptObject(
      rows.map((row, index) =>
        index === 0 ? { ...row, integrity: sha512Integrity("other") } : row,
      ),
    );
    expect(
      candidateStagingProblems(wrong, stagingInput(dir)).join("\n"),
    ).toMatch(/not the receipt's/);
  }
  {
    // An rc in the release version refuses before any row is read.
    const { dir, rows } = candidateDirectory();
    expect(
      candidateStagingProblems(
        receiptObject(rows),
        stagingInput(dir, { version: "1.0.0-rc.3" }),
      ).join("\n"),
    ).toMatch(/not X\.Y\.Z/);
  }
  {
    // An rc in a receipt row version refuses even at a release version X.
    const { dir, rows } = candidateDirectory();
    const wrong = receiptObject(
      rows.map((row, index) =>
        index === 0 ? { ...row, version: "1.0.0-rc.1" } : row,
      ),
    );
    expect(
      candidateStagingProblems(wrong, stagingInput(dir)).join("\n"),
    ).toMatch(/not the release version|not X\.Y\.Z/);
  }
  {
    // Wrong candidate run id: the receipt names 4242, the dispatch asked 9999.
    const { dir, rows } = candidateDirectory();
    expect(
      candidateStagingProblems(
        receiptObject(rows),
        stagingInput(dir, { runId: "9999" }),
      ).join("\n"),
    ).toMatch(/not the requested 9999/);
  }
  {
    // A tarball whose manifest is another package refuses even when its
    // integrity matches its own receipt row.
    const { dir, rows } = candidateDirectory((row) =>
      row.name === "@opum-ai/tasks"
        ? { name: "@opum-ai/evil", bytes: tarball("@opum-ai/evil") }
        : {},
    );
    expect(
      candidateStagingProblems(receiptObject(rows), stagingInput(dir)).join(
        "\n",
      ),
    ).toMatch(/carry .*evil/);
  }
});

test("verify-candidate CLI refuses S != M and a --reachable-from that is not --sha M", () => {
  const { dir, rows } = candidateDirectory();
  const receiptPath = writeReceipt(dir, receiptObject(rows));
  const runPath = join(temp("otsk665-run-"), "candidate-run.json");
  writeFileSync(
    runPath,
    JSON.stringify({
      id: 4242,
      path: ".github/workflows/release.yml",
      repository: { full_name: "opum-ai/opum-tasks" },
      head_repository: { full_name: "opum-ai/opum-tasks" },
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      head_sha: S,
      head_branch: "release/1.0.0",
      run_attempt: 1,
    }),
  );
  const invoke = (sha: string, reachableFrom: string) =>
    spawnSync(
      NODE,
      [
        join(ROOT, "scripts", "verify-candidate.mjs"),
        "--receipt",
        receiptPath,
        "--run-json",
        runPath,
        "--dir",
        dir,
        "--repository",
        "opum-ai/opum-tasks",
        "--run-id",
        "4242",
        "--sha",
        sha,
        "--version",
        X,
        "--reachable-from",
        reachableFrom,
        "--head-reachable-from",
        "origin/main",
        "--out",
        join(temp("otsk665-out-"), "candidate"),
      ],
      { encoding: "utf8" },
    );
  {
    // The release run head M differs from the receipt's S.
    const result = invoke(M, M);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/\(a47\)/);
    expect(result.stderr).toMatch(/M must equal the candidate commit S/);
  }
  {
    // --reachable-from names another commit than --sha M.
    const result = invoke(S, M);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/--reachable-from/);
    expect(result.stderr).toMatch(/\(a47\)/);
  }
});

test("verify-candidate refuses a candidate run whose head or identity is not S, and wrong run record id", () => {
  const { rows } = candidateDirectory();
  const r = receiptObject(rows);
  const clean = {
    id: 4242,
    path: ".github/workflows/release.yml",
    repository: { full_name: "opum-ai/opum-tasks" },
    head_repository: { full_name: "opum-ai/opum-tasks" },
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    head_sha: S,
    head_branch: "release/1.0.0",
    run_attempt: 1,
  };
  expect(
    candidateRunProblems(clean, {
      repository: "opum-ai/opum-tasks",
      receipt: r,
    }),
  ).toEqual([]);
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a head_sha that is not S", { head_sha: M }, /head_sha/],
    ["another run record id", { id: 7777 }, /not the receipt's run_id 4242/],
    ["another workflow", { path: ".github/workflows/ci.yml" }, /workflow path/],
    [
      "a fork head",
      { head_repository: { full_name: "evil/x" } },
      /head repository/,
    ],
    ["a pull_request event", { event: "pull_request" }, /triggered by/],
    ["a failed run", { conclusion: "failure" }, /completed\/success/],
    ["another branch", { head_branch: "dev" }, /head_branch/],
    ["another attempt", { run_attempt: 2 }, /attempt/],
  ];
  for (const [label, change, pattern] of bad)
    expect(
      candidateRunProblems(
        { ...clean, ...change },
        { repository: "opum-ai/opum-tasks", receipt: r },
      ).join("\n"),
      label,
    ).toMatch(pattern);
});

test("verify-candidate reachability helper enforces M reachable from origin/main and fails closed; S == M is an equality check", () => {
  // DEC-317 (a47): the helper is used for M against origin/main. S != M is
  // refused by equality in candidateStagingProblems, never by an ancestry
  // test, so a proper ancestor S of M is not accepted here or there.
  expect(reachableProblems(M, "origin/main", () => ({ status: 0 }))).toEqual(
    [],
  );
  expect(
    reachableProblems(M, "origin/main", () => ({ status: 1 })).join("\n"),
  ).toMatch(/is not reachable from/);
  // Equality of the same commit is accepted when a ref names it.
  expect(reachableProblems(S, S, () => ({ status: 0 }))).toEqual([]);
  expect(
    reachableProblems(
      M,
      "origin/main",
      () => ({ status: 1 }),
      "M, the staging head,",
    ).join("\n"),
  ).toMatch(/M, the staging head/);
  expect(
    reachableProblems(M, "origin/main", () => undefined as never).join("\n"),
  ).toMatch(/returned no result/);
  expect(
    reachableProblems(M, "origin/main", () => {
      throw new Error("git missing");
    }).join("\n"),
  ).toMatch(/could not check/);
  expect(reachableProblems(S, "", () => ({ status: 0 })).join("\n")).toMatch(
    /no reachability ref/,
  );
  expect(
    reachableProblems("short", M, () => ({ status: 0 })).join("\n"),
  ).toMatch(/40 lowercase hex/);
});

// --- attestation predicate --------------------------------------------------

test("the attestation URI predicate reads gh's real output shape (committed fixture) and the workflow applies it to the candidate run attempt", async () => {
  const { doc } = await release();
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Array<{
    verificationResult?: {
      signature?: { certificate?: { runInvocationURI?: string } };
    };
  }>;
  const uris = fixture.map(
    (result) =>
      result.verificationResult?.signature?.certificate?.runInvocationURI,
  );
  const matches = (expected: string): boolean =>
    fixture.length >= 1 && uris.includes(expected);
  const real = uris[0];
  expect(typeof real).toBe("string");
  expect(real).toBe(
    "https://github.com/cli/cli/actions/runs/48656664694/attempts/1",
  );
  expect(matches(real as string)).toBe(true);
  expect(matches((real as string).replace("48656664694", "99999999999"))).toBe(
    false,
  );
  expect(matches((real as string).replace(/attempts\/1$/, "attempts/2"))).toBe(
    false,
  );

  const verify = stepNamed(
    doc.jobs["stage-candidate"],
    "Verify every stored tarball's attestation",
  );
  expect(verify.run).toContain(
    'expected_uri="https://github.com/${GITHUB_REPOSITORY}/actions/runs/${CANDIDATE_RUN_ID}/attempts/${run_attempt}"',
  );
  expect(verify.run).toContain(
    "'type == \"array\" and length >= 1 and any(.[]; .verificationResult.signature.certificate.runInvocationURI == $uri)'",
  );
  expect(verify.run).toContain('--repo "${GITHUB_REPOSITORY}"');
  expect(verify.run).toContain(
    '--signer-workflow "${GITHUB_REPOSITORY}/.github/workflows/release.yml"',
  );
  expect(verify.run).toContain("--deny-self-hosted-runners");
});

// --- stage-candidate-bundle -------------------------------------------------

test("stage-candidate-bundle materializes the stored candidate byte for byte in the builder's shape", () => {
  const { dir, rows } = candidateDirectory();
  const receiptPath = writeReceipt(dir, receiptObject(rows));
  const out = join(temp("otsk665-bundle-"), "candidate");
  const staged = stageCandidateBundle({
    tarballsDir: dir,
    receiptPath,
    version: X,
    out,
  });
  expect(staged.version).toBe(X);
  expect(staged.sha).toBe(S);
  expect(staged.rc).toBe(1);

  const expectedFiles = expectedTarballs(X)
    .map((row) => row.filename)
    .sort();
  expect(readdirSync(join(out, "tarballs")).sort()).toEqual(
    [...expectedFiles, "sha256.txt"].sort(),
  );
  expect(readdirSync(join(out, "final")).sort()).toEqual(
    ["opum-ai-quest-1.0.0.tgz", "opum-ai-tasks-1.0.0.tgz", "sha256.txt"].sort(),
  );
  expect(readdirSync(join(out, "evidence")).sort()).toEqual([
    "package-metadata.json",
    "tarball-members.json",
  ]);

  const expectedSha256 = new Map<string, string>();
  for (const row of rows) {
    const original = readFileSync(join(dir, row.filename));
    const copied = readFileSync(join(out, "tarballs", row.filename));
    expect(copied.equals(original), row.filename).toBe(true);
    if (row.name === "@opum-ai/tasks" || row.name === "@opum-ai/quest") {
      const finalCopy = readFileSync(join(out, "final", row.filename));
      expect(finalCopy.equals(original), row.filename).toBe(true);
    }
    const sha256 = createHash("sha256").update(original).digest("hex");
    expectedSha256.set(row.filename, sha256);
  }
  const sha256Lines = readFileSync(join(out, "tarballs", "sha256.txt"), "utf8")
    .trimEnd()
    .split("\n");
  expect(sha256Lines).toHaveLength(8);
  for (const line of sha256Lines) {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    expect(match, line).not.toBeNull();
    expect(expectedSha256.get((match as RegExpExecArray)[2])).toBe(
      (match as RegExpExecArray)[1],
    );
  }
  expect(readFileSync(join(out, "final", "sha256.txt"), "utf8")).toBe(
    `${expectedSha256.get("opum-ai-tasks-1.0.0.tgz")}  opum-ai-tasks-1.0.0.tgz\n${expectedSha256.get("opum-ai-quest-1.0.0.tgz")}  opum-ai-quest-1.0.0.tgz\n`,
  );

  const members = JSON.parse(
    readFileSync(join(out, "evidence", "tarball-members.json"), "utf8"),
  ) as Record<string, string[]>;
  expect(Object.keys(members).sort()).toEqual(expectedFiles);
  for (const filename of expectedFiles)
    expect(members[filename]).toEqual([
      "package/README.md",
      "package/package.json",
    ]);

  const metadata = JSON.parse(
    readFileSync(join(out, "evidence", "package-metadata.json"), "utf8"),
  ) as Record<string, any>;
  expect(metadata.sourceCommit).toBe(S);
  expect(metadata.version).toBe(X);
  expect(metadata.artifactProvenance).toBe("committed");
  expect(metadata.rebuiltPlatforms).toBeUndefined();
  expect(metadata.packages).toEqual(
    [
      "@opum-ai/tasks-darwin-arm64",
      "@opum-ai/tasks-darwin-x64",
      "@opum-ai/tasks-linux-arm64",
      "@opum-ai/tasks-linux-x64",
      "@opum-ai/tasks-win32-arm64",
      "@opum-ai/tasks-win32-x64",
    ].map((name) => ({
      name,
      tarball: `${name.replace("@", "").replace("/", "-")}-${X}.tgz`,
    })),
  );
  for (const [key, name, filename] of [
    ["launcher", "@opum-ai/tasks", "opum-ai-tasks-1.0.0.tgz"],
    ["alias", "@opum-ai/quest", "opum-ai-quest-1.0.0.tgz"],
  ] as const) {
    expect(metadata[key]).toEqual({
      name,
      stagedVersion: X,
      stagedTarball: filename,
      finalVersion: X,
      finalTarball: `final/${filename}`,
      finalSha256: expectedSha256.get(filename),
      equivalence: CANDIDATE_EQUIVALENCE_NOTE,
    });
  }
});

test("stage-candidate-bundle refuses rc versions, receipt/byte mismatch, a missing or extra tarball, and an out that wraps its inputs", () => {
  const run =
    (
      tarballsDir: string,
      receiptPath: string,
      version: string,
      out: string,
    ): (() => void) =>
    () =>
      stageCandidateBundle({ tarballsDir, receiptPath, version, out });
  {
    const { dir, rows } = candidateDirectory();
    const receiptPath = writeReceipt(dir, receiptObject(rows));
    expect(
      run(dir, receiptPath, "1.0.0-rc.2", join(temp("otsk665-out-"), "c")),
    ).toThrow(/not X\.Y\.Z/);
  }
  {
    const { dir, rows } = candidateDirectory();
    const receiptPath = writeReceipt(
      dir,
      receiptObject(
        rows.map((row, index) =>
          index === 0 ? { ...row, version: "1.0.0-rc.1" } : row,
        ),
      ),
    );
    expect(run(dir, receiptPath, X, join(temp("otsk665-out-"), "c"))).toThrow(
      /not the release version|not X\.Y\.Z/,
    );
  }
  {
    const { dir, rows } = candidateDirectory();
    const receiptPath = writeReceipt(
      dir,
      receiptObject(
        rows.map((row, index) =>
          index === 0 ? { ...row, integrity: sha512Integrity("other") } : row,
        ),
      ),
    );
    expect(run(dir, receiptPath, X, join(temp("otsk665-out-"), "c"))).toThrow(
      /not the receipt's/,
    );
  }
  {
    const { dir, rows } = candidateDirectory();
    writeFileSync(join(dir, "unexpected.tgz"), "x");
    const receiptPath = writeReceipt(dir, receiptObject(rows));
    expect(run(dir, receiptPath, X, join(temp("otsk665-out-"), "c"))).toThrow(
      /unexpected unexpected\.tgz/,
    );
  }
  {
    const { dir, rows } = candidateDirectory();
    rmSync(join(dir, rows[0].filename));
    const receiptPath = writeReceipt(dir, receiptObject(rows));
    expect(run(dir, receiptPath, X, join(temp("otsk665-out-"), "c"))).toThrow(
      /missing/,
    );
  }
  {
    // The materializer may not rm a directory that contains its own inputs.
    const { dir, rows } = candidateDirectory();
    const receiptPath = writeReceipt(dir, receiptObject(rows));
    expect(run(dir, receiptPath, X, dir)).toThrow(
      /contains the verified inputs/,
    );
    expect(readdirSync(dir).length).toBeGreaterThanOrEqual(8);
  }
});

// --- stage-plan --receipt ---------------------------------------------------

test("stage-plan --receipt emits exactly the six platform specs at X from the candidate receipt", async () => {
  const { dir, rows } = candidateDirectory();
  const receiptPath = writeReceipt(dir, receiptObject(rows));
  const out = join(temp("otsk665-plan-"), "candidate");
  stageCandidateBundle({
    tarballsDir: dir,
    receiptPath,
    version: X,
    out,
  });
  const plan = await buildReceiptPlan({
    bundleDir: out,
    version: X,
    launcherVersion: X,
    receiptPath,
    decide: false,
    log: () => {},
  });
  expect(plan.map((entry) => entry.spec)).toEqual(
    receiptStageSpecs(X).map((entry) => `${entry.name}@${entry.version}`),
  );
  expect(plan.map((entry) => entry.spec)).toEqual([
    "@opum-ai/tasks-darwin-arm64@1.0.0",
    "@opum-ai/tasks-darwin-x64@1.0.0",
    "@opum-ai/tasks-linux-arm64@1.0.0",
    "@opum-ai/tasks-linux-x64@1.0.0",
    "@opum-ai/tasks-win32-arm64@1.0.0",
    "@opum-ai/tasks-win32-x64@1.0.0",
  ]);
  expect(plan.some((entry) => entry.spec.startsWith("@opum-ai/quest@"))).toBe(
    false,
  );
  expect(plan.some((entry) => entry.spec === "@opum-ai/tasks@1.0.0")).toBe(
    false,
  );
  for (const entry of plan) {
    expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.sha512).toMatch(/^[0-9a-f]{128}$/);
  }

  // A live version is dropped from a real stage's plan; a refusal exits nonzero.
  const dropped = await buildReceiptPlan({
    bundleDir: out,
    version: X,
    launcherVersion: X,
    receiptPath,
    decide: true,
    log: () => {},
    decideStageFn: async ({ spec }) =>
      spec === "@opum-ai/tasks-linux-x64@1.0.0" ? 3 : 0,
  });
  expect(dropped).toHaveLength(5);
  await expect(
    buildReceiptPlan({
      bundleDir: out,
      version: X,
      launcherVersion: X,
      receiptPath,
      decide: true,
      log: () => {},
      decideStageFn: async () => 1,
    }),
  ).rejects.toThrow("stage decision exited 1");

  // The CLI wires --receipt through and keeps exit 0 / JSON on stdout.
  const cli = spawnSync(
    NODE,
    [
      join(ROOT, "scripts", "qualification", "stage-plan.mjs"),
      "--bundle",
      out,
      "--version",
      X,
      "--launcher",
      X,
      "--mode",
      "dry",
      "--receipt",
      receiptPath,
    ],
    { encoding: "utf8" },
  );
  expect(cli.status, cli.stderr).toBe(0);
  expect(JSON.parse(cli.stdout)).toEqual(plan);
});

test("stage-plan --receipt refuses rc versions, a non-40-hex sha, a missing platform row, a sha512 mismatch and a sha256.txt mismatch", async () => {
  const make = (): {
    dir: string;
    rows: StoredRow[];
    receiptPath: string;
    out: string;
  } => {
    const { dir, rows } = candidateDirectory();
    const receiptPath = writeReceipt(dir, receiptObject(rows));
    const out = join(temp("otsk665-plan-bad-"), "candidate");
    stageCandidateBundle({ tarballsDir: dir, receiptPath, version: X, out });
    return { dir, rows, receiptPath, out };
  };
  const call = (
    bundleDir: string,
    receiptPath: string,
    version = X,
    launcherVersion = X,
  ) =>
    buildReceiptPlan({
      bundleDir,
      version,
      launcherVersion,
      receiptPath,
      decide: false,
      log: () => {},
    });
  {
    const { receiptPath, out } = make();
    await expect(
      call(out, receiptPath, "1.0.0-rc.3", "1.0.0-rc.3"),
    ).rejects.toThrow(/not X\.Y\.Z/);
  }
  {
    const { dir, rows, out } = make();
    const bad = writeReceipt(
      dir,
      receiptObject(
        rows.map((row, index) =>
          index === 0 ? { ...row, version: "1.0.0-rc.2" } : row,
        ),
      ),
    );
    await expect(call(out, bad)).rejects.toThrow(/rc never reaches a package/);
  }
  {
    const { dir, rows, out } = make();
    const bad = writeReceipt(dir, receiptObject(rows, { sha: "short" }));
    await expect(call(out, bad)).rejects.toThrow(/40 lowercase hex/);
  }
  {
    const { dir, rows, out } = make();
    const bad = writeReceipt(
      dir,
      receiptObject(rows.filter((row) => !row.name.includes("win32-x64"))),
    );
    await expect(call(out, bad)).rejects.toThrow(
      /binds no row for @opum-ai\/tasks-win32-x64/,
    );
  }
  {
    // Tamper with a tarball after the bundle was materialized: a valid tar of
    // the same name/version but different bytes no longer matches the receipt.
    const { out, receiptPath } = make();
    const victim = join(out, "tarballs", "opum-ai-tasks-1.0.0.tgz");
    const replaced = gzipSync(
      tarBytes([
        {
          name: "package/package.json",
          body: `${JSON.stringify({ name: "@opum-ai/tasks", version: X })}\n`,
        },
        { name: "package/README.md", body: "changed\n" },
      ]),
    );
    writeFileSync(victim, replaced);
    await expect(call(out, receiptPath)).rejects.toThrow(
      /hashes to|not the receipt/,
    );
  }
  {
    // sha256.txt disagrees with the bytes while the receipt still agrees.
    const { out, receiptPath } = make();
    const path = join(out, "tarballs", "sha256.txt");
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    lines[0] = `${"f".repeat(64)}  opum-ai-tasks-1.0.0.tgz`;
    writeFileSync(path, `${lines.join("\n")}\n`);
    await expect(call(out, receiptPath)).rejects.toThrow(/sha256\.txt/);
  }
});

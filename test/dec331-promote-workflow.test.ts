import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load } from "js-yaml";

import {
  rollbackLines,
  recordDistTags,
} from "../scripts/qualification/dist-tag-record.mjs";
import { packageNames } from "../scripts/qualification/bundle-integrity.mjs";
import { requestedLauncherProblems } from "../scripts/qualification/pair-receipt.mjs";
import { requireLatest } from "../scripts/qualification/require-latest.mjs";
import { RELEASE_PACKAGES } from "../scripts/promote-release.mjs";

/**
 * DEC-331 item 4 (OTSK-614): promotion moves `latest` from CI, in three
 * approval windows with a credential-free gate in front of the two that hold
 * the npm-release environment. These pin the workflow shape, the secret
 * surface of each job and the new scripts; they never touch a registry.
 */

const repo = join(import.meta.dir, "..");
const promotePath = join(repo, ".github", "workflows", "release-promote.yml");

const job = (workflow: string, name: string): string => {
  const start = workflow.indexOf(`\n  ${name}:`);
  if (start === -1) throw new Error(`no job named ${name}`);
  const rest = workflow.slice(start + 1);
  const afterHeaderLine = rest.indexOf("\n") + 1;
  const match = /^ {2}[a-z][a-z-]*:$/m.exec(rest.slice(afterHeaderLine));
  return match ? rest.slice(0, afterHeaderLine + match.index) : rest;
};

/**
 * Every line inside a `run:` block, as `file:line: text`. A line-based read,
 * because the property under test is what a shell executes: an expression in
 * `env:` or `if:` is data the runner resolves, while one inside `run:` is
 * substituted into a script.
 */
const runBlockLines = (workflow: string): string[] => {
  const lines = workflow.split("\n");
  const found: string[] = [];
  let blockIndent = -1;
  lines.forEach((line) => {
    const indent = line.length - line.trimStart().length;
    if (blockIndent !== -1) {
      if (line.trim() === "" || indent > blockIndent) {
        found.push(line);
        return;
      }
      blockIndent = -1;
    }
    const match = /^ {0,}(- )?run: ?(.*)$/.exec(line);
    if (!match) return;
    const value = match[2].trim();
    if (value === "" || value.startsWith("|") || value.startsWith(">")) {
      blockIndent = indent;
      return;
    }
    found.push(value);
  });
  return found;
};

const EXPRESSION = /\$\{\{\s*(inputs|github)\./;

test("the workflow has exactly the gate, plan, promote, alias and finalize jobs", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const headers = [...workflow.matchAll(/^ {2}([a-z][a-z-]*):$/gm)].map(
    (match) => match[1],
  );
  expect(headers).toEqual(["gate", "plan", "promote", "alias", "finalize"]);
});

test("the gate job is credential-free and reads only the pair receipt", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const gate = job(workflow, "gate");
  expect(gate).toContain("if: inputs.phase != 'finalize'");
  expect(gate).not.toContain("environment:");
  expect(gate).not.toContain("id-token");
  expect(gate).not.toContain("NPM_STAGE_TOKEN");
  // DEC-331 (a3): the read token is named directly, with no GITHUB_TOKEN
  // fallback -- a fallback would turn a missing secret into a misleading
  // "receipt unreadable", because the job's own token cannot read another
  // private repository.
  expect(gate).toContain("GH_TOKEN: ${{ secrets.E2E_RECEIPT_READ_TOKEN }}");
  expect(gate).not.toContain("|| secrets.GITHUB_TOKEN");
  // Missing means refused BY NAME, before the receipt read is attempted.
  expect(gate).toContain("E2E_RECEIPT_READ_TOKEN is not set");
  expect(gate).toContain("DEC-331 (a3)");
  const refusalAt = gate.indexOf("E2E_RECEIPT_READ_TOKEN is not set");
  const readAt = gate.indexOf("pair-receipt.mjs --require");
  expect(refusalAt).toBeLessThan(readAt);
  // The rc the promotion names is checked against the receipt's, not defaulted.
  // OTSK-614 RULING 9: a stored-candidate promotion names the release run's
  // retained candidate receipt instead of an rc.
  expect(gate).toContain(
    'node scripts/qualification/pair-receipt.mjs --require \\\n            --version "$VERSION" --candidate-receipt "$CANDIDATE_RECEIPT"',
  );
  // The proven sha and the version every later job checks out and names.
  expect(gate).toContain("sha: ${{ steps.staging.outputs.sha }}");
  expect(gate).toContain("version: ${{ steps.version.outputs.version }}");
});

test("OTSK-614 RULING 9: the gate binds the release run's stored-candidate stage job and retained candidate receipt", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const gate = job(workflow, "gate");
  // The two names fixed jointly with OTSK-665 (stored-candidate-binding.mjs
  // carries the same literals): the job display name and the retained artifact.
  expect(gate).toContain(
    "stage from a stored candidate (verify; no credential)",
  );
  expect(gate).toContain("--name release-candidate-receipt");
  expect(gate).toContain("scripts/qualification/stored-candidate-binding.mjs");
  expect(gate).toContain("candidate-receipt.json");
  // The receipt's run_id is the candidate input, the launcher X and the
  // X-alias integrity are bound from the retained receipt; the gate refuses
  // when either the job or the artifact is absent (OTSK-665 not landed).
  expect(gate).toContain("release-candidate-receipt artifact");
  expect(gate).toContain('--sha "${STAGING_SHA}"');
  expect(gate).toContain('--version "${VERSION}"');
  expect(gate).toContain("steps.candidate.outputs.receipt_path");
});

test("the E2E receipt token is read by the gate job and by no other", async () => {
  const workflow = await readFile(promotePath, "utf8");
  for (const name of ["plan", "promote", "alias", "finalize"]) {
    expect(job(workflow, name)).not.toContain("secrets.E2E_RECEIPT_READ_TOKEN");
  }
  const occurrences =
    workflow.split("secrets.E2E_RECEIPT_READ_TOKEN").length - 1;
  expect(occurrences).toBe(1);
});

test("OTSK-614 RULING 5: the credential-free plan job runs the repository scripts and emits the plan", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const plan = job(workflow, "plan");
  expect(plan).toContain("if: inputs.phase != 'finalize'");
  expect(plan).toContain("needs: gate");
  expect(plan).not.toContain("environment:");
  expect(plan).not.toContain("id-token");
  expect(plan).not.toContain("NPM_STAGE_TOKEN");
  // The three repository scripts live here, not in the npm-release jobs.
  for (const script of [
    "dist-tag-record.mjs",
    "require-platform-visibility.mjs",
    "stage-decision.mjs",
  ])
    expect(plan, script).toContain(script);
  expect(plan).toContain("--name release-candidate-bundle");
  expect(plan).toContain("staging-context.json");
  expect(plan).toContain("stage_needed");
  expect(plan).toContain("tarball_artifact_id");
  expect(plan).toContain("tarball_sha512");
  expect(plan).toContain("actions/upload-artifact@");

  // RULING 5: the npm-release jobs run only npm -- no checkout, no repository
  // script, no node expression over repository files.
  for (const name of ["promote", "alias"]) {
    const block = job(workflow, name);
    expect(block, name).not.toContain("actions/checkout");
    expect(block, name).not.toContain("node scripts/");
    expect(block, name).not.toContain("node -p");
    expect(block, name).not.toContain("dist-tag-record");
    expect(block, name).not.toContain("stage-decision");
    expect(block, name).not.toContain("require-platform-visibility");
    expect(block, name).toContain("needs: [gate, plan]");
    expect(block, name).toContain("actions/download-artifact@");
    expect(block, name).toContain("merge-multiple: true");
    expect(block, name).toContain("EXPECTED_SHA512");
    expect(block, name).toContain("sha512-$(openssl dgst -sha512 -binary");
  }
});

test("promote holds the environment, records before it moves and stages the plan tarball", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const plan = job(workflow, "plan");
  const promote = job(workflow, "promote");
  expect(promote).toContain("if: inputs.phase == 'promote'");
  expect(promote).toContain("needs: [gate, plan]");
  expect(promote).toContain("environment: npm-release");
  expect(promote).toContain("id-token: write");
  expect(promote).toContain("NPM_STAGE_TOKEN");
  // Q2: the record is written by the credential-free plan job, which promote
  // needs, before the first tag moves; nothing moves a tag back on failure.
  expect(plan).toContain("dist-tag-record.mjs");
  expect(promote).not.toContain("dist-tag-record");
  expect(promote).not.toContain("--rollback");
  // The six platforms move by dist-tag; the launcher is staged at latest from
  // the plan job's tarball artifact after the sha512 bind.
  expect(promote).toContain(
    "for target in darwin-arm64 darwin-x64 linux-arm64 linux-x64 win32-arm64 win32-x64; do",
  );
  expect(promote).toContain(
    'npm stage publish "./staging-tarball/${TARBALL_BASENAME}"',
  );
  expect(promote).toContain("needs.plan.outputs.tarball_artifact_id");
  expect(promote).toContain("needs.plan.outputs.stage_needed");
});

test("alias waits for a consumer-side read before it stages, and stages at latest", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const plan = job(workflow, "plan");
  const alias = job(workflow, "alias");
  expect(alias).toContain("if: inputs.phase == 'alias'");
  expect(alias).toContain("needs: [gate, plan]");
  expect(alias).toContain("environment: npm-release");
  // The read lives in the credential-free plan job the alias job needs; the
  // credential job then stages the plan's tarball artifact.
  expect(plan).toContain(
    'node scripts/qualification/require-platform-visibility.mjs "${VERSION}" --module',
  );
  expect(alias).not.toContain("require-platform-visibility");
  expect(alias).toContain(
    'npm stage publish "./staging-tarball/${TARBALL_BASENAME}"',
  );
  expect(alias).toContain("needs.plan.outputs.tarball_artifact_id");
});

test("finalize cuts the release with contents: write and nothing that can publish", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const finalize = job(workflow, "finalize");
  expect(finalize).toContain("if: inputs.phase == 'finalize'");
  // Its own proof, because a skipped `needs` would skip the release too.
  expect(finalize).not.toContain("needs:");
  expect(finalize).toContain("contents: write");
  expect(finalize).not.toContain("environment:");
  expect(finalize).not.toContain("id-token");
  expect(finalize).not.toContain("NPM_STAGE_TOKEN");
  expect(finalize).toContain("Prove which run this finalizes");
  expect(finalize).toContain("Refuse any ref but the release tag");
  expect(finalize).toContain("require-latest.mjs");
  expect(finalize).toContain("bundle-integrity.mjs --bundle candidate");
  expect(finalize).not.toContain("--without-alias");
  expect(finalize).toContain("require-attestations.mjs");
  // OTSK-614 RULING 4: the promoted (final) mode -- the source flags plus
  // launcher@X, alias@X and the six platforms@X. DEC-317 (a47): G3 takes
  // --source-commit from the candidate receipt's S, which equals the release
  // run head M (M == S).
  expect(finalize).toContain('--source-repo "${GITHUB_REPOSITORY}"');
  expect(finalize).toContain('--source-commit "${CANDIDATE_SHA}"');
  expect(finalize).toContain(
    "CANDIDATE_SHA: ${{ steps.candidate.outputs.candidate_sha }}",
  );
  expect(finalize).not.toContain("PROVEN_SHA");
  expect(finalize).toContain('--release-version "${VERSION}"');
  expect(finalize).toContain("--mode promoted");
  const g3 = finalize.slice(finalize.indexOf("require-attestations.mjs"));
  const promotedNames = [
    ...g3.matchAll(/--require "(@opum-ai\/[^"@]+)@\$\{VERSION\}"/g),
  ].map((match) => match[1] as string);
  expect(promotedNames).toEqual(packageNames({ includeAlias: true }));
  // The X tarballs on latest must be the bundle's final/ files, not only the
  // staged rc that bundle-integrity reads.
  expect(finalize).toContain("verifyFinalLauncher");
  expect(finalize).toContain('candidate", "final"');
  expect(finalize).toContain(
    'github-release.mjs --version "$VERSION" --create',
  );
  // It publishes nothing, so it needs no registry-url in an npmrc.
  expect(finalize).not.toMatch(/^\s+registry-url:/m);
});

test("every publish line carries provenance, public access, no scripts and latest", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const publishes = runBlockLines(workflow).filter((line) =>
    line.trim().startsWith("npm stage publish"),
  );
  expect(publishes.length).toBe(2);
  for (const line of publishes) {
    expect(line).toContain("--provenance");
    expect(line).toContain("--access public");
    expect(line).toContain("--ignore-scripts");
    expect(line).toContain("--tag latest");
  }
});

test("no workflow input is interpolated into a run: block", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const offenders = runBlockLines(workflow).filter((line) =>
    EXPRESSION.test(line),
  );
  expect(offenders).toEqual([]);
  // Positive control: the scanner sees an expression when one is present, so
  // the empty result above is a reading rather than a blind spot.
  const control = [
    "      - name: control",
    "        run: |",
    '          echo "${{ inputs.phase }}"',
  ].join("\n");
  expect(
    runBlockLines(control).filter((line) => EXPRESSION.test(line)),
  ).toEqual(['          echo "${{ inputs.phase }}"']);
});

test("the pair receipt refuses a receipt that qualified another rc", () => {
  expect(requestedLauncherProblems("1.2.3-rc.4", "1.2.3-rc.4")).toEqual([]);
  expect(requestedLauncherProblems("1.2.3-rc.4", "1.2.3-rc.3")).toEqual([
    "the pair receipt qualified launcher 1.2.3-rc.4, this promotion names 1.2.3-rc.3",
  ]);
  expect(requestedLauncherProblems(null, "1.2.3-rc.3")).toHaveLength(1);
});

test("dist-tag-record writes only a record validateRecord accepts", async () => {
  const record = {
    schemaVersion: 1 as const,
    kind: "quest.promotion-record.v1" as const,
    version: "1.2.3",
    recordedAt: "2026-12-09T00:00:00.000Z",
    packages: RELEASE_PACKAGES.map((name) => ({ name, priorLatest: "1.2.2" })),
  };
  const written: { path?: string; data?: string } = {};
  const code = await recordDistTags({
    recordPath: "promotion-record.json",
    version: "1.2.3",
    launcherVersion: "1.2.3-rc.1",
    plan: async () => ({ ok: true, record }),
    write: async (path, data) => {
      written.path = path;
      written.data = data;
    },
    log: () => {},
    error: () => {},
  });
  expect(code).toBe(0);
  expect(written.path).toBe("promotion-record.json");
  const parsed = JSON.parse(written.data ?? "{}");
  expect(parsed.kind).toBe("quest.promotion-record.v1");
  expect(parsed.path).toBe("promotion-record.json");
  const lines = rollbackLines(parsed);
  expect(lines).toHaveLength(RELEASE_PACKAGES.length + 1);
  expect(lines[0]).toBe(
    `npm dist-tag add "${RELEASE_PACKAGES[0]}@1.2.2" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
  );
  expect(lines.at(-1)).toBe(
    "node scripts/promote-release.mjs --rollback promotion-record.json",
  );
});

test("dist-tag-record refuses when the plan refuses, and writes nothing", async () => {
  let wrote = false;
  const lines: string[] = [];
  const code = await recordDistTags({
    recordPath: "promotion-record.json",
    version: "1.2.3",
    launcherVersion: "1.2.3-rc.1",
    plan: async () => ({ ok: false, problems: ["stale release-candidate"] }),
    write: async () => {
      wrote = true;
    },
    log: () => {},
    error: (line) => lines.push(line),
  });
  expect(code).toBe(1);
  expect(wrote).toBe(false);
  expect(lines.join("\n")).toContain("stale release-candidate");
});

test("require-latest retries a lagging read and passes once all eight agree", async () => {
  const attempts: string[] = [];
  const verdict = await requireLatest({
    version: "1.2.3",
    packages: ["a", "b"],
    readTags: async (name) => {
      attempts.push(name);
      return {
        latest: name === "b" && attempts.length < 3 ? "1.2.2" : "1.2.3",
      };
    },
    sleepFn: async () => {},
    log: () => {},
    error: () => {},
  });
  expect(verdict.ok).toBe(true);
});

test("require-latest refuses a mismatch and an unreadable tag set, naming each", async () => {
  const lines: string[] = [];
  const verdict = await requireLatest({
    version: "1.2.3",
    packages: ["a", "b"],
    attempts: 2,
    delayMs: 0,
    readTags: async (name) => {
      if (name === "b") throw new Error("503 Service Unavailable");
      return { latest: "1.2.2" };
    },
    sleepFn: async () => {},
    log: () => {},
    error: (line) => lines.push(line),
  });
  expect(verdict.ok).toBe(false);
  const output = lines.join("\n");
  expect(output).toContain('a: latest reads "1.2.2", not 1.2.3');
  expect(output).toContain("b: dist-tags unreadable (503 Service Unavailable)");
});

interface WorkflowStep {
  name?: string;
  uses?: string;
  if?: string;
  env?: Record<string, unknown>;
  run?: string;
}

interface WorkflowJob {
  environment?: unknown;
  steps?: WorkflowStep[];
}

interface WorkflowDoc {
  jobs?: Record<string, WorkflowJob>;
}

const loadWorkflow = (text: string): WorkflowDoc =>
  (load(text) ?? {}) as WorkflowDoc;

const STAGE_DECISION_CALL =
  /\bnode\s+scripts\/qualification\/stage-decision\.mjs\b/;
const NPM_STAGE_CALL = /\bnpmc?\s+stage\s+(?:list|publish|approve|reject)\b/;

/**
 * OTSK-719: a credential-free job (no npm-release environment and no stage
 * token) must not call stage-decision.mjs without its token-free flag, and
 * must not call `npm stage` at all. The text of each such step is scanned line
 * by line; a mutated control proves both clauses read.
 */
const credentialFreeStageCalls = (file: string, text: string): string[] => {
  const doc = loadWorkflow(text);
  const findings: string[] = [];
  for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
    if (job.environment !== undefined) continue;
    if (JSON.stringify(job).includes("NPM_STAGE_TOKEN")) continue;
    for (const step of job.steps ?? []) {
      if (typeof step.run !== "string") continue;
      for (const raw of step.run.split("\n")) {
        const line = raw.trim();
        if (line === "" || line.startsWith("#")) continue;
        if (
          STAGE_DECISION_CALL.test(line) &&
          !line.includes("--without-staged-list")
        ) {
          findings.push(
            `${file} job ${jobName} step ${step.name ?? "<unnamed>"}: stage-decision.mjs without --without-staged-list: ${line}`,
          );
        }
        if (NPM_STAGE_CALL.test(line)) {
          findings.push(
            `${file} job ${jobName} step ${step.name ?? "<unnamed>"}: calls npm stage without a credential: ${line}`,
          );
        }
      }
    }
  }
  return findings;
};

test("OTSK-719: the plan job's stage decision needs no login and no credential-free job calls npm stage", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const plan = job(workflow, "plan");
  expect(plan).toContain(
    'node scripts/qualification/stage-decision.mjs "$spec" --without-staged-list',
  );
  const dir = join(repo, ".github", "workflows");
  const names = (await readdir(dir))
    .filter((name) => name.endsWith(".yml"))
    .sort();
  const findings: string[] = [];
  for (const name of names) {
    const text = await readFile(join(dir, name), "utf8");
    findings.push(...credentialFreeStageCalls(name, text));
  }
  expect(findings).toEqual([]);

  // Positive controls: each clause is detected when violated, and a job that
  // holds the stage credential (npm-release environment) is out of scope.
  const broken = `jobs:
  plan:
    runs-on: ubuntu-24.04
    steps:
      - name: decide
        run: |
          decision=$(node scripts/qualification/stage-decision.mjs "@opum-ai/tasks@1.0.0")
          listed=$(npm stage list "@opum-ai/tasks" --json)
`;
  const problems = credentialFreeStageCalls("control.yml", broken);
  expect(problems).toHaveLength(2);
  expect(problems[0]).toContain("without --without-staged-list");
  expect(problems[1]).toContain("calls npm stage");
  const credentialed = `jobs:
  promote:
    environment: npm-release
    steps:
      - name: stage
        run: |
          listed=$(npm stage list "@opum-ai/tasks" --json)
`;
  expect(credentialFreeStageCalls("control.yml", credentialed)).toEqual([]);
});

const ALREADY_STAGED_STEP =
  "Refuse an already staged launcher before the first write";

test("OTSK-719: the inline already-staged step runs on the real workflow text against a warning-printing npm", async () => {
  const doc = loadWorkflow(await readFile(promotePath, "utf8"));
  const bash = Bun.which("bash") ?? "bash";
  const version = "1.0.0";
  for (const { job: jobName, name } of [
    { job: "promote", name: "@opum-ai/tasks" },
    { job: "alias", name: "@opum-ai/quest" },
  ] as const) {
    const step = doc.jobs?.[jobName]?.steps?.find(
      (candidate) => candidate.name === ALREADY_STAGED_STEP,
    );
    expect(step, jobName).toBeDefined();
    const script = step?.run ?? "";
    expect(script, jobName).not.toBe("");
    // npm 12.2.3 warns on stderr on every call: only stdout may be captured.
    expect(script, jobName).not.toContain("2>&1");
    expect(script, jobName).not.toContain("npmc");

    const dir = mkdtempSync(join(tmpdir(), "otsk719-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const npmLog = join(dir, "npm.log");
      const stageList = join(dir, "stage-list.json");
      const fakeNpm = join(bin, "npm");
      writeFileSync(
        fakeNpm,
        `#!/bin/sh
printf 'ARGV %s\\n' "$*" >> '${npmLog}'
printf 'npm warn config always-auth is deprecated and must not reach stdout\\n' >&2
if [ "$1" = "stage" ] && [ "$2" = "list" ]; then
  [ "\${STAGE_LIST_EXIT:-0}" = "0" ] || exit "\${STAGE_LIST_EXIT}"
  cat '${stageList}'
fi
exit 0
`,
      );
      chmodSync(fakeNpm, 0o755);
      const runStep = (listText: string, listExit = "0") => {
        writeFileSync(stageList, listText);
        const scriptFile = join(dir, "step.sh");
        writeFileSync(scriptFile, script);
        const result = spawnSync(
          bash,
          ["--noprofile", "--norc", "-eo", "pipefail", scriptFile],
          {
            cwd: dir,
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH ?? ""}`,
              VERSION: version,
              NODE_AUTH_TOKEN: "npm_realtoken",
              STAGE_LIST_EXIT: listExit,
            },
          },
        );
        return {
          status: result.status,
          stderr: result.stderr,
          out: `${result.stdout}${result.stderr}`,
        };
      };

      const empty = runStep("[]");
      expect(empty.status, `${jobName}: ${empty.out}`).toBe(0);
      expect(empty.stderr).toContain("always-auth");
      expect(readFileSync(npmLog, "utf8")).toContain(
        `ARGV stage list ${name} --json --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
      );

      const staged = runStep(`[{"id":"stage-1","version":"${version}"}]`);
      expect(staged.status, `${jobName}: ${staged.out}`).toBe(1);
      expect(staged.out).toContain(`${name}@${version} is already staged`);
      expect(staged.out).toContain("Staged Packages");
      expect(staged.out).toContain("Nothing was moved and nothing was staged");

      const other = runStep('[{"id":"stage-0","version":"0.9.0"}]');
      expect(other.status, `${jobName}: ${other.out}`).toBe(0);

      const failed = runStep("", "1");
      expect(failed.status, `${jobName}: ${failed.out}`).toBe(1);
      expect(failed.out).toContain(
        `could not read the staged list for ${name}@${version}`,
      );

      const notJson = runStep("not json at all");
      expect(notJson.status, `${jobName}: ${notJson.out}`).toBe(1);
      expect(notJson.out).toContain(
        `the staged list for ${name} is not an array of entries with a string version`,
      );

      const wrongShape = runStep(`{"version":"${version}"}`);
      expect(wrongShape.status, `${jobName}: ${wrongShape.out}`).toBe(1);
      expect(wrongShape.out).toContain(
        `the staged list for ${name} is not an array of entries with a string version`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("OTSK-719: the already-staged refusal precedes the first download and the first dist-tag move", async () => {
  const doc = loadWorkflow(await readFile(promotePath, "utf8"));
  for (const jobName of ["promote", "alias"] as const) {
    const steps = doc.jobs?.[jobName]?.steps ?? [];
    const at = steps.findIndex((step) => step.name === ALREADY_STAGED_STEP);
    expect(at, jobName).toBeGreaterThan(-1);
    const tokenAt = steps.findIndex(
      (step) => step.name === "Require the npm-release stage token",
    );
    expect(tokenAt, jobName).toBeGreaterThan(-1);
    expect(at, `${jobName}: not right after the stage-token step`).toBe(
      tokenAt + 1,
    );
    expect(steps[at]?.if, jobName).toBe(
      "needs.plan.outputs.stage_needed == 'true'",
    );
    expect(steps[at]?.env, jobName).toEqual({
      NODE_AUTH_TOKEN: "${{ secrets.NPM_STAGE_TOKEN }}",
      VERSION: "${{ needs.gate.outputs.version }}",
    });
    const downloadAt = steps.findIndex((step) =>
      (step.uses ?? "").startsWith("actions/download-artifact@"),
    );
    expect(downloadAt, jobName).toBeGreaterThan(-1);
    expect(at, `${jobName}: after the first download`).toBeLessThan(downloadAt);
    const publishAt = steps.findIndex((step) =>
      (step.run ?? "").includes(
        'npm stage publish "./staging-tarball/${TARBALL_BASENAME}"',
      ),
    );
    expect(publishAt, jobName).toBeGreaterThan(-1);
    expect(at, `${jobName}: after the first stage publish`).toBeLessThan(
      publishAt,
    );
  }
  const promoteSteps = doc.jobs?.promote?.steps ?? [];
  const newAt = promoteSteps.findIndex(
    (step) => step.name === ALREADY_STAGED_STEP,
  );
  const moveAt = promoteSteps.findIndex((step) =>
    (step.run ?? "").includes("npm dist-tag add"),
  );
  expect(moveAt).toBeGreaterThan(-1);
  expect(newAt, "after the first dist-tag move").toBeLessThan(moveAt);
  const aliasSteps = doc.jobs?.alias?.steps ?? [];
  expect(
    aliasSteps.some((step) => (step.run ?? "").includes("npm dist-tag add")),
  ).toBe(false);
});

/**
 * OTSK-719: npm reads a path with exactly one slash and no leading `./` (or
 * `/`) as a GitHub address, owner/repo, and refuses to fetch
 * `github:<owner>/<repo>`. Every literal path argument of `npm`/`npmc`
 * `stage publish` or `publish` in every workflow must therefore begin with
 * `./` or `/`, or carry two or more slashes before the file (a deeper path
 * such as `candidate/final/x.tgz` is not owner/repo).
 */
const PUBLISH_INVOCATION =
  /(?:^|[;&|]\s*|\bif\s+!?\s*|\bthen\s+|\belse\s+|\bdo\s+)npmc?\s+(?:stage\s+)?publish\b(.*)$/;

const VALUE_FLAGS = new Set([
  "--tag",
  "--access",
  "--otp",
  "--registry",
  "--@opum-ai:registry",
  "--cache",
  "--prefix",
  "--userconfig",
]);

const ASSIGNMENT =
  /^(?:(?:export|local)\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s"']+))$/;

const shellTokens = (text: string): string[] => {
  const tokens: string[] = [];
  let current = "";
  let quote = "";
  for (const ch of text) {
    if (quote !== "") {
      if (ch === quote) quote = "";
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current !== "") tokens.push(current);
      current = "";
      continue;
    }
    if (";|&<>()".includes(ch)) {
      if (current !== "") tokens.push(current);
      break;
    }
    current += ch;
  }
  if (current !== "") tokens.push(current);
  return tokens;
};

const publishPositional = (tokens: string[]): string | undefined => {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith("-")) return token;
    if (VALUE_FLAGS.has(token)) i += 1;
  }
  return undefined;
};

const logicalLines = (run: string): string[] => {
  const lines: string[] = [];
  let pending = "";
  for (const raw of run.split("\n")) {
    const trimmed = raw.trim();
    if (pending === "" && trimmed.startsWith("#")) {
      lines.push(trimmed);
      continue;
    }
    const joined = pending === "" ? trimmed : `${pending} ${trimmed}`;
    if (joined.endsWith("\\")) {
      pending = joined.slice(0, -1).trimEnd();
      continue;
    }
    pending = "";
    lines.push(joined);
  }
  if (pending !== "") lines.push(pending);
  return lines;
};

const publishPathProblems = (file: string, text: string): string[] => {
  const doc = loadWorkflow(text);
  const findings: string[] = [];
  for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (typeof step.run !== "string") continue;
      const vars = new Map<string, string>();
      for (const line of logicalLines(step.run)) {
        if (line === "" || line.startsWith("#")) continue;
        const assignment = ASSIGNMENT.exec(line);
        if (assignment) {
          vars.set(
            assignment[1],
            assignment[2] ?? assignment[3] ?? assignment[4] ?? "",
          );
          continue;
        }
        const invocation = PUBLISH_INVOCATION.exec(line);
        if (!invocation) continue;
        const positional = publishPositional(shellTokens(invocation[1]));
        if (positional === undefined) continue;
        let path = positional;
        const variable =
          /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(
            positional,
          );
        if (variable) {
          const bound = vars.get(variable[1] ?? variable[2]);
          if (bound === undefined) continue;
          path = bound;
        }
        if (path.startsWith("$") || path.startsWith("`")) continue;
        if (path.startsWith("@")) continue;
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) continue;
        if (path.startsWith("./") || path.startsWith("/")) continue;
        if (path.split("/").length - 1 >= 2) continue;
        findings.push(
          `${file} job ${jobName} step ${step.name ?? "<unnamed>"}: npm reads ${path} as owner/repo, not a local path`,
        );
      }
    }
  }
  return findings;
};

test("OTSK-719: every workflow publish path is local to npm, never owner/repo", async () => {
  const dir = join(repo, ".github", "workflows");
  const names = (await readdir(dir))
    .filter((name) => name.endsWith(".yml"))
    .sort();
  const findings: string[] = [];
  for (const name of names) {
    const text = await readFile(join(dir, name), "utf8");
    findings.push(...publishPathProblems(name, text));
  }
  expect(findings).toEqual([]);

  // Red on the old text: release-promote.yml before OTSK-719 put the bare
  // one-slash staging path on both stage publish lines.
  const oldText = `jobs:
  promote:
    steps:
      - name: stage
        run: |
          set -euo pipefail
          npm stage publish "staging-tarball/\${TARBALL_BASENAME}" --provenance --access public --ignore-scripts --tag latest \\
            --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
`;
  const oldProblems = publishPathProblems("old.yml", oldText);
  expect(oldProblems).toHaveLength(1);
  expect(oldProblems[0]).toContain("staging-tarball/${TARBALL_BASENAME}");
  expect(oldProblems[0]).toContain("owner/repo");

  const promoteText = await readFile(promotePath, "utf8");
  const reverted = promoteText.replaceAll(
    'npm stage publish "./staging-tarball/',
    'npm stage publish "staging-tarball/',
  );
  expect(reverted).not.toBe(promoteText);
  expect(publishPathProblems("release-promote.yml", reverted)).toHaveLength(2);

  // Positive controls: each accepted shape passes; a plain publish and a path
  // assigned to a variable with one slash are still caught.
  const clean = `jobs:
  promote:
    steps:
      - name: stage
        run: |
          npm stage publish "./staging-tarball/x-1.0.0.tgz" --provenance
          npmc stage publish "/abs/path/x-1.0.0.tgz" --provenance
          npmc stage publish "candidate/final/opum-ai-tasks-1.0.0.tgz"
          npm stage publish --help
          file="candidate/tarballs/x-1.0.0.tgz"
          npmc stage publish "\${file}" --provenance
`;
  expect(publishPathProblems("clean.yml", clean)).toEqual([]);

  const broken = `jobs:
  promote:
    steps:
      - name: stage
        run: |
          npm publish "staging-tarball/x-1.0.0.tgz"
          npm publish --tag latest "staging-tarball/x-1.0.0.tgz"
          file="staging-tarball/x-1.0.0.tgz"
          npmc stage publish "\${file}" --provenance
`;
  const brokenProblems = publishPathProblems("broken.yml", broken);
  expect(brokenProblems).toHaveLength(3);
  for (const problem of brokenProblems) {
    expect(problem).toContain("staging-tarball/x-1.0.0.tgz");
  }
});

test("OTSK-719: the real npm reads ./staging-tarball/x-1.0.0.tgz as a local tarball", () => {
  const dir = mkdtempSync(join(tmpdir(), "otsk719-npm-"));
  const npm = Bun.which("npm") ?? "npm";
  try {
    const pkg = join(dir, "xpkg");
    const staging = join(dir, "staging-tarball");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(staging, { recursive: true });
    writeFileSync(
      join(pkg, "package.json"),
      `${JSON.stringify({ name: "x", version: "1.0.0", license: "MIT" })}\n`,
    );
    const env = {
      ...process.env,
      npm_config_cache: join(dir, "npm-cache"),
      npm_config_update_notifier: "false",
    };
    const pack = spawnSync(
      npm,
      [
        "pack",
        "./xpkg",
        "--pack-destination",
        "./staging-tarball",
        "--ignore-scripts",
        "--offline",
        "--no-update-notifier",
        "--json",
      ],
      { cwd: dir, encoding: "utf8", env },
    );
    expect(pack.status, `${pack.stdout}${pack.stderr}`).toBe(0);
    expect(existsSync(join(staging, "x-1.0.0.tgz"))).toBe(true);

    const dry = spawnSync(
      npm,
      [
        "pack",
        "--dry-run",
        "--json",
        "./staging-tarball/x-1.0.0.tgz",
        "--offline",
        "--no-update-notifier",
      ],
      { cwd: dir, encoding: "utf8", env },
    );
    expect(dry.status, `${dry.stdout}${dry.stderr}`).toBe(0);
    const parsed = JSON.parse(dry.stdout) as
      | Record<string, { name?: string; version?: string; filename?: string }>
      | Array<{ name?: string; version?: string; filename?: string }>;
    const entries = Array.isArray(parsed) ? parsed : Object.values(parsed);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      name: "x",
      version: "1.0.0",
      filename: "x-1.0.0.tgz",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

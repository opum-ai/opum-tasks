import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as yaml from "js-yaml";

import {
  generateReceipt,
  verifyReceipt,
  workflowFile,
} from "../scripts/candidate-receipt.mjs";
import { credentialJobProblems } from "../scripts/qualification/credential-job-guard.mjs";

/**
 * OTSK-645, DEC-317 (a13). One candidate contract for the three module
 * repositories: a release workflow gets a pack-only mode, dispatched from a
 * named BRANCH ref with no tag, that packs the commit's tarballs and records
 * them in `candidate-receipt.json` beside `candidate-tarballs`. No stage,
 * publish, registry write, environment or credential step may be reachable
 * from it.
 *
 * These tests pin the workflow shape (including a red mutation of each
 * predicate), the receipt's `sha512-<base64>` integrity and tamper refusal,
 * and the OTSK-630 credential-job scanner.
 */

const RELEASE = join(
  import.meta.dir,
  "..",
  ".github",
  "workflows",
  "release.yml",
);

type Job = {
  if?: string;
  permissions?: Record<string, string>;
  environment?: unknown;
  needs?: string | string[];
  steps?: Array<{
    name?: string;
    uses?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
    run?: string;
  }>;
};

function stageGateProblems(jobs: Record<string, Job>): string[] {
  const problems: string[] = [];
  for (const [name, job] of Object.entries(jobs)) {
    if (name === "pack") continue;
    if (!String(job.if ?? "").includes("startsWith(github.ref, 'refs/tags/v')"))
      problems.push(`${name}: not gated to a release tag`);
  }
  return problems;
}

function packIsolationProblems(job: Job): string[] {
  const problems: string[] = [];
  if (!String(job.if ?? "").includes("startsWith(github.ref, 'refs/heads/')"))
    problems.push("pack: if is not the branch gate");
  if (job.environment !== undefined)
    problems.push("pack: names an environment");
  const permissions = job.permissions ?? {};
  if (JSON.stringify(permissions) !== JSON.stringify({ contents: "read" }))
    problems.push(
      `pack: permissions are ${JSON.stringify(permissions)}, not contents: read`,
    );
  if (job.needs !== undefined) problems.push("pack: needs another job");
  for (const step of job.steps ?? []) {
    for (const key of Object.keys(step.env ?? {}))
      if (/TOKEN|SECRET|CREDENTIAL/.test(key))
        problems.push(`pack: step env ${key} looks like a credential`);
    if (
      step.uses &&
      !/^actions\/(checkout|setup-node|upload-artifact)@/.test(step.uses)
    )
      problems.push(
        `pack: step uses ${step.uses}, not an allowed packing action`,
      );
    if (/\bnpm (publish|stage|install -g)\b/.test(step.run ?? ""))
      problems.push("pack: a run step names a registry write");
    if (/secrets\./.test(step.run ?? ""))
      problems.push("pack: a run step names a secret");
  }
  return problems;
}

test("release.yml has the pack-only mode, and no stage or credential path is reachable from it", async () => {
  const text = await readFile(RELEASE, "utf8");
  const doc = yaml.load(text) as {
    on: {
      workflow_dispatch: { inputs: Record<string, Record<string, unknown>> };
    };
    jobs: Record<string, Job>;
  };

  // Positive controls: the file parsed and its two dispatch inputs exist, so a
  // missing anchor fails here rather than passing on nothing.
  expect(doc.jobs.pack).toBeDefined();
  expect(doc.on.workflow_dispatch.inputs.publish).toBeDefined();
  expect(doc.on.workflow_dispatch.inputs.rc).toEqual({
    description: expect.any(String),
    type: "string",
    default: "1",
    required: true,
  });

  expect(packIsolationProblems(doc.jobs.pack)).toEqual([]);
  expect(stageGateProblems(doc.jobs)).toEqual([]);

  // Mutating the PREDICATE's input, not the file: each refusal is proved to
  // fire rather than being vacuously true.
  expect(
    packIsolationProblems({ ...doc.jobs.pack, environment: "npm-release" }),
  ).toContain("pack: names an environment");
  expect(
    packIsolationProblems({
      ...doc.jobs.pack,
      permissions: { contents: "read", "id-token": "write" },
    }),
  ).toContain(
    'pack: permissions are {"contents":"read","id-token":"write"}, not contents: read',
  );
  expect(packIsolationProblems({ ...doc.jobs.pack, if: "always()" })).toContain(
    "pack: if is not the branch gate",
  );
  expect(
    stageGateProblems({
      ...doc.jobs,
      publish: { ...doc.jobs.publish, if: "always()" },
    }),
  ).toContain("publish: not gated to a release tag");

  // The artifact names, the retention floor and the run summary are the
  // contract's, not the workflow's convenience.
  const uploads = (doc.jobs.pack.steps ?? []).filter((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  expect(uploads.map((step) => step.with?.name).sort()).toEqual([
    "candidate-receipt",
    "candidate-tarballs",
  ]);
  for (const upload of uploads)
    expect(Number(upload.with?.["retention-days"])).toBeGreaterThanOrEqual(45);
  expect(
    (doc.jobs.pack.steps ?? []).some((step) =>
      /cat candidate-receipt\.json >> "\$GITHUB_STEP_SUMMARY"/.test(
        step.run ?? "",
      ),
    ),
  ).toBe(true);

  // DEC-317 (a13) Q1: the candidate packs at exactly X; N is never a package
  // version, so the step must not pass an rc.
  const packStep = (doc.jobs.pack.steps ?? []).find(
    (step) => step.name === "Pack the candidate tarballs",
  );
  expect(packStep?.run).toContain("--candidate");
  expect(packStep?.run).not.toContain("--launcher-rc");

  // AC4: the OTSK-630 credential-job scanner still reports zero problems.
  expect(credentialJobProblems(text)).toEqual([]);
});

const SHA = "c".repeat(40);
const ENV = {
  GITHUB_SHA: SHA,
  GITHUB_REF: "refs/heads/release/1.0.0-rc",
  GITHUB_RUN_ID: "1234567",
  GITHUB_RUN_ATTEMPT: "2",
  GITHUB_REPOSITORY: "opum-ai/opum-tasks",
  GITHUB_WORKFLOW_REF:
    "opum-ai/opum-tasks/.github/workflows/release.yml@refs/heads/release/1.0.0-rc",
};

const PLATFORMS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
];

async function bundleFixture() {
  const root = await mkdtemp(join(tmpdir(), "otsk645-"));
  const bundle = join(root, "candidate");
  await mkdir(join(bundle, "tarballs"), { recursive: true });
  await mkdir(join(bundle, "evidence"), { recursive: true });
  const rc = "1.0.0-rc.3";
  const launcher = "opum-ai-tasks-1.0.0-rc.3.tgz";
  const alias = "opum-ai-quest-1.0.0-rc.3.tgz";
  const packages = PLATFORMS.map((platform) => ({
    name: `@opum-ai/tasks-${platform}`,
    tarball: `opum-ai-tasks-${platform}-1.0.0.tgz`,
  }));
  await writeFile(
    join(bundle, "evidence", "package-metadata.json"),
    JSON.stringify({
      sourceCommit: SHA,
      version: "1.0.0",
      artifactProvenance: "committed",
      packages,
      launcher: {
        name: "@opum-ai/tasks",
        stagedVersion: rc,
        stagedTarball: launcher,
      },
      alias: {
        name: "@opum-ai/quest",
        stagedVersion: rc,
        stagedTarball: alias,
      },
    }),
  );
  const files = [launcher, alias, ...packages.map((row) => row.tarball)];
  for (const [index, file] of files.entries())
    await writeFile(join(bundle, "tarballs", file), `tarball ${index}\n`);
  return { root, bundle, files, rc };
}

test("the receipt records repository/ref/sha/run and a sha512-<base64> per tarball, verified in-run", async () => {
  const { root, bundle, files } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    expect(Object.keys(receipt)).toEqual([
      "repository",
      "workflow",
      "run_id",
      "run_attempt",
      "ref",
      "sha",
      "tarballs",
    ]);
    expect(receipt).toMatchObject({
      repository: "opum-ai/opum-tasks",
      workflow: ".github/workflows/release.yml",
      run_id: "1234567",
      run_attempt: "2",
      ref: "refs/heads/release/1.0.0-rc",
      sha: SHA,
    });
    expect(receipt.tarballs).toHaveLength(files.length);
    expect(receipt.tarballs.map((row) => row.filename).sort()).toEqual(
      [...files].sort(),
    );
    for (const row of receipt.tarballs) {
      const actual = `sha512-${createHash("sha512")
        .update(await readFile(join(bundle, "tarballs", row.filename)))
        .digest("base64")}`;
      expect(row.integrity).toBe(actual);
      expect(row.integrity).toStartWith("sha512-");
      expect(row.name).toStartWith("@opum-ai/");
      expect(row.version).toMatch(/^1\.0\.0(-rc\.3)?$/);
    }
    const launcher = receipt.tarballs.find(
      (row) => row.name === "@opum-ai/tasks",
    );
    expect(launcher?.version).toBe("1.0.0-rc.3");
    const platform = receipt.tarballs.find(
      (row) => row.name === "@opum-ai/tasks-linux-x64",
    );
    expect(platform?.version).toBe("1.0.0");

    await verifyReceipt({ bundle, receipt });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the receipt's workflow is the file path from GITHUB_WORKFLOW_REF; a display name refuses (DEC-317 a13 item 2)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    expect(receipt.workflow).toBe(".github/workflows/release.yml");
    // The full real-shaped ref strips BOTH the owner/repo prefix and @ref.
    expect(ENV.GITHUB_WORKFLOW_REF).toBe(
      "opum-ai/opum-tasks/.github/workflows/release.yml@refs/heads/release/1.0.0-rc",
    );
    expect(workflowFile(ENV)).toBe(".github/workflows/release.yml");

    // GITHUB_WORKFLOW is the display name ("Release"), not the contract value.
    await expect(
      generateReceipt({
        bundle,
        environment: {
          ...ENV,
          GITHUB_WORKFLOW_REF: undefined,
          GITHUB_WORKFLOW: "Release",
        },
        write: false,
      }),
    ).rejects.toThrow("does not name a workflow file");

    // A ref that is not a workflow file refuses too, rather than being used.
    await expect(
      generateReceipt({
        bundle,
        environment: {
          ...ENV,
          GITHUB_WORKFLOW_REF:
            "opum-ai/opum-tasks/release.yml@refs/heads/release/1.0.0-rc",
        },
        write: false,
      }),
    ).rejects.toThrow("does not name a workflow file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a tarball whose bytes changed after the receipt was written refuses", async () => {
  const { root, bundle, files } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    await writeFile(join(bundle, "tarballs", files[0]), "tampered\n");
    await expect(verifyReceipt({ bundle, receipt })).rejects.toThrow(
      `${files[0]}: receipt says sha512-`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unlisted tarball in the artifact refuses rather than shipping unbound", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    await writeFile(join(bundle, "tarballs", "opum-ai-tasks-9.9.9.tgz"), "x\n");
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false }),
    ).rejects.toThrow("candidate/tarballs holds");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a receipt from a tag ref or a non-commit sha refuses", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    await expect(
      generateReceipt({
        bundle,
        environment: { ...ENV, GITHUB_REF: "refs/tags/v1.0.0" },
        write: false,
      }),
    ).rejects.toThrow("must come from a branch ref");
    await expect(
      generateReceipt({
        bundle,
        environment: { ...ENV, GITHUB_SHA: "not-a-sha" },
        write: false,
      }),
    ).rejects.toThrow("not a 40-hex commit id");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

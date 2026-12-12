import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import * as yaml from "js-yaml";

import {
  generateReceipt,
  readPackedManifest,
  verifyReceipt,
  workflowFile,
} from "../scripts/candidate-receipt.mjs";
import { credentialJobProblems } from "../scripts/qualification/credential-job-guard.mjs";
import { spawnTarget } from "../scripts/qualification/spawn-target.mjs";

/**
 * OTSK-645, DEC-317 (a13). One candidate contract for the three module
 * repositories: a release workflow gets a pack-only mode, dispatched from a
 * named BRANCH ref with no tag, that packs the commit's tarballs and records
 * them in `candidate-receipt.json` beside `candidate-tarballs`. No stage,
 * publish, registry write, environment or credential step may be reachable
 * from it.
 *
 * OTSK-667 (opum-context#80 review B1/B2). The receipt's name and version come
 * from each packed tarball's own `package/package.json`, not from the bundle
 * metadata compared back to itself. These tests use REAL tarballs, so a
 * manifest that disagrees with the row refuses; the accept side is proved on a
 * real `npm pack`. The no-secrets scan is derived over every job a candidate
 * dispatch can run, not hardcoded to `pack`.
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

const TAG_GATE = "startsWith(github.ref, 'refs/tags/v')";

function stageGateProblems(jobs: Record<string, Job>): string[] {
  const problems: string[] = [];
  for (const [name, job] of Object.entries(jobs)) {
    if (name === "pack") continue;
    if (!String(job.if ?? "").includes(TAG_GATE))
      problems.push(`${name}: not gated to a release tag`);
  }
  return problems;
}

/**
 * OTSK-667 B2: a job a candidate (branch) dispatch can run is any job whose
 * `if` does not carry the exact release-tag guard. A tag-gated job can never
 * run on a branch dispatch, so its `secrets.` reads (the release path's own
 * GITHUB_TOKEN and NPM_STAGE_TOKEN) are out of scope; every other job must be
 * secret-free. Derived rather than hardcoded to `pack`, so a job added later
 * without the guard is scanned instead of assumed.
 */
function candidateReachableJobs(
  jobs: Record<string, Job>,
): Array<[string, Job]> {
  return Object.entries(jobs).filter(
    ([, job]) => !String(job.if ?? "").includes(TAG_GATE),
  );
}

function secretProblems(jobs: Record<string, Job>): string[] {
  return candidateReachableJobs(jobs)
    .filter(([, job]) => /\bsecrets\b/.test(JSON.stringify(job)))
    .map(([name]) => name);
}

function packIsolationProblems(job: Job): string[] {
  const problems: string[] = [];
  if (job.if !== "startsWith(github.ref, 'refs/heads/')")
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

  // OTSK-667 B2: a secret ANYWHERE in ANY job a candidate dispatch can run is
  // refused, in every access form (dot, bracket, and a bare `secrets` passed to
  // toJSON), and the branch gate is exact (an `|| true` must not slip past).
  expect(candidateReachableJobs(doc.jobs).map(([name]) => name)).toEqual([
    "pack",
  ]);
  expect(secretProblems(doc.jobs)).toEqual([]);
  expect(doc.jobs.pack.if).toBe("startsWith(github.ref, 'refs/heads/')");
  for (const mutant of [
    { env: { R: "${{ secrets.E2E_RECEIPT_READ_TOKEN }}" } },
    { env: { R: "${{ secrets['E2E_RECEIPT_READ_TOKEN'] }}" } },
    { run: "echo ${{ toJSON(secrets) }}" },
  ]) {
    const job = { ...doc.jobs.pack, steps: [mutant] };
    expect(secretProblems({ ...doc.jobs, pack: job })).toEqual(["pack"]);
  }
  // The derived set is load-bearing: a SECOND branch-reachable job carrying a
  // secret is refused, and a tag-gated job carrying one is not (the scoping is
  // proved in both directions).
  const leakedHelper = {
    helper: { if: "always()", steps: [{ env: { R: "${{ secrets['X'] }}" } }] },
  };
  expect(
    candidateReachableJobs({ ...doc.jobs, ...leakedHelper }).map(
      ([name]) => name,
    ),
  ).toEqual(["pack", "helper"]);
  expect(secretProblems({ ...doc.jobs, ...leakedHelper })).toEqual(["helper"]);
  const gatedHelper = {
    helper2: { if: TAG_GATE, steps: [{ run: "echo ${{ secrets.X }}" }] },
  };
  expect(secretProblems({ ...doc.jobs, ...gatedHelper })).toEqual([]);
  expect(
    packIsolationProblems({
      ...doc.jobs.pack,
      if: "startsWith(github.ref, 'refs/heads/') || true",
    }),
  ).toContain("pack: if is not the branch gate");

  // N4: the stage jobs keep EXACT tag gates, and the branch refusal exits 2.
  expect(doc.jobs.gate.if).toBe(TAG_GATE);
  expect(doc.jobs.plan.if).toBe(TAG_GATE);
  expect(doc.jobs.record.if).toBe(`${TAG_GATE} && inputs.publish == true`);
  const refuseStep = (doc.jobs.pack.steps ?? []).find(
    (step) => step.name === "Refuse a branch dispatch that asks to publish",
  );
  expect(refuseStep?.run).toContain("exit 2");

  // AC4: the OTSK-630 credential-job scanner still reports zero problems.
  expect(credentialJobProblems(text)).toEqual([]);
});

const SHA = "c".repeat(40);
const ENV = {
  GITHUB_SHA: SHA,
  GITHUB_REF: "refs/heads/release/1.0.0-rc",
  GITHUB_RUN_ID: "1234567",
  GITHUB_RUN_ATTEMPT: "2",
  RC: "3",
  GITHUB_REPOSITORY: "opum-ai/opum-tasks",
  GITHUB_WORKFLOW_REF:
    "opum-ai/opum-tasks/.github/workflows/release.yml@refs/heads/release/1.0.0-rc",
};

const VERSION = "1.0.0";

const PLATFORMS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
];

type Row = { name: string; filename: string };

const LAUNCHER: Row = {
  name: "@opum-ai/tasks",
  filename: `opum-ai-tasks-${VERSION}.tgz`,
};
const ALIAS: Row = {
  name: "@opum-ai/quest",
  filename: `opum-ai-quest-${VERSION}.tgz`,
};
const PLATFORM_ROWS: Row[] = PLATFORMS.map((platform) => ({
  name: `@opum-ai/tasks-${platform}`,
  filename: `opum-ai-tasks-${platform}-${VERSION}.tgz`,
}));
const ROWS: Row[] = [LAUNCHER, ALIAS, ...PLATFORM_ROWS];

type Member = {
  name: string;
  body?: string;
  typeflag?: string;
  prefix?: string;
  sizeField?: string;
};

/** A real (gzipped, valid ustar) tarball from the given members. */
function tarBytes(members: Member[], { trailer = true } = {}): Buffer {
  const blocks: Buffer[] = [];
  for (const member of members) {
    const content = Buffer.from(member.body ?? "", "utf8");
    const header = Buffer.alloc(512);
    header.write(member.name, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(
      member.sizeField ?? `${content.length.toString(8).padStart(11, "0")}\0`,
      124,
      12,
      "utf8",
    );
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write(member.typeflag ?? "0", 156, 1, "utf8");
    header.write("ustar\0", 257);
    header.write("00", 263);
    header.write(member.prefix ?? "", 345, 155, "utf8");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
    blocks.push(
      header,
      content,
      Buffer.alloc((512 - (content.length % 512)) % 512),
    );
  }
  if (trailer) blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const tarGz = (members: Member[]): Buffer => gzipSync(tarBytes(members));

/** A tarball whose one manifest names `name@version`. */
const manifestTarball = (name: string, version: string): Buffer =>
  tarGz([
    {
      name: "package/package.json",
      body: `${JSON.stringify({ name, version })}\n`,
    },
  ]);

/** Packs a tiny real package with `npm pack` and returns the archive bytes. */
async function realPack(name: string, version: string, root: string) {
  const dir = join(root, `pack-${name.replace(/[^a-z0-9]+/gi, "-")}`);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    `${JSON.stringify({ name, version })}\n`,
  );
  await writeFile(join(dir, "index.js"), "module.exports = 1;\n");
  const out = join(root, "real-pack-out");
  await mkdir(out, { recursive: true });
  const target = spawnTarget("npm", [
    "pack",
    "--ignore-scripts",
    "--pack-destination",
    out,
    "--json",
  ]);
  const result = spawnSync(target.executable, target.argv, {
    cwd: dir,
    encoding: "utf8",
    windowsVerbatimArguments: target.verbatim,
    env: {
      ...process.env,
      npm_config_cache: join(root, "npm-cache"),
      npm_config_update_notifier: "false",
    },
  });
  if (result.status !== 0)
    throw new Error(
      `npm pack failed for ${name}@${version}: ${result.stderr || result.stdout}`,
    );
  return readFile(
    join(out, name.replace(/^@/, "").replace("/", "-") + `-${version}.tgz`),
  );
}

async function bundleFixture({
  real = false,
  launcherVersion = VERSION,
  aliasVersion = VERSION,
  manifestFor = (row: Row) => ({ name: row.name, version: VERSION }),
  launcherFilename = LAUNCHER.filename,
}: {
  real?: boolean;
  launcherVersion?: string;
  aliasVersion?: string;
  manifestFor?: (row: Row) => { name: string; version: string };
  launcherFilename?: string;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "otsk645-"));
  const bundle = join(root, "candidate");
  await mkdir(join(bundle, "tarballs"), { recursive: true });
  await mkdir(join(bundle, "evidence"), { recursive: true });
  await writeFile(
    join(bundle, "evidence", "package-metadata.json"),
    JSON.stringify({
      sourceCommit: SHA,
      version: VERSION,
      artifactProvenance: "committed",
      packages: PLATFORM_ROWS.map((row) => ({
        name: row.name,
        tarball: row.filename,
      })),
      launcher: {
        name: LAUNCHER.name,
        stagedVersion: launcherVersion,
        stagedTarball: launcherFilename,
      },
      alias: {
        name: ALIAS.name,
        stagedVersion: aliasVersion,
        stagedTarball: ALIAS.filename,
      },
    }),
  );
  for (const row of ROWS) {
    const manifest = manifestFor(row);
    const bytes = real
      ? await realPack(manifest.name, manifest.version, root)
      : manifestTarball(manifest.name, manifest.version);
    await writeFile(join(bundle, "tarballs", row.filename), bytes);
  }
  return { root, bundle };
}

test("the receipt records repository/ref/sha/run and a sha512-<base64> per tarball, verified in-run", async () => {
  const { root, bundle } = await bundleFixture();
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
      "rc",
      "tarballs",
    ]);
    expect(receipt).toMatchObject({
      repository: "opum-ai/opum-tasks",
      workflow: ".github/workflows/release.yml",
      run_id: 1234567,
      run_attempt: 2,
      ref: "refs/heads/release/1.0.0-rc",
      sha: SHA,
      rc: 3,
    });
    expect(receipt.tarballs).toHaveLength(ROWS.length);
    expect(receipt.tarballs.map((row) => row.filename).sort()).toEqual(
      ROWS.map((row) => row.filename).sort(),
    );
    for (const row of receipt.tarballs) {
      const actual = `sha512-${createHash("sha512")
        .update(await readFile(join(bundle, "tarballs", row.filename)))
        .digest("base64")}`;
      expect(row.integrity).toBe(actual);
      expect(row.integrity).toStartWith("sha512-");
      expect(row.name).toStartWith("@opum-ai/");
      expect(row.version).toBe(VERSION);
    }
    const launcher = receipt.tarballs.find(
      (row) => row.name === "@opum-ai/tasks",
    );
    expect(launcher?.version).toBe(VERSION);
    const platform = receipt.tarballs.find(
      (row) => row.name === "@opum-ai/tasks-linux-x64",
    );
    expect(platform?.version).toBe(VERSION);

    await verifyReceipt({ bundle, receipt });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the accept side is proved on a real npm pack for all eight tarballs (OTSK-667)", async () => {
  const { root, bundle } = await bundleFixture({ real: true });
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    expect(receipt.tarballs).toHaveLength(ROWS.length);
    // The reader saw each real archive's own manifest: the row name/version is
    // exactly what npm pack wrote into package/package.json.
    for (const row of ROWS) {
      const manifest = readPackedManifest(
        await readFile(join(bundle, "tarballs", row.filename)),
        row.filename,
      );
      expect(manifest.name).toBe(row.name);
      expect(manifest.version).toBe(VERSION);
    }
    await verifyReceipt({ bundle, receipt });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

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

test("a VALID tarball with the same name and version but different bytes reaches the integrity comparison (OTSK-667 a)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    const target = PLATFORM_ROWS[0]!;
    // Same manifest (so name and version agree), different member bytes: the
    // only disagreement left is the digest.
    const replacement = tarGz([
      {
        name: "package/package.json",
        body: `${JSON.stringify({ name: target.name, version: VERSION })}\n`,
      },
      { name: "package/index.js", body: "different bytes\n" },
    ]);
    expect(readPackedManifest(replacement, target.filename)).toMatchObject({
      name: target.name,
      version: VERSION,
    });
    await writeFile(join(bundle, "tarballs", target.filename), replacement);
    await expect(verifyReceipt({ bundle, receipt })).rejects.toThrow(
      `${target.filename}: receipt says sha512-`,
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

test("rc is the dispatch input N: a missing, zero, or leading-zero value refuses (B1)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    for (const rc of ["0", "01", "1.0", ""]) {
      await expect(
        generateReceipt({
          bundle,
          environment: { ...ENV, RC: rc },
          write: false,
        }),
      ).rejects.toThrow("rc (N)");
    }
    const withoutRc: Record<string, string> = { ...ENV };
    delete withoutRc.RC;
    await expect(
      generateReceipt({ bundle, environment: withoutRc, write: false }),
    ).rejects.toThrow("rc (N)");
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false, rc: "3" }),
    ).resolves.toMatchObject({ rc: 3 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an rc in the bundle METADATA refuses (Q1)", async () => {
  const launcher = await bundleFixture({ launcherVersion: `${VERSION}-rc.3` });
  try {
    await expect(
      generateReceipt({
        bundle: launcher.bundle,
        environment: ENV,
        write: false,
      }),
    ).rejects.toThrow("carries X, never an rc");
  } finally {
    await rm(launcher.root, { recursive: true, force: true });
  }
  // Alias-only rc: the alias check stands on its own, not via the launcher.
  const alias = await bundleFixture({ aliasVersion: `${VERSION}-rc.3` });
  try {
    await expect(
      generateReceipt({
        bundle: alias.bundle,
        environment: ENV,
        write: false,
      }),
    ).rejects.toThrow("carries X, never an rc");
  } finally {
    await rm(alias.root, { recursive: true, force: true });
  }
});

test("an rc manifest inside an X-named tarball refuses, and an alias-only mismatch names the alias (OTSK-667 B1)", async () => {
  // Metadata says X everywhere; only the BYTES disagree. The old
  // metadata-to-metadata comparison could not see this.
  const rc = await bundleFixture({
    manifestFor: (row) =>
      row.name === LAUNCHER.name
        ? { name: row.name, version: `${VERSION}-rc.3` }
        : { name: row.name, version: VERSION },
  });
  try {
    await expect(
      generateReceipt({ bundle: rc.bundle, environment: ENV, write: false }),
    ).rejects.toThrow(/carries .*1\.0\.0-rc\.3.* not /);
  } finally {
    await rm(rc.root, { recursive: true, force: true });
  }
  // A wrong name, in one platform's manifest.
  const wrong = await bundleFixture({
    manifestFor: (row) =>
      row.name === PLATFORM_ROWS[2]!.name
        ? { name: "@opum-ai/tasks-evil", version: VERSION }
        : { name: row.name, version: VERSION },
  });
  try {
    await expect(
      generateReceipt({ bundle: wrong.bundle, environment: ENV, write: false }),
    ).rejects.toThrow(/tasks-evil/);
  } finally {
    await rm(wrong.root, { recursive: true, force: true });
  }
  // Alias-only: every other row is correct, so the alias row's own read must
  // refuse it; the message names the alias file.
  const alias = await bundleFixture({
    manifestFor: (row) =>
      row.name === ALIAS.name
        ? { name: row.name, version: `${VERSION}-rc.3` }
        : { name: row.name, version: VERSION },
  });
  try {
    await expect(
      generateReceipt({ bundle: alias.bundle, environment: ENV, write: false }),
    ).rejects.toThrow(/opum-ai-quest-1\.0\.0\.tgz carries/);
  } finally {
    await rm(alias.root, { recursive: true, force: true });
  }
});

test("a row whose filename is not npm pack's name for name@version refuses (OTSK-667)", async () => {
  // A basename and a .tgz suffix are not enough: the file npm packs for
  // @opum-ai/tasks@1.0.0 is opum-ai-tasks-1.0.0.tgz, so a row naming anything
  // else cannot name the file npm produced for it.
  const { root, bundle } = await bundleFixture({
    launcherFilename: "opum-ai-tasks-1.0.0-evil.tgz",
  });
  try {
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false }),
    ).rejects.toThrow(
      "receipt: @opum-ai/tasks@1.0.0 must be named opum-ai-tasks-1.0.0.tgz",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a tarball the metadata names but the bundle does not carry refuses (OTSK-667)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    await rm(join(bundle, "tarballs", PLATFORM_ROWS[3]!.filename));
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false }),
    ).rejects.toThrow(/ENOENT|no such file/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verifyReceipt refuses a row whose name or version the bytes do not carry, even with a matching digest (OTSK-667)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    const edited = JSON.parse(JSON.stringify(receipt));
    edited.tarballs[0].version = `${VERSION}-rc.3`;
    await expect(verifyReceipt({ bundle, receipt: edited })).rejects.toThrow(
      /carries .* not .*1\.0\.0-rc\.3/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the tar reader is strict: typeflag, ustar prefix, octal size, duplicate manifest, no manifest, not gzip, truncated (OTSK-667 b)", () => {
  const manifest = `${JSON.stringify({ name: LAUNCHER.name, version: VERSION })}\n`;
  const cases: Array<[string, Buffer, RegExp]> = [
    [
      "typeflag",
      tarGz([{ name: "package/package.json", body: manifest, typeflag: "5" }]),
      /typeflag/,
    ],
    [
      "prefix",
      tarGz([{ name: "package.json", body: manifest, prefix: "package" }]),
      /ustar prefix/,
    ],
    [
      "strict octal",
      tarGz([
        {
          name: "package/package.json",
          body: manifest,
          sizeField: "00000000 09\0",
        },
      ]),
      /strict octal/,
    ],
    [
      "duplicate manifest",
      tarGz([
        { name: "package/package.json", body: manifest },
        { name: "package/package.json", body: manifest },
      ]),
      /more than one package\/package\.json/,
    ],
    [
      "no manifest",
      tarGz([{ name: "package/index.js", body: "x" }]),
      /does not carry exactly one package\/package\.json/,
    ],
    ["not gzip", Buffer.from("not a tarball"), /not a gzipped archive/],
  ];
  for (const [label, bytes, message] of cases)
    expect(() => readPackedManifest(bytes, label), label).toThrow(message);
  // A valid gzip whose tar body is cut short of the size its header declares.
  const truncated = gzipSync(
    tarBytes([{ name: "package/package.json", body: manifest }], {
      trailer: false,
    }).subarray(0, 512),
  );
  expect(() => readPackedManifest(truncated, "truncated")).toThrow(/truncated/);
});

test("the candidate digest-equality guard is present, so deleting it goes red (N2)", async () => {
  const source = await readFile(
    join(import.meta.dir, "..", "scripts", "build-candidate-bundle.mjs"),
    "utf8",
  );
  expect(source).toMatch(
    /candidate\s*&&\s*\(\s*rcRow\.digest !== finalRow\.digest\s*\|\|\s*aliasRcRow\.digest !== aliasFinalRow\.digest\s*\)/,
  );
});

test("workflowFile anchors to this repository and refuses a foreign owner or an extra segment (N1)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    expect(workflowFile(ENV)).toBe(".github/workflows/release.yml");
    for (const ref of [
      "someone/else/.github/workflows/release.yml@refs/heads/x",
      "opum-ai/opum-tasks/sub/.github/workflows/release.yml@refs/heads/x",
    ])
      await expect(
        generateReceipt({
          bundle,
          environment: { ...ENV, GITHUB_WORKFLOW_REF: ref },
          write: false,
        }),
      ).rejects.toThrow("does not name a workflow file in");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

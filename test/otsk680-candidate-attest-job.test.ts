import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import * as yaml from "js-yaml";

import {
  ALIAS_NAME,
  ATTESTATION_ID,
  attachAttestation,
  CANDIDATE_NAMES,
  generateReceipt,
  LAUNCHER_NAME,
  PLATFORM_NAMES,
  verifyReceipt,
} from "../scripts/candidate-receipt.mjs";
import {
  ATTEST_JOB,
  attestJobProblems,
  credentialJobProblems,
} from "../scripts/qualification/credential-job-guard.mjs";

/**
 * OTSK-680 / DEC-317 (a39) RULING 7: the candidate-pack attestation.
 *
 * A separate `attest` job downloads candidate-tarballs by artifact id and runs
 * ONLY the SHA-pinned actions/attest-build-provenance, with id-token and
 * attestations: write, no checkout and no run step. A secret-free follow-on
 * job (`attest-receipt`) writes the per-row `attestation_id` into
 * candidate-receipt in Core's key shape and re-uploads it. The credential-job
 * guard allowlists exactly the attest job key for id-token and pins its shape;
 * adding a checkout or a run step to the attest job goes red.
 */

const RELEASE = join(
  import.meta.dir,
  "..",
  ".github",
  "workflows",
  "release.yml",
);
const RECEIPT_SCRIPT = join(
  import.meta.dir,
  "..",
  "scripts",
  "candidate-receipt.mjs",
);

type Job = {
  if?: string;
  name?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  environment?: unknown;
  steps?: Array<{
    id?: string;
    name?: string;
    uses?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
    run?: string;
  }>;
};

const BRANCH_GATE = "startsWith(github.ref, 'refs/heads/')";

async function release(): Promise<{
  text: string;
  jobs: Record<string, Job>;
}> {
  const text = await readFile(RELEASE, "utf8");
  const doc = yaml.load(text) as { jobs?: Record<string, Job> };
  return { text, jobs: doc.jobs ?? {} };
}

// --- the workflow shape -----------------------------------------------------

test("OTSK-680 green: the attest job is exactly the pinned job and the only non-credential id-token holder", async () => {
  const { text, jobs } = await release();
  // Positive controls: the jobs exist and carry the shape this test reads.
  expect(jobs.attest).toBeDefined();
  expect(jobs["attest-receipt"]).toBeDefined();
  expect(jobs.pack?.outputs).toEqual({
    candidate_tarballs_id: "${{ steps.upload_tarballs.outputs.artifact-id }}",
    candidate_receipt_id: "${{ steps.upload_receipt.outputs.artifact-id }}",
  });
  expect(attestJobProblems(jobs.attest)).toEqual([]);
  expect(credentialJobProblems(text)).toEqual([]);
  expect(ATTEST_JOB.keys).toContain("outputs");
  // The allowlist is by JOB KEY: exactly publish and attest hold id-token.
  const withIdToken = Object.entries(jobs)
    .filter(([, job]) => job.permissions?.["id-token"] !== undefined)
    .map(([name]) => name)
    .sort();
  expect(withIdToken).toEqual(["attest", "publish"]);
  // The attest job runs no step and checks nothing out.
  for (const step of jobs.attest?.steps ?? []) {
    expect(step.run).toBeUndefined();
    expect(step.uses).toBeDefined();
    expect(step.uses).not.toMatch(/^actions\/checkout@/);
  }
  // The attest action is the SHA-pinned v4.2.2 that creates ONE attestation
  // for every tarball subject matched by subject-path.
  const attestStep = (jobs.attest?.steps ?? []).find(
    (step) => step.id === "attest",
  );
  expect(attestStep?.uses).toBe(
    "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8",
  );
  expect(attestStep?.with).toEqual({
    "subject-path": "candidate/tarballs/*.tgz",
  });
  // Review B1: the by-id download merges directly into `path`, so the
  // subject-path glob sees the eight .tgz files at candidate/tarballs/*.tgz
  // rather than inside a path/<artifact-name>/ subdirectory.
  const downloadStep = (jobs.attest?.steps ?? []).find((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  expect(downloadStep?.with).toEqual({
    "artifact-ids": "${{ needs.pack.outputs.candidate_tarballs_id }}",
    path: "candidate/tarballs",
    "merge-multiple": true,
  });
});

test("OTSK-680: attest-receipt is secret-free, downloads by artifact id and re-uploads candidate-receipt", async () => {
  const { jobs } = await release();
  const job = jobs["attest-receipt"];
  expect(job).toBeDefined();
  expect(job?.if).toBe(BRANCH_GATE);
  expect(job?.needs).toEqual(["pack", "attest"]);
  expect(job?.permissions).toEqual({ contents: "read" });
  expect(job?.environment).toBeUndefined();
  expect(JSON.stringify(job)).not.toContain("secrets");
  expect(JSON.stringify(job)).not.toContain("id-token");
  const steps = job?.steps ?? [];
  // Checkout comes first and carries no persisted credential.
  expect(steps[0]?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
  expect(steps[0]?.with).toEqual({ "persist-credentials": false });
  // Every download takes the artifact by id, never by name.
  const downloads = steps.filter((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  expect(downloads.length).toBe(2);
  for (const download of downloads) {
    expect(download.with?.["artifact-ids"]).toBeDefined();
    expect(download.with?.name).toBeUndefined();
    // Review B1: both by-id downloads merge directly into `path`.
    expect(download.with?.["merge-multiple"]).toBe(true);
  }
  expect(downloads.map((step) => step.with?.["artifact-ids"])).toEqual([
    "${{ needs.pack.outputs.candidate_tarballs_id }}",
    "${{ needs.pack.outputs.candidate_receipt_id }}",
  ]);
  expect(downloads.map((step) => step.with?.path)).toEqual([
    "candidate/tarballs",
    "candidate-receipt",
  ]);
  // The run step attaches the attestation output of the attest job.
  const writeStep = steps.find((step) =>
    step.run?.includes("scripts/candidate-receipt.mjs"),
  );
  expect(writeStep).toBeDefined();
  expect(writeStep?.env).toEqual({
    ATTESTATION_ID: "${{ needs.attest.outputs.attestation_id }}",
  });
  expect(writeStep?.run).toContain(
    "--receipt candidate-receipt/candidate-receipt.json",
  );
  expect(writeStep?.run).toContain('--attestation-id "$ATTESTATION_ID"');
  expect(writeStep?.run).toContain("--out candidate-receipt.json");
  // The receipt is re-uploaded under the same name, replacing the pack job's
  // pre-attestation copy, with the contract's 90-day retention.
  const upload = steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  expect(upload?.with).toEqual({
    name: "candidate-receipt",
    path: "candidate-receipt.json",
    "if-no-files-found": "error",
    overwrite: true,
    "retention-days": 90,
  });
});

// --- the receipt and Core's key shape --------------------------------------

const SHA = "d".repeat(40);
const ENV: Record<string, string> = {
  GITHUB_SHA: SHA,
  GITHUB_REF: "refs/heads/release/1.0.0",
  GITHUB_RUN_ID: "1234567",
  GITHUB_RUN_ATTEMPT: "1",
  RC: "1",
  GITHUB_REPOSITORY: "opum-ai/opum-tasks",
  GITHUB_WORKFLOW_REF:
    "opum-ai/opum-tasks/.github/workflows/release.yml@refs/heads/release/1.0.0",
};
const VERSION = "1.0.0";
const ATTESTATION = "83984133";

const tarballName = (name: string, version: string) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
const ROWS = CANDIDATE_NAMES.map((name) => ({
  name,
  filename: tarballName(name, VERSION),
}));

const octal = (value: number, width: number): string =>
  value.toString(8).padStart(width, "0");

function headerFor(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  Buffer.from(name, "utf8").copy(header, 0, 0, Math.min(100, name.length));
  header.write(`${octal(0o644, 7)}\0`, 100, "binary");
  header.write(`${octal(0, 7)}\0`, 108, "binary");
  header.write(`${octal(0, 7)}\0`, 116, "binary");
  header.write(`${octal(size, 11)}\0`, 124, "binary");
  header.write(`${octal(0, 11)}\0`, 136, "binary");
  header.write("        ", 148, "binary");
  header[156] = "0".charCodeAt(0);
  header.write("ustar\0", 257, "binary");
  header.write("00", 263, "binary");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${octal(sum, 6)}\0 `, 148, "binary");
  return header;
}

function tarEntry(name: string, body: string): Buffer {
  const bytes = Buffer.from(body, "utf8");
  const padded = Buffer.alloc(Math.ceil(bytes.length / 512) * 512);
  bytes.copy(padded);
  return Buffer.concat([headerFor(name, bytes.length), padded]);
}

const packed = (name: string, version: string) =>
  gzipSync(
    Buffer.concat([
      tarEntry(
        "package/package.json",
        `${JSON.stringify({ name, version })}\n`,
      ),
      Buffer.alloc(1024),
    ]),
  );

async function bundleFixture({ withBuilderDigests = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "otsk680-"));
  const bundle = join(root, "candidate");
  await mkdir(join(bundle, "tarballs"), { recursive: true });
  await mkdir(join(bundle, "evidence"), { recursive: true });
  await writeFile(
    join(bundle, "evidence", "package-metadata.json"),
    JSON.stringify({
      sourceCommit: SHA,
      version: VERSION,
      artifactProvenance: "committed",
      packages: PLATFORM_NAMES.map((name) => ({
        name,
        tarball: tarballName(name, VERSION),
      })),
      launcher: {
        name: LAUNCHER_NAME,
        stagedVersion: VERSION,
        stagedTarball: tarballName(LAUNCHER_NAME, VERSION),
      },
      alias: {
        name: ALIAS_NAME,
        stagedVersion: VERSION,
        stagedTarball: tarballName(ALIAS_NAME, VERSION),
      },
    }),
  );
  const digests: string[] = [];
  for (const row of ROWS) {
    const bytes = packed(row.name, VERSION);
    await writeFile(join(bundle, "tarballs", row.filename), bytes);
    digests.push(
      `${createHash("sha256").update(bytes).digest("hex")}  ${row.filename}`,
    );
  }
  // The stored candidate-tarballs artifact carries only *.tgz; the builder's
  // full tree also carries sha256.txt. verifyReceipt accepts both shapes.
  if (withBuilderDigests)
    await writeFile(
      join(bundle, "tarballs", "sha256.txt"),
      `${digests.join("\n")}\n`,
    );
  return { root, bundle };
}

test("OTSK-680: attachAttestation writes Core's key shape on every row and verifyReceipt accepts it", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    // Positive control: a pre-attestation receipt is a valid shape (the pack
    // job writes one before the attest job runs) and carries no attestation_id.
    await expect(verifyReceipt({ bundle, receipt })).resolves.toBeDefined();
    expect(receipt.tarballs.every((row) => !("attestation_id" in row))).toBe(
      true,
    );

    // The follow-on job downloads the candidate-tarballs artifact, which
    // carries only *.tgz (no builder sha256.txt): attachAttestation verifies
    // the receipt in that stored-artifact shape too.
    await rm(join(bundle, "tarballs", "sha256.txt"));

    const attested = await attachAttestation({
      bundle,
      receipt,
      attestationId: ATTESTATION,
    });
    expect(attested.tarballs).toHaveLength(ROWS.length);
    for (const row of attested.tarballs) {
      expect(Object.keys(row)).toEqual([
        "name",
        "version",
        "filename",
        "integrity",
        "attestation_id",
      ]);
      expect(row.attestation_id).toBe(ATTESTATION);
      expect(row.integrity).toStartWith("sha512-");
    }
    await expect(
      verifyReceipt({ bundle, receipt: attested }),
    ).resolves.toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OTSK-680: attachAttestation refuses a malformed attestation id", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    for (const bad of [
      "",
      "has space",
      "semi;colon",
      "slash/inside",
      "x".repeat(201),
      83984133 as unknown as string,
      undefined as unknown as string,
    ]) {
      await expect(
        attachAttestation({ bundle, receipt, attestationId: bad }),
      ).rejects.toThrow(/not a GitHub attestation id/);
    }
    // Core's pattern accepts its own numeric id and a dashed/colon form.
    for (const good of [ATTESTATION, "att-1:2_3.4"]) {
      expect(ATTESTATION_ID.test(good)).toBe(true);
      await expect(
        attachAttestation({ bundle, receipt, attestationId: good }),
      ).resolves.toBeDefined();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OTSK-680: attachAttestation refuses a receipt whose bytes do not match the tarballs", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    // The same manifest with different member bytes: the only disagreement is
    // the integrity, and it must refuse BEFORE the id is attached.
    const target = ROWS[0]!;
    await writeFile(
      join(bundle, "tarballs", target.filename),
      gzipSync(
        Buffer.concat([
          tarEntry(
            "package/package.json",
            `${JSON.stringify({ name: target.name, version: VERSION })}\n`,
          ),
          tarEntry("package/index.js", "different bytes\n"),
          Buffer.alloc(1024),
        ]),
      ),
    );
    await expect(
      attachAttestation({ bundle, receipt, attestationId: ATTESTATION }),
    ).rejects.toThrow(/receipt says sha512-/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OTSK-680: verifyReceipt refuses a partial or malformed attestation_id", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    const attested = await attachAttestation({
      bundle,
      receipt,
      attestationId: ATTESTATION,
    });
    // One row missing the id: every row carries it or none does.
    const partial = JSON.parse(JSON.stringify(attested));
    delete partial.tarballs[3].attestation_id;
    await expect(verifyReceipt({ bundle, receipt: partial })).rejects.toThrow(
      /every row carries it or none does/,
    );
    // A malformed id on one row.
    const malformed = JSON.parse(JSON.stringify(attested));
    malformed.tarballs[0].attestation_id = "not an id";
    await expect(verifyReceipt({ bundle, receipt: malformed })).rejects.toThrow(
      /not a GitHub attestation id/,
    );
    // A row with an unexpected extra key is not Core's key shape.
    const extra = JSON.parse(JSON.stringify(attested));
    extra.tarballs[0].attestation_url = "https://example.invalid";
    await expect(verifyReceipt({ bundle, receipt: extra })).rejects.toThrow(
      /carries row keys/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OTSK-680 CLI: --receipt/--attestation-id attaches the id; a malformed id or altered tarball refuses with exit 2", async () => {
  const node = Bun.which("node") ?? "node";
  const { root, bundle } = await bundleFixture();
  try {
    const generated = spawnSync(
      node,
      [
        RECEIPT_SCRIPT,
        "--bundle",
        bundle,
        "--out",
        join(root, "candidate-receipt.json"),
        "--rc",
        "1",
      ],
      { encoding: "utf8", env: { ...process.env, ...ENV } },
    );
    expect(generated.status, generated.stderr).toBe(0);
    const input = join(root, "candidate-receipt.json");

    const out = join(root, "attested.json");
    const ok = spawnSync(
      node,
      [
        RECEIPT_SCRIPT,
        "--bundle",
        bundle,
        "--receipt",
        input,
        "--attestation-id",
        ATTESTATION,
        "--out",
        out,
      ],
      { encoding: "utf8" },
    );
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("candidate receipt attested: 8 tarballs");
    expect(ok.stdout).toContain(`attestation ${ATTESTATION}`);
    const written = JSON.parse(await readFile(out, "utf8"));
    expect(
      written.tarballs.every(
        (row: { attestation_id?: string }) =>
          row.attestation_id === ATTESTATION,
      ),
    ).toBe(true);
    const verify = spawnSync(
      node,
      [RECEIPT_SCRIPT, "--bundle", bundle, "--verify", out],
      { encoding: "utf8" },
    );
    expect(verify.status, verify.stderr).toBe(0);

    // A malformed attestation id refuses with exit 2 and writes nothing.
    const badOut = join(root, "bad.json");
    const bad = spawnSync(
      node,
      [
        RECEIPT_SCRIPT,
        "--bundle",
        bundle,
        "--receipt",
        input,
        "--attestation-id",
        "not an id",
        "--out",
        badOut,
      ],
      { encoding: "utf8" },
    );
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("not a GitHub attestation id");
    expect(await Bun.file(badOut).exists()).toBe(false);

    // The flags go together: one alone is a usage error.
    const alone = spawnSync(
      node,
      [RECEIPT_SCRIPT, "--bundle", bundle, "--receipt", input, "--out", badOut],
      { encoding: "utf8" },
    );
    expect(alone.status).toBe(2);
    expect(alone.stderr).toContain("go together");

    // An altered tarball refuses before the id is attached.
    const target = ROWS[0]!;
    await writeFile(
      join(bundle, "tarballs", target.filename),
      gzipSync(
        Buffer.concat([
          tarEntry(
            "package/package.json",
            `${JSON.stringify({ name: target.name, version: VERSION })}\n`,
          ),
          tarEntry("package/index.js", "different bytes\n"),
          Buffer.alloc(1024),
        ]),
      ),
    );
    const tampered = spawnSync(
      node,
      [
        RECEIPT_SCRIPT,
        "--bundle",
        bundle,
        "--receipt",
        input,
        "--attestation-id",
        ATTESTATION,
        "--out",
        badOut,
      ],
      { encoding: "utf8" },
    );
    expect(tampered.status).toBe(2);
    expect(await Bun.file(badOut).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

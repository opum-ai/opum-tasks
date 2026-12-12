// The candidate receipt for the pack-only release mode (DEC-317 (a13) item 2).
//
// One candidate contract covers all three module repositories: a pack-only run
// is dispatched from a NAMED BRANCH REF with no tag, packs that commit's
// tarballs, and records what it packed in `candidate-receipt.json` beside the
// `candidate-tarballs` artifact. A later qualification binds the receipt, not
// the run: any re-pack is a new candidate at N+1 and voids the earlier one.
//
// The receipt records, for every tarball it names, an integrity of
// `sha512-<base64>` computed HERE from the bytes of the file that is uploaded.
// generateReceipt() writes the receipt and then re-reads it and re-hashes every
// file it names, so a digest that does not match its file refuses the run
// rather than shipping a receipt a consumer cannot trust. verifyReceipt() is
// the same check exposed for a separate workflow step.
//
//   node scripts/candidate-receipt.mjs --bundle candidate --out candidate-receipt.json
//   node scripts/candidate-receipt.mjs --bundle candidate --verify candidate-receipt.json

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const COMMIT_HEX = /^[0-9a-f]{40}$/;

export const RECEIPT_NAME = "candidate-receipt.json";
export const TARBALLS_ARTIFACT = "candidate-tarballs";
export const RECEIPT_ARTIFACT = "candidate-receipt";

function sha512Integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/**
 * The tarballs this bundle packs, with the name and version each carries.
 * `candidate/evidence/package-metadata.json` is the bundle builder's own
 * record (it is covered by the bundle's digest), so the receipt derives from
 * it rather than re-reading npm manifests.
 */
export function receiptTarballs(metadata) {
  const tarballs = [];
  const releaseVersion = metadata.version;
  if (
    typeof releaseVersion !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(releaseVersion)
  )
    throw new Error(
      `receipt: the bundle version ${JSON.stringify(releaseVersion)} is not a release version`,
    );
  const add = (name, version, filename) => {
    if (typeof name !== "string" || !name.startsWith("@opum-ai/"))
      throw new Error(
        `receipt: package name ${JSON.stringify(name)} is not @opum-ai/*`,
      );
    // DEC-317 (a13) Q1: every package in a qualifying candidate carries X.
    // An rc anywhere is a different artifact, not this candidate.
    if (version !== releaseVersion)
      throw new Error(
        `receipt: ${name} version ${JSON.stringify(version)} is not the release version ${releaseVersion}; a candidate carries X, never an rc`,
      );
    if (
      typeof filename !== "string" ||
      basename(filename) !== filename ||
      !filename.endsWith(".tgz")
    )
      throw new Error(
        `receipt: ${name} filename ${JSON.stringify(filename)} is not a tarball basename`,
      );
    tarballs.push({ name, version, filename });
  };
  add(
    metadata.launcher?.name,
    metadata.launcher?.stagedVersion,
    metadata.launcher?.stagedTarball,
  );
  add(
    metadata.alias?.name,
    metadata.alias?.stagedVersion,
    metadata.alias?.stagedTarball,
  );
  for (const row of metadata.packages ?? []) {
    add(row.name, metadata.version, row.tarball);
  }
  const filenames = tarballs.map((row) => row.filename);
  if (new Set(filenames).size !== filenames.length)
    throw new Error("receipt: a tarball filename appears twice");
  return tarballs;
}

async function integrityOf(bundle, filename) {
  return sha512Integrity(await readFile(join(bundle, "tarballs", filename)));
}

/**
 * Builds, writes and then verifies the receipt. `environment` is injectable so
 * a test does not read the real GITHUB_* variables.
 */
export async function generateReceipt({
  bundle,
  environment = process.env,
  write = true,
  rc,
} = {}) {
  const metadata = JSON.parse(
    await readFile(join(bundle, "evidence", "package-metadata.json"), "utf8"),
  );
  // DEC-317 (a13) item 2: N appears in the run AND the receipt. It is the
  // dispatch input, validated here and never a package version.
  const n = rc ?? environment.RC;
  if (typeof n !== "string" || !/^[1-9]\d*$/.test(n))
    throw new Error(
      `receipt: rc (N) must be a positive integer with no leading zero, got ${JSON.stringify(n)}`,
    );
  const sha = environment.GITHUB_SHA ?? "";
  if (!COMMIT_HEX.test(sha))
    throw new Error(
      `receipt: GITHUB_SHA is not a 40-hex commit id: ${JSON.stringify(sha)}`,
    );
  const ref = environment.GITHUB_REF ?? "";
  if (!ref.startsWith("refs/heads/"))
    throw new Error(
      `receipt: a pack-only candidate must come from a branch ref, got ${JSON.stringify(ref)}`,
    );
  const runId = environment.GITHUB_RUN_ID ?? "";
  const runAttempt = environment.GITHUB_RUN_ATTEMPT ?? "";
  if (!/^[1-9]\d*$/.test(runId))
    throw new Error(
      `receipt: GITHUB_RUN_ID is not a run id: ${JSON.stringify(runId)}`,
    );
  if (!/^[1-9]\d*$/.test(runAttempt))
    throw new Error(
      `receipt: GITHUB_RUN_ATTEMPT is not an attempt number: ${JSON.stringify(runAttempt)}`,
    );
  const repository = environment.GITHUB_REPOSITORY ?? "";
  if (!/^[^/]+\/[^/]+$/.test(repository))
    throw new Error(
      `receipt: GITHUB_REPOSITORY is not owner/name: ${JSON.stringify(repository)}`,
    );

  const tarballs = [];
  for (const row of receiptTarballs(metadata)) {
    tarballs.push({
      ...row,
      integrity: await integrityOf(bundle, row.filename),
    });
  }

  // Nothing may be uploaded that the receipt does not name: an extra tarball
  // in the artifact is a candidate a consumer could install without the
  // receipt binding it.
  const present = (await readdir(join(bundle, "tarballs")))
    .filter((name) => name.endsWith(".tgz"))
    .sort();
  const named = tarballs.map((row) => row.filename).sort();
  if (JSON.stringify(present) !== JSON.stringify(named))
    throw new Error(
      `receipt: candidate/tarballs holds ${JSON.stringify(present)} but the receipt names ${JSON.stringify(named)}`,
    );

  const receipt = {
    repository,
    workflow: workflowFile(environment),
    run_id: Number(runId),
    run_attempt: Number(runAttempt),
    ref,
    sha,
    rc: Number(n),
    tarballs,
  };
  if (write)
    await writeFile(
      join(bundle, "..", RECEIPT_NAME),
      `${JSON.stringify(receipt, null, 2)}\n`,
    );
  return receipt;
}

/**
 * The workflow FILE PATH, from GITHUB_WORKFLOW_REF
 * (`owner/repo/.github/workflows/<file>@ref`). DEC-317 (a13) item 2: the
 * contract value is the path, identical across the three modules — never
 * GITHUB_WORKFLOW, which is the display name ("Release"). A missing or
 * non-workflow value refuses rather than being defaulted.
 */
export function workflowFile(environment = process.env) {
  const reference = environment.GITHUB_WORKFLOW_REF ?? "";
  const repository = environment.GITHUB_REPOSITORY ?? "";
  // Anchored to THIS repository: a foreign owner, or a path with an extra
  // segment before .github, is a different workflow and refuses.
  const prefix = `${repository}/.github/workflows/`;
  if (!/^[^/]+\/[^/]+$/.test(repository) || !reference.startsWith(prefix))
    throw new Error(
      `receipt: GITHUB_WORKFLOW_REF ${JSON.stringify(reference)} does not name a workflow file in ${JSON.stringify(repository)}; the contract wants <owner>/<repo>/.github/workflows/<file>@<ref> (not GITHUB_WORKFLOW, the display name)`,
    );
  const file = reference.slice(prefix.length).split("@")[0];
  if (!/^[^/@]+\.ya?ml$/.test(file))
    throw new Error(
      `receipt: GITHUB_WORKFLOW_REF ${JSON.stringify(reference)} does not name a workflow file at ${prefix}<file>@<ref>`,
    );
  return `.github/workflows/${file}`;
}

/**
 * Re-reads a written receipt and re-hashes every file it names. A missing
 * file, a malformed integrity, or bytes that disagree all refuse.
 */
export async function verifyReceipt({ bundle, receipt }) {
  const problems = [];
  for (const row of receipt.tarballs ?? []) {
    if (
      typeof row.filename !== "string" ||
      basename(row.filename) !== row.filename
    )
      problems.push(
        `receipt names a path, not a tarball filename: ${JSON.stringify(row.filename)}`,
      );
    else if (!/^sha512-[A-Za-z0-9+/]+=*$/.test(row.integrity ?? ""))
      problems.push(
        `${row.filename}: integrity ${JSON.stringify(row.integrity)} is not sha512-<base64>`,
      );
    else {
      const actual = await integrityOf(bundle, row.filename);
      if (actual !== row.integrity)
        problems.push(
          `${row.filename}: receipt says ${row.integrity} but the file hashes to ${actual}`,
        );
    }
  }
  if ((receipt.tarballs ?? []).length === 0)
    problems.push("receipt names no tarballs, so it binds nothing");
  if (problems.length)
    throw new Error(
      `candidate receipt does not match the packed files:\n  ${problems.join("\n  ")}`,
    );
  return receipt;
}

async function main(argv) {
  const flag = (name) => {
    const index = argv.indexOf(name);
    if (index === -1) return undefined;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`${name} requires a value`);
    return value;
  };
  const bundle = resolve(flag("--bundle") ?? "candidate");
  const verify = flag("--verify");
  if (verify !== undefined) {
    const receipt = JSON.parse(await readFile(resolve(verify), "utf8"));
    await verifyReceipt({ bundle, receipt });
    console.log(
      `candidate receipt verified: ${receipt.tarballs.length} tarballs, ${receipt.repository}@${receipt.sha} (${receipt.ref})`,
    );
    return;
  }
  const out = resolve(flag("--out") ?? join(bundle, "..", RECEIPT_NAME));
  const receipt = await generateReceipt({
    bundle,
    write: false,
    rc: flag("--rc"),
  });
  await writeFile(out, `${JSON.stringify(receipt, null, 2)}\n`);
  // Re-read what was written, not the object in memory: the artifact is the
  // file, and a mismatch refuses the run.
  await verifyReceipt({
    bundle,
    receipt: JSON.parse(await readFile(out, "utf8")),
  });
  console.log(
    `candidate receipt written and verified: ${receipt.tarballs.length} tarballs, ${receipt.repository}@${receipt.sha} (${receipt.ref})`,
  );
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

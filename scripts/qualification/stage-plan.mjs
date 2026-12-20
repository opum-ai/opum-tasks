#!/usr/bin/env node
// DEC-331 (a7), OTSK-630: the stage PLAN, computed in a secret-free job so the
// credential job needs no repository code.
//
// release.yml's publish job used to run stage-decision.mjs and read
// package-metadata.json from a checkout, in the job that holds the stage token.
// Under B the credential job has no checkout, so everything that needs the
// repository runs here, in the `plan` job, and reaches the credential job only
// as the plan this prints: one JSON array of {spec, sha256, sha512}, in stage
// order (the six platforms, then the launcher).
//
// What stays out of here: `npm stage list` needs the stage token, so the
// "already staged" refusal runs inline in the credential job. This script does
// the half that needs none: the 0.0.0 stub must exist and the version must not
// already be live (stage-decision.mjs decideStage, with its staged-list half
// replaced by an empty list).
//
// Each tarball is hashed here and cross-checked against the PRODUCER's own
// tarballs/sha256.txt, which build-candidate-bundle.mjs wrote when it packed
// them. The credential job repeats both comparisons against the bytes it
// downloads itself, so a plan that disagrees with the producer is refused at
// both ends.
//
// OTSK-665 (DEC-317 (a13) Q2, (a17)): `--receipt <candidate-receipt.json>`
// selects the stored-candidate route. The plan is then EXACTLY the six
// platform specs at X, derived from the candidate receipt and the stored bytes
// in the bundle; the launcher X and alias X are never staged here (a17). The
// receipt's sha must be 40-hex, every row must be at X with no rc, the six
// platform rows must be present, and each bundle file's sha256 must match the
// producer's sha256.txt and its sha512 the row's integrity. Without
// `--receipt` the plan is the ordinary six platforms plus the launcher and
// every check above is unchanged (byte-identical output).
//
// Exit codes: 0 plan printed, 1 refuse, 2 usage.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { verifyReceipt } from "../candidate-receipt.mjs";
import { tarballName } from "./e2e-receipt.mjs";
import { REQUIRED_PLATFORMS } from "./native-execution-receipt.mjs";
import { decideStage } from "./stage-decision.mjs";

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RECEIPT_WORKFLOW = ".github/workflows/release.yml";
const RECEIPT_KEYS = [
  "repository",
  "workflow",
  "run_id",
  "run_attempt",
  "ref",
  "sha",
  "rc",
  "tarballs",
];

/** The staged specs in stage order: six platforms at `version`, then the launcher. */
export function stageSpecs(version, launcherVersion) {
  return [
    ...REQUIRED_PLATFORMS.map((platform) => ({
      name: `@opum-ai/tasks-${platform}`,
      version,
    })),
    { name: "@opum-ai/tasks", version: launcherVersion },
  ];
}

/** The stored-candidate plan's specs: the six platforms at X, never launcher or alias. */
export function receiptStageSpecs(version) {
  return REQUIRED_PLATFORMS.map((platform) => ({
    name: `@opum-ai/tasks-${platform}`,
    version,
  }));
}

const sha = (algorithm, bytes) =>
  createHash(algorithm).update(bytes).digest("hex");

/** Parse `<sha256>  <file>` lines into a Map(file -> sha256). */
export function parseSha256Lines(text) {
  const rows = new Map();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (!match)
      throw new Error(`unreadable sha256.txt line ${JSON.stringify(line)}`);
    rows.set(match[2], match[1]);
  }
  return rows;
}

/**
 * The plan. `decide` is true on a real stage: each spec then goes through
 * decideStage and an already-live one is dropped. On a dry run no registry is
 * read, as before.
 */
export async function buildPlan({
  bundleDir,
  version,
  launcherVersion,
  decide,
  decideStageFn = decideStage,
  log = (line) => console.error(line),
}) {
  const tarballs = join(bundleDir, "tarballs");
  const producer = parseSha256Lines(
    await readFile(join(tarballs, "sha256.txt"), "utf8"),
  );
  const plan = [];
  for (const { name, version: specVersion } of stageSpecs(
    version,
    launcherVersion,
  )) {
    const spec = `${name}@${specVersion}`;
    const file = tarballName(name, specVersion);
    const bytes = await readFile(join(tarballs, file));
    const sha256 = sha("sha256", bytes);
    if (producer.get(file) !== sha256)
      throw new Error(
        `${file}: the bundle's own sha256.txt says ${producer.get(file) ?? "nothing"} but the bytes hash to ${sha256}; refusing`,
      );
    if (decide) {
      const code = await decideStageFn({
        spec,
        log,
        listStages: async () => ({
          supported: true,
          entries: [],
          problem: null,
        }),
      });
      if (code === 3) {
        log(`${spec} is already live; leaving it out of the plan`);
        continue;
      }
      if (code !== 0) throw new Error(`${spec}: stage decision exited ${code}`);
    }
    plan.push({ spec, sha256, sha512: sha("sha512", bytes) });
  }
  return plan;
}

/**
 * The stored-candidate plan (OTSK-665): the six platforms at X, derived from
 * the candidate receipt and the stored bundle bytes. Refuses anything that is
 * not exactly this candidate: a sha that is not 40-hex, a row not at X, any
 * rc, a missing platform row, a bundle byte that disagrees with sha256.txt or
 * with the receipt's sha512, or a bundle the strict receipt verifier refuses.
 */
export async function buildReceiptPlan({
  bundleDir,
  version,
  launcherVersion,
  receiptPath,
  decide,
  decideStageFn = decideStage,
  log = (line) => console.error(line),
}) {
  if (typeof version !== "string" || !VERSION.test(version))
    throw new Error(
      `the release version ${JSON.stringify(version)} is not X.Y.Z (a candidate carries X, never an rc); refusing`,
    );
  if (launcherVersion !== undefined && launcherVersion !== version)
    throw new Error(
      `the launcher version ${JSON.stringify(launcherVersion)} is not the candidate's ${version} (a candidate carries X, never an rc); refusing`,
    );
  let receipt;
  try {
    receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  } catch (error) {
    throw new Error(
      `the candidate receipt ${JSON.stringify(receiptPath)} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt))
    throw new Error("the candidate receipt is not an object; refusing");
  if (Object.keys(receipt).sort().join() !== RECEIPT_KEYS.slice().sort().join())
    throw new Error(
      `the candidate receipt keys [${Object.keys(receipt)}] are not exactly [${RECEIPT_KEYS}]; refusing`,
    );
  if (!REPOSITORY.test(String(receipt.repository ?? "")))
    throw new Error(
      `the candidate receipt repository ${JSON.stringify(receipt.repository)} is not owner/name; refusing`,
    );
  if (receipt.workflow !== RECEIPT_WORKFLOW)
    throw new Error(
      `the candidate receipt workflow is ${JSON.stringify(receipt.workflow)}, not ${RECEIPT_WORKFLOW}; refusing`,
    );
  if (!Number.isSafeInteger(receipt.run_id) || receipt.run_id < 1)
    throw new Error(
      `the candidate receipt run_id ${JSON.stringify(receipt.run_id)} is not a positive integer; refusing`,
    );
  if (!Number.isSafeInteger(receipt.run_attempt) || receipt.run_attempt < 1)
    throw new Error(
      `the candidate receipt run_attempt ${JSON.stringify(receipt.run_attempt)} is not a positive integer; refusing`,
    );
  if (typeof receipt.ref !== "string" || !receipt.ref.startsWith("refs/heads/"))
    throw new Error(
      `the candidate receipt ref ${JSON.stringify(receipt.ref)} is not a branch ref; refusing`,
    );
  if (!SHA.test(String(receipt.sha ?? "")))
    throw new Error(
      `the candidate receipt sha ${JSON.stringify(receipt.sha)} is not 40 lowercase hex characters; refusing`,
    );
  if (!Number.isSafeInteger(receipt.rc) || receipt.rc < 1)
    throw new Error(
      `the candidate receipt rc ${JSON.stringify(receipt.rc)} is not a positive integer (the candidate label N); refusing`,
    );
  if (!Array.isArray(receipt.tarballs))
    throw new Error(
      "the candidate receipt carries no tarballs array; refusing",
    );
  const rows = receipt.tarballs;
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row))
      throw new Error(
        "the candidate receipt carries a tarball entry that is not an object; refusing",
      );
    if (row.version !== version)
      throw new Error(
        `${row.filename ?? row.name}: the receipt row version ${JSON.stringify(row.version)} is not the candidate version ${JSON.stringify(version)}; an rc never reaches a package`,
      );
  }
  for (const { name } of receiptStageSpecs(version))
    if (!rows.some((row) => row.name === name))
      throw new Error(
        `the candidate receipt binds no row for ${name}; refusing`,
      );
  // The strict consumer-side check (scripts/candidate-receipt.mjs): exact eight
  // names, row key shapes, manifests inside the bytes, and sha512 integrities.
  await verifyReceipt({ bundle: bundleDir, receipt });
  const tarballs = join(bundleDir, "tarballs");
  const producer = parseSha256Lines(
    await readFile(join(tarballs, "sha256.txt"), "utf8"),
  );
  const filenames = rows.map((row) => row.filename).sort();
  for (const listed of producer.keys())
    if (!filenames.includes(listed))
      throw new Error(
        `sha256.txt lists ${listed}, which the receipt does not bind; refusing`,
      );
  const digests = new Map();
  for (const row of rows) {
    const bytes = await readFile(join(tarballs, row.filename));
    const sha256 = sha("sha256", bytes);
    const sha512 = sha("sha512", bytes);
    if (producer.get(row.filename) !== sha256)
      throw new Error(
        `${row.filename}: the bundle's own sha256.txt says ${producer.get(row.filename) ?? "nothing"} but the bytes hash to ${sha256}; refusing`,
      );
    const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`;
    if (integrity !== row.integrity)
      throw new Error(
        `${row.filename}: the bytes hash to ${integrity}, not the receipt's ${row.integrity}; refusing`,
      );
    digests.set(row.filename, { sha256, sha512 });
  }
  const plan = [];
  for (const { name } of receiptStageSpecs(version)) {
    const spec = `${name}@${version}`;
    const file = tarballName(name, version);
    const entry = digests.get(file);
    if (entry === undefined)
      throw new Error(`${spec}: the receipt has no ${file} row; refusing`);
    if (decide) {
      const code = await decideStageFn({
        spec,
        log,
        listStages: async () => ({
          supported: true,
          entries: [],
          problem: null,
        }),
      });
      if (code === 3) {
        log(`${spec} is already live; leaving it out of the plan`);
        continue;
      }
      if (code !== 0) throw new Error(`${spec}: stage decision exited ${code}`);
    }
    plan.push({ spec, sha256: entry.sha256, sha512: entry.sha512 });
  }
  return plan;
}

async function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  const bundleDir = flag("--bundle");
  const version = flag("--version");
  const launcherVersion = flag("--launcher");
  const mode = flag("--mode");
  const receiptPath = flag("--receipt");
  if (
    !bundleDir ||
    !version ||
    !launcherVersion ||
    !["decide", "dry"].includes(mode ?? "") ||
    (argv.includes("--receipt") && !receiptPath)
  ) {
    console.error(
      "usage: stage-plan.mjs --bundle <dir> --version <v> --launcher <v> --mode decide|dry [--receipt <candidate-receipt.json>]",
    );
    return 2;
  }
  try {
    const plan =
      receiptPath === undefined
        ? await buildPlan({
            bundleDir,
            version,
            launcherVersion,
            decide: mode === "decide",
          })
        : await buildReceiptPlan({
            bundleDir,
            version,
            launcherVersion,
            receiptPath,
            decide: mode === "decide",
          });
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return 0;
  } catch (thrown) {
    console.error(
      `::error::${thrown instanceof Error ? thrown.message : String(thrown)}`,
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

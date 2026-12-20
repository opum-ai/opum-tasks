#!/usr/bin/env node
// OTSK-665 (DEC-317 (a13) Q2, (a17), a44): materialize the verified STORED
// candidate as the bundle the credential-free plan, the credential job and the
// record job read. Nothing here packs or rewrites a tarball: the eight stored
// archives are copied byte for byte from the directory scripts/verify-candidate.mjs
// already verified, and every digest is recomputed from those bytes.
//
// The layout is build-candidate-bundle.mjs's:
//   tarballs/   the eight stored .tgz plus sha256.txt (`<sha256>  <filename>`)
//   evidence/   tarball-members.json (the producer's expected member list, keyed
//               by filename) and package-metadata.json (candidate mode: every
//               package at X, launcher.stagedVersion === alias.stagedVersion === X)
//   final/      byte-identical copies of the launcher X and alias X tarballs,
//               which release-promote publishes to latest after approval
//
// Under (a17) only the six platform packages are staged under
// release-candidate; the launcher X and alias X are carried in the bundle.
//
// Exit codes: 0 materialized, 1 refuse, 2 usage.
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { REQUIRED_PLATFORMS } from "../build-candidate-bundle.mjs";
import {
  ALIAS_NAME,
  LAUNCHER_NAME,
  readPackedEntries,
} from "../candidate-receipt.mjs";
import {
  candidateStagingProblems,
  expectedTarballs,
} from "../verify-candidate.mjs";

/** build-candidate-bundle.mjs's candidate-mode equivalence note, verbatim. */
export const CANDIDATE_EQUIVALENCE_NOTE =
  "the staged and final archives carry the same version (candidate mode)";

const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

const sha512Integrity = (bytes) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

const str = (value) => (typeof value === "string" ? value : "");

/**
 * Read the verified tarballs and the candidate receipt, check them against each
 * other with verify-candidate's own predicate, and write the bundle under
 * `out`. Returns the rows and metadata it wrote.
 */
export function stageCandidateBundle({
  tarballsDir,
  receiptPath,
  version,
  out,
}) {
  if (!VERSION.test(str(version)))
    throw new Error(
      `the release version ${JSON.stringify(version)} is not X.Y.Z (a candidate carries X, never an rc)`,
    );
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (error) {
    throw new Error(
      `the candidate receipt ${JSON.stringify(receiptPath)} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const problems = candidateStagingProblems(receipt, {
    dir: tarballsDir,
    repository: receipt?.repository,
    runId: String(receipt?.run_id),
    sha: receipt?.sha,
    version,
  });
  if (problems.length)
    throw new Error(
      `the stored candidate cannot be materialized:\n  ${problems.join("\n  ")}`,
    );

  const entries = expectedTarballs(version);
  const rowsByFilename = new Map(
    receipt.tarballs.map((row) => [row.filename, row]),
  );
  const rows = entries.map((entry) => {
    const bytes = readFileSync(join(tarballsDir, entry.filename));
    const sha256 = sha256Hex(bytes);
    const integrity = sha512Integrity(bytes);
    const row = rowsByFilename.get(entry.filename);
    if (row === undefined || row.integrity !== integrity)
      throw new Error(
        `${entry.filename}: the bytes hash to ${integrity}, not the receipt's ${row?.integrity ?? "nothing"}; refusing`,
      );
    const members = readPackedEntries(bytes, entry.filename)
      .entries.map((member) => member.name)
      .sort();
    if (members.length === 0)
      throw new Error(`${entry.filename} lists no members; refusing`);
    return { ...entry, sha256, integrity, members };
  });

  const launcher = rows.find((row) => row.name === LAUNCHER_NAME);
  const alias = rows.find((row) => row.name === ALIAS_NAME);
  if (launcher === undefined || alias === undefined)
    throw new Error(
      `the candidate does not carry both the ${LAUNCHER_NAME} launcher and the ${ALIAS_NAME} alias; refusing`,
    );
  const packages = REQUIRED_PLATFORMS.map((platform) => {
    const row = rows.find(
      (entry) => entry.name === `@opum-ai/tasks-${platform}`,
    );
    if (row === undefined)
      throw new Error(
        `the candidate does not carry @opum-ai/tasks-${platform}`,
      );
    return { name: row.name, tarball: row.filename };
  });

  const outAbs = resolve(out);
  const tarballsAbs = resolve(tarballsDir);
  const receiptAbs = resolve(receiptPath);
  if (
    outAbs === tarballsAbs ||
    tarballsAbs.startsWith(`${outAbs}${sep}`) ||
    receiptAbs.startsWith(`${outAbs}${sep}`) ||
    outAbs === sep
  )
    throw new Error(
      `refusing to materialize the candidate into ${outAbs}: it is or contains the verified inputs`,
    );
  rmSync(outAbs, { recursive: true, force: true });
  mkdirSync(join(outAbs, "tarballs"), { recursive: true });
  mkdirSync(join(outAbs, "evidence"), { recursive: true });
  mkdirSync(join(outAbs, "final"), { recursive: true });

  for (const row of rows)
    copyFileSync(
      join(tarballsDir, row.filename),
      join(outAbs, "tarballs", row.filename),
    );
  writeFileSync(
    join(outAbs, "tarballs", "sha256.txt"),
    `${rows.map((row) => `${row.sha256}  ${row.filename}`).join("\n")}\n`,
  );
  writeFileSync(
    join(outAbs, "evidence", "tarball-members.json"),
    `${JSON.stringify(
      Object.fromEntries(rows.map((row) => [row.filename, row.members])),
      null,
      2,
    )}\n`,
  );

  // The never-staged final copies: candidate mode packs one archive at X per
  // package, so the launcher and alias in final/ are byte-identical copies of
  // the stored ones. Never re-pack or rewrite them.
  copyFileSync(
    join(tarballsDir, launcher.filename),
    join(outAbs, "final", launcher.filename),
  );
  copyFileSync(
    join(tarballsDir, alias.filename),
    join(outAbs, "final", alias.filename),
  );
  writeFileSync(
    join(outAbs, "final", "sha256.txt"),
    `${launcher.sha256}  ${launcher.filename}\n${alias.sha256}  ${alias.filename}\n`,
  );

  const metadata = {
    sourceCommit: receipt.sha,
    version,
    // The pack-only mode packs the committed artifacts at the branch head, so
    // the provenance of these bytes is "committed" (build-candidate-bundle).
    artifactProvenance: "committed",
    packages,
    launcher: {
      name: LAUNCHER_NAME,
      stagedVersion: version,
      stagedTarball: launcher.filename,
      finalVersion: version,
      finalTarball: `final/${launcher.filename}`,
      finalSha256: launcher.sha256,
      equivalence: CANDIDATE_EQUIVALENCE_NOTE,
    },
    alias: {
      name: ALIAS_NAME,
      stagedVersion: version,
      stagedTarball: alias.filename,
      finalVersion: version,
      finalTarball: `final/${alias.filename}`,
      finalSha256: alias.sha256,
      equivalence: CANDIDATE_EQUIVALENCE_NOTE,
    },
  };
  writeFileSync(
    join(outAbs, "evidence", "package-metadata.json"),
    `${JSON.stringify(metadata, null, 2)}\n`,
  );

  return {
    version,
    sha: receipt.sha,
    rc: receipt.rc,
    rows: rows.map((row) => ({
      name: row.name,
      version: row.version,
      filename: row.filename,
      sha256: row.sha256,
      integrity: row.integrity,
      members: row.members,
    })),
    packages,
    launcher: metadata.launcher,
    alias: metadata.alias,
  };
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const required = ["tarballs", "receipt", "version", "out"];
  const known = new Set(required.map((name) => `--${name}`));
  const stray = argv.filter(
    (arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""),
  );
  if (stray.length || required.some((name) => !flag(name))) {
    console.error(
      "usage: stage-candidate-bundle.mjs --tarballs <dir> --receipt <file> --version <X> --out <dir>",
    );
    return 2;
  }
  try {
    const staged = stageCandidateBundle({
      tarballsDir: flag("tarballs"),
      receiptPath: flag("receipt"),
      version: flag("version"),
      out: flag("out"),
    });
    console.log(
      `staged stored candidate ${staged.version} at ${staged.sha.slice(0, 7)} into ${flag("out")}: ${staged.rows.length} tarballs (six platforms, launcher ${staged.version}, alias ${staged.version})`,
    );
    return 0;
  } catch (error) {
    console.error(
      `::error::${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  process.exitCode = main(process.argv.slice(2));

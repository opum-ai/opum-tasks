#!/usr/bin/env node
// OTSK-619, DEC-331 (a4)(ii). Moving the receipt read out of the job that
// holds id-token and the npm stage token means the gate that verified the
// candidate bundle and the publish job that stages from it are no longer the
// same job. "Same run" is not "same bytes the gate verified": an artifact can
// be replaced by a re-run of the qualification workflow, and a gate output can
// be stale, empty or garbled.
//
// So the gate records each artifact's id and GitHub's digest, and every later
// use re-fetches BY ID and refuses unless all three agree: the id the gate
// named, the digest GitHub records for that id, and the sha256 of the bytes
// actually downloaded.
//
// GitHub's artifact digest is the sha256 of the artifact zip, and the
// artifact API serves that same zip. Measured 2026-12-10 on opum-ai/opum-tasks
// artifact 16174783139 (quest-candidate-bundle): the `digest` field was
// sha256:21aac2f9eb3b452051ea8605fe89da9735c9093df4959cf5c7dd4d605dc94c6a
// and `shasum -a 256` of artifacts/16174783139/zip was the same value.
//
// Exit codes: 0 bound, 1 refuse, 2 usage.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** `sha256:<hex>` and `<hex>` are the same digest; anything else is empty. */
export function normalizeDigest(value) {
  return typeof value === "string"
    ? value
        .trim()
        .replace(/^sha256:/i, "")
        .toLowerCase()
    : "";
}

/**
 * Every reason the downloaded artifact is not the one the gate verified; an
 * empty array means the binding holds. Exported so the rule is testable
 * without a registry, an artifact or a token.
 */
export function artifactBindingProblems({
  expectedId,
  expectedDigest,
  artifactId,
  artifactDigest,
  downloadedDigest,
}) {
  const problems = [];
  const expected = normalizeDigest(expectedDigest);
  if (!expectedId)
    problems.push(
      "the gate recorded no artifact id; an unbound artifact is not the one the gate verified",
    );
  if (!expected)
    problems.push(
      "the gate recorded no artifact digest; an unbound artifact is not the one the gate verified",
    );
  if (!artifactId) problems.push("the artifact response carries no id");
  else if (expectedId && String(artifactId) !== String(expectedId))
    problems.push(
      `the artifact id ${artifactId} is not the gate's ${expectedId}`,
    );
  const recorded = normalizeDigest(artifactDigest);
  if (!recorded) problems.push("the artifact response records no digest");
  else if (expected && recorded !== expected)
    problems.push(
      `the artifact API records sha256:${recorded}, the gate verified sha256:${expected}`,
    );
  const downloaded = normalizeDigest(downloadedDigest);
  if (!downloaded) problems.push("the downloaded bytes were never hashed");
  else if (expected && downloaded !== expected)
    problems.push(
      `the downloaded bytes hash to sha256:${downloaded}, the gate verified sha256:${expected}`,
    );
  return problems;
}

const FLAGS = [
  "expected-id",
  "expected-digest",
  "artifact-id",
  "artifact-digest",
  "downloaded-digest",
];

function parse(argv) {
  const values = {};
  for (const flag of FLAGS) {
    const index = argv.indexOf(`--${flag}`);
    if (index === -1) return null;
    values[flag] = argv[index + 1];
    if (values[flag] === undefined) return null;
  }
  return values;
}

async function main(argv) {
  const values = parse(argv);
  if (!values) {
    console.error(
      `usage: require-artifact-binding.mjs ${FLAGS.map((flag) => `--${flag} <value>`).join(" ")}`,
    );
    return 2;
  }
  const problems = artifactBindingProblems({
    expectedId: values["expected-id"],
    expectedDigest: values["expected-digest"],
    artifactId: values["artifact-id"],
    artifactDigest: values["artifact-digest"],
    downloadedDigest: values["downloaded-digest"],
  });
  if (problems.length !== 0) {
    for (const problem of problems) console.error(`::error::${problem}`);
    return 1;
  }
  console.log(
    `artifact ${values["expected-id"]} is bound: the gate's digest, GitHub's record and the downloaded bytes all equal sha256:${normalizeDigest(values["expected-digest"])}`,
  );
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

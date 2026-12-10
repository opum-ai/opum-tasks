#!/usr/bin/env node
// DEC-331 G3: a release whose served version carries no provenance attestation
// fails. The check reads `dist.attestations` from the registry for every
// version the release just made live.
//
// A positive control is read IN THE SAME RUN. When the control has no
// attestations, the checker cannot see attestations at all -- an absent
// field, a changed output shape, a registry problem -- and a green result
// over the release is then unproven rather than good. Measured 2026-12-09:
// @opum-ai/lore@0.6.0 serves
// [{"url": ".../attestations/@opum-ai%2flore@0.6.0",
//   "provenance": {"predicateType": "https://slsa.dev/provenance/v1"}}]
//
// ODOC-664 (opum-ai/opum-doc#2319, #2321): on the DEC-331 route a signed SLSA
// attestation replaces the unsigned npm gitHead as the commit binding. So
// presence is no longer enough -- every required version's SLSA v1 statement
// must name the releasing repository and the PROVEN SHA. A required spec with
// attestations for some other source is REFUSED by name, never relabelled as
// a pass.
//
// DEC-331 (a5) (opum-ai/opum-doc#2331): for every one of the seven packages,
// the gate REFUSES all four of (1) no attestation, (2) a predicateType other
// than https://slsa.dev/provenance/v1, (3) a source repository other than the
// releasing one, and (4) a source commit other than the proven SHA.
//
// The registry document (the `url` above) carries one entry per predicate
// kind: the npm-publish attestation and the SLSA v1 provenance. Only the
// latter is selected, and exactly one such entry must be present. Measured
// 2026-12-10 on @opum-ai/lore@0.6.0:
//   attestations[] each {predicateType, bundle:{dsseEnvelope:{payload}}}
//   SLSA statement
//     predicate.buildDefinition.externalParameters.workflow =
//       {ref:"refs/tags/v0.6.0", repository:"https://github.com/opum-ai/lore-cli", ...}
//     predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit =
//       "59ba30e497f8e98aa6c6be022d9363fd718fb4ee"
//
// The DSSE envelope's SIGNATURE is deliberately out of scope here: this check
// binds the attested source, and signature verification is routed to
// opum-doc (see the OTSK-623 note). Do not add it to this script.
//
// `npm view` can print an error document on stdout with a nonzero exit, so
// the exit status is checked before the output is parsed, never the parse
// alone.
//
// Usage:
//   node scripts/qualification/require-attestations.mjs \
//     --source-repo <owner/name> --source-commit <40-hex sha> \
//     --control "@opum-ai/lore@0.6.0" --require "<name>@<version>" [--require ...]

import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { REGISTRY_PINS } from "./registry-visibility.mjs";

const execFile = promisify(execFileCallback);

const SLSA_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
// The registry attestation document is read only from this host and path. A
// `dist.attestations[].url` anywhere else is refused before it is fetched.
const ATTESTATION_URL_PREFIX =
  "https://registry.npmjs.org/-/npm/v1/attestations/";
// The release makes exactly seven packages live: one launcher plus six
// platforms. A G3 step that names fewer has dropped a package, so the CLI
// refuses a shorter list rather than checking a smaller release silently.
export const REQUIRED_PACKAGE_COUNT = 7;

// The positive control is a known-good artifact pinned to ITS OWN source.
// opum-ai/lore-cli published @opum-ai/lore@0.6.0 from commit 59ba30e; measured
// 2026-12-10 from
// https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2flore@0.6.0
// (opum-ai/opum-doc#2319). These are NOT the releaser's values: the control
// proves the checker can bind a source the current release does not share.
export const CONTROL_SPEC = "@opum-ai/lore@0.6.0";
export const CONTROL_SOURCE_REPO = "opum-ai/lore-cli";
export const CONTROL_SOURCE_COMMIT = "59ba30e497f8e98aa6c6be022d9363fd718fb4ee";

// A deliberately wrong commit for the negative control. Valid in shape so the
// mismatch cannot be explained by the shape guard, and the pinned control
// commit is 59ba30e..., so this can never equal it.
const NEGATIVE_CONTROL_COMMIT = "0".repeat(40);

const REPO_SLUG =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

const defaultView = async (args) => {
  // Pinned like every other registry call in this directory (QCLI-400).
  const { stdout } = await execFile("npm", [...REGISTRY_PINS, ...args]);
  return stdout;
};

const defaultFetchJson = async (url) => {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
};

function entriesOf(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    // A single entry is served as a bare {url, provenance} object by some npm
    // shapes; treat that as one entry, not as Object.values() of its fields.
    if (typeof parsed.url === "string") return [parsed];
    return Object.values(parsed);
  }
  return null;
}

async function readAttestations(spec, view) {
  let stdout;
  try {
    stdout = await view([
      "view",
      spec,
      "dist.attestations",
      "--json",
      "--silent",
    ]);
  } catch (thrown) {
    return {
      ok: false,
      problem: thrown instanceof Error ? thrown.message : String(thrown),
    };
  }
  if (!stdout || stdout.trim() === "")
    return {
      ok: false,
      problem: "the registry returned no dist.attestations field",
    };
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, problem: "dist.attestations was not JSON" };
  }
  const entries = entriesOf(parsed);
  const present = (entries ?? []).length > 0;
  return present
    ? { ok: true, entries }
    : { ok: false, problem: "dist.attestations is empty" };
}

/** The attestation-document URLs named by a `dist.attestations` read. */
function attestationUrls(entries) {
  const urls = [];
  for (const entry of entries ?? []) {
    if (entry && typeof entry === "object" && typeof entry.url === "string") {
      urls.push(entry.url);
    }
  }
  return urls;
}

/**
 * The AC 2 commit binding: given a fetched registry attestation document, pass
 * only when its single SLSA v1 statement names `expectedRepository` and its
 * one distinct `resolvedDependencies[].digest.gitCommit` is `expectedCommit`.
 *
 * Every key is tested for PRESENCE, never compared as `undefined === undefined`,
 * and both expected values are validated first so an empty comparand refuses.
 */
export function checkSlsaCommitBinding({
  document,
  expectedRepository,
  expectedCommit,
}) {
  if (
    typeof expectedRepository !== "string" ||
    !REPO_SLUG.test(expectedRepository)
  ) {
    return {
      ok: false,
      problem: `expected source repository ${JSON.stringify(expectedRepository)} is not a valid owner/name`,
    };
  }
  if (typeof expectedCommit !== "string" || !COMMIT_SHA.test(expectedCommit)) {
    return {
      ok: false,
      problem: `expected source commit ${JSON.stringify(expectedCommit)} is not 40 lowercase hex`,
    };
  }
  const expectedUrl = `https://github.com/${expectedRepository}`;

  const attestations = Array.isArray(document?.attestations)
    ? document.attestations
    : null;
  if (!attestations) {
    return {
      ok: false,
      problem: "the attestation document has no attestations array",
    };
  }
  const slsa = attestations.filter(
    (entry) => entry && entry.predicateType === SLSA_PREDICATE_TYPE,
  );
  if (slsa.length !== 1) {
    return {
      ok: false,
      problem: `expected exactly one ${SLSA_PREDICATE_TYPE} attestation, found ${slsa.length}`,
    };
  }
  const payload = slsa[0]?.bundle?.dsseEnvelope?.payload;
  if (typeof payload !== "string" || payload === "") {
    return {
      ok: false,
      problem: "the SLSA attestation carries no bundle.dsseEnvelope.payload",
    };
  }
  let statement;
  try {
    statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  } catch {
    return {
      ok: false,
      problem: "the DSSE payload is not base64-encoded JSON",
    };
  }

  // The label on the registry entry is not proof of what the statement says:
  // an entry tagged SLSA can wrap a statement of another type. Check the
  // decoded in-toto statement too, so a mislabelled entry cannot pass.
  if (statement?._type !== IN_TOTO_STATEMENT_TYPE) {
    return {
      ok: false,
      problem: `the decoded statement _type is ${JSON.stringify(statement?._type)}, not ${IN_TOTO_STATEMENT_TYPE}`,
    };
  }
  if (statement?.predicateType !== SLSA_PREDICATE_TYPE) {
    return {
      ok: false,
      problem: `the decoded statement predicateType is ${JSON.stringify(statement?.predicateType)}, not ${SLSA_PREDICATE_TYPE}`,
    };
  }

  const workflow =
    statement?.predicate?.buildDefinition?.externalParameters?.workflow;
  if (!workflow || typeof workflow !== "object") {
    return {
      ok: false,
      problem:
        "the SLSA statement has no predicate.buildDefinition.externalParameters.workflow",
    };
  }
  if (typeof workflow.repository !== "string" || workflow.repository === "") {
    return {
      ok: false,
      problem: "the SLSA statement names no workflow.repository",
    };
  }
  if (workflow.repository !== expectedUrl) {
    return {
      ok: false,
      problem: `the provenance source repository ${JSON.stringify(workflow.repository)} is not ${expectedUrl}`,
    };
  }

  const dependencies =
    statement?.predicate?.buildDefinition?.resolvedDependencies;
  if (!Array.isArray(dependencies) || dependencies.length === 0) {
    return {
      ok: false,
      problem: "the SLSA statement has no resolvedDependencies",
    };
  }
  const commits = new Set();
  for (const dependency of dependencies) {
    const commit = dependency?.digest?.gitCommit;
    if (typeof commit === "string" && commit !== "") commits.add(commit);
  }
  if (commits.size === 0) {
    return {
      ok: false,
      problem:
        "the SLSA statement's resolvedDependencies name no digest.gitCommit",
    };
  }
  if (commits.size !== 1) {
    return {
      ok: false,
      problem: `the SLSA statement names ${commits.size} distinct gitCommits, expected exactly one`,
    };
  }
  const [commit] = commits;
  if (commit !== expectedCommit) {
    return {
      ok: false,
      problem: `the provenance source commit ${commit} is not the expected ${expectedCommit}`,
    };
  }
  return { ok: true };
}

async function fetchAttestationDocument(spec, entries, fetchJson) {
  const urls = attestationUrls(entries);
  if (urls.length === 0) {
    return {
      ok: false,
      problem: `${spec} names no attestation url in dist.attestations`,
    };
  }
  const merged = [];
  for (const url of urls) {
    if (!url.startsWith(ATTESTATION_URL_PREFIX)) {
      return {
        ok: false,
        problem: `${spec} names an attestation url outside ${ATTESTATION_URL_PREFIX}: ${url}`,
      };
    }
    let document;
    try {
      document = await fetchJson(url);
    } catch (thrown) {
      return {
        ok: false,
        problem: `${spec}: could not fetch ${url} (${thrown instanceof Error ? thrown.message : String(thrown)})`,
      };
    }
    const list = entriesOf(document?.attestations) ?? [];
    merged.push(...list);
  }
  return { ok: true, document: { attestations: merged } };
}

/**
 * Bind one spec's fetched document against expected source values. Returns the
 * document so the same read can feed the positive and negative controls.
 */
async function bindSpec(
  spec,
  { entries, expectedRepository, expectedCommit, fetchJson, bindingCheck },
) {
  const fetched = await fetchAttestationDocument(spec, entries, fetchJson);
  if (!fetched.ok) return fetched;
  const verdict = bindingCheck({
    document: fetched.document,
    expectedRepository,
    expectedCommit,
  });
  return verdict.ok
    ? { ok: true, document: fetched.document }
    : { ok: false, problem: verdict.problem };
}

/**
 * Returns 0 only when every required version AND the control carry
 * attestations that bind to their expected source repository and commit; 1
 * when any required version, the positive control, or the negative control
 * fails; 2 on a usage error. Every path is injectable so the tests need no
 * registry.
 */
export async function checkAttestations({
  required,
  control,
  sourceRepo,
  sourceCommit,
  controlRepo = CONTROL_SOURCE_REPO,
  controlCommit = CONTROL_SOURCE_COMMIT,
  view = defaultView,
  fetchJson = defaultFetchJson,
  bindingCheck = checkSlsaCommitBinding,
  log = console.log,
  error = console.error,
}) {
  const requiredList = [...required];
  if (requiredList.length > 0 && (!sourceRepo || !sourceCommit)) {
    error(
      "usage: --source-repo <owner/name> and --source-commit <40-hex sha> are required with --require; the G3 commit binding must not silently skip",
    );
    return 2;
  }

  let failed = false;
  for (const spec of requiredList) {
    const result = await readAttestations(spec, view);
    if (!result.ok) {
      failed = true;
      error(
        `${spec} has no dist.attestations (${result.problem}); DEC-331 G3 fails a release whose served version carries no provenance attestation.`,
      );
      continue;
    }
    const bound = await bindSpec(spec, {
      entries: result.entries,
      expectedRepository: sourceRepo,
      expectedCommit: sourceCommit,
      fetchJson,
      bindingCheck,
    });
    if (bound.ok) {
      log(`${spec}: SLSA provenance binds ${sourceRepo}@${sourceCommit}`);
    } else {
      failed = true;
      error(
        `${spec} did not bind to ${sourceRepo}@${sourceCommit} (${bound.problem}); DEC-331 G3 refuses a release whose provenance names another source.`,
      );
    }
  }

  const controlResult = await readAttestations(control, view);
  if (!controlResult.ok) {
    error(
      `the positive control ${control} has no dist.attestations (${controlResult.problem}). The control is read in the same run so a checker that cannot see attestations fails rather than passing everything it cannot see.`,
    );
    return 1;
  }
  const controlBound = await bindSpec(control, {
    entries: controlResult.entries,
    expectedRepository: controlRepo,
    expectedCommit: controlCommit,
    fetchJson,
    bindingCheck,
  });
  if (!controlBound.ok) {
    error(
      `the positive control ${control} did not bind to its pinned ${controlRepo}@${controlCommit} (${controlBound.problem}). The control is judged against ITS OWN source, never the releaser's.`,
    );
    return 1;
  }

  // AC 4 negative control, in this same invocation: the REAL control document
  // with the right repository and a deliberately wrong commit must be refused.
  // If it passes, the checker cannot refuse a mismatch at all, so every green
  // result above is worthless.
  const negative = bindingCheck({
    document: controlBound.document,
    expectedRepository: controlRepo,
    expectedCommit: NEGATIVE_CONTROL_COMMIT,
  });
  if (negative.ok) {
    error(
      "the mismatched-commit negative control PASSED; the checker cannot refuse a commit mismatch, so the G3 commit binding is not proven. Refusing the run.",
    );
    return 1;
  }
  const negativeRepo = bindingCheck({
    document: controlBound.document,
    expectedRepository: `${controlRepo}-fork`,
    expectedCommit: controlCommit,
  });
  if (negativeRepo.ok) {
    error(
      "the mismatched-repository negative control PASSED; the checker cannot refuse a repository mismatch, so the G3 commit binding is not proven. Refusing the run.",
    );
    return 1;
  }

  log(
    `${control}: positive control passed and both negative controls were refused (${controlRepo}@${controlCommit})`,
  );
  return failed ? 1 : 0;
}

function usage() {
  console.error(
    "usage: require-attestations.mjs --source-repo <owner/name> --source-commit <40-hex sha> --control <name>@<version> --require <name>@<version> [--require ...]",
  );
}

async function main(argv) {
  const values = (flag) =>
    argv.reduce(
      (out, arg, index) =>
        arg === flag && argv[index + 1] ? [...out, argv[index + 1]] : out,
      [],
    );
  const required = values("--require");
  const control = values("--control")[0];
  const sourceRepo = values("--source-repo")[0];
  const sourceCommit = values("--source-commit")[0];
  if (required.length === 0 || !control) {
    usage();
    return 2;
  }
  if (!sourceRepo || !sourceCommit) {
    console.error(
      "::error::--source-repo and --source-commit are required with --require; refusing rather than skipping the G3 commit binding.",
    );
    usage();
    return 2;
  }
  if (required.length !== REQUIRED_PACKAGE_COUNT) {
    console.error(
      `::error::--require names ${required.length} packages; the release makes ${REQUIRED_PACKAGE_COUNT} live (1 launcher + 6 platforms). A shorter list has dropped a package, so this refuses rather than checking a smaller release.`,
    );
    usage();
    return 2;
  }
  return checkAttestations({ required, control, sourceRepo, sourceCommit });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

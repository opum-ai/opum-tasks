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
// B1 hardening: the package SET is pinned (exactly the launcher + six
// platforms at the release version/launcher), the attestation URL is parsed
// and the parsed href is what is fetched, and the statement SUBJECT must name
// the spec's purl with the served dist.integrity sha512.
//
// `npm view` can print an error document on stdout with a nonzero exit, so
// the exit status is checked before the output is parsed, never the parse
// alone.
//
// Usage:
//   node scripts/qualification/require-attestations.mjs \
//     --source-repo <owner/name> --source-commit <40-hex sha> \
//     --release-version <X.Y.Z> --launcher-version <X.Y.Z-rc.N> \
//     --control "@opum-ai/lore@0.6.0" --require "<name>@<version>" [--require ...]

import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { packageNames } from "./bundle-integrity.mjs";
import { REGISTRY_PINS } from "./registry-visibility.mjs";

const execFile = promisify(execFileCallback);

const SLSA_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
// The registry attestation document is read only from this host and path. A
// `dist.attestations[].url` anywhere else is refused before it is fetched. The
// URL is parsed rather than prefix-matched, so `registry.npmjs.org.evil` and a
// `registry.npmjs.org@evil` userinfo form cannot slip through.
const NPM_REGISTRY_HOST = "registry.npmjs.org";
const ATTESTATION_PATH_PREFIX = "/-/npm/v1/attestations/";
// The release makes exactly seven packages live: one launcher plus six
// platforms. A G3 step that names fewer has dropped a package, so the CLI
// refuses a shorter list rather than checking a smaller release silently.
export const REQUIRED_PACKAGE_COUNT = 7;

// OTSK-614 RULING 4: the promoted (final) set. Once promotion has moved
// `latest`, all EIGHT packages are live at X -- the launcher, the alias and
// the six platforms, every one at the release version.
export const PROMOTED_PACKAGE_COUNT = 8;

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

export async function fetchRegistryJson(url) {
  // `redirect: "error"` is load-bearing: a registry URL that redirects must
  // fail the read rather than follow to a host this check never validated.
  const response = await fetch(url, { redirect: "error" });
  if (!response.ok)
    throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}
const defaultFetchJson = fetchRegistryJson;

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
 * The expected purl for a spec, matching the measured lore@0.6.0 statement:
 * `pkg:npm/%40opum-ai/lore@0.6.0` (the scope's `@` is percent-encoded).
 */
export function purlForSpec(spec) {
  const at = typeof spec === "string" ? spec.lastIndexOf("@") : -1;
  if (at <= 0) return null;
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (version === "") return null;
  return name.startsWith("@")
    ? `pkg:npm/%40${name.slice(1)}@${version}`
    : `pkg:npm/${name}@${version}`;
}

/** `sha512-<base64>` (npm's dist.integrity) as 128 lowercase hex characters.
 * Exactly one sha512 token is accepted; zero, or more than one, refuses. */
function sriToHex(sri) {
  if (typeof sri !== "string") return null;
  const tokens = sri.trim().split(/\s+/).filter(Boolean);
  const sha512 = tokens.filter((token) => token.startsWith("sha512-"));
  if (sha512.length !== 1) return null;
  const hex = Buffer.from(sha512[0].slice("sha512-".length), "base64").toString(
    "hex",
  );
  return /^[0-9a-f]{128}$/.test(hex) ? hex : null;
}

/** Validate a `dist.attestations[].url` before it is fetched. Returns the
 * parsed `href`, so the bytes fetched are the bytes validated. */
function checkAttestationUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, problem: `is not a URL: ${JSON.stringify(url)}` };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, problem: `protocol ${parsed.protocol} is not https` };
  }
  if (parsed.host !== NPM_REGISTRY_HOST) {
    return {
      ok: false,
      problem: `host ${JSON.stringify(parsed.host)} is not ${NPM_REGISTRY_HOST}`,
    };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, problem: "carries userinfo" };
  }
  if (!parsed.pathname.startsWith(ATTESTATION_PATH_PREFIX)) {
    return {
      ok: false,
      problem: `path ${JSON.stringify(parsed.pathname)} is not under ${ATTESTATION_PATH_PREFIX}`,
    };
  }
  return { ok: true, href: parsed.href };
}

/** Read the served `dist.integrity` for a spec via the injectable view.
 * An exact spec prints ONE SRI string; a JSON array/object refuses. */
async function readIntegrity(spec, view) {
  let stdout;
  try {
    stdout = await view(["view", spec, "dist.integrity", "--silent"]);
  } catch (thrown) {
    return {
      ok: false,
      problem: thrown instanceof Error ? thrown.message : String(thrown),
    };
  }
  if (!stdout || stdout.trim() === "") {
    return { ok: false, problem: "the registry returned no dist.integrity" };
  }
  const value = stdout.trim();
  if (value.startsWith("[") || value.startsWith("{")) {
    return {
      ok: false,
      problem:
        "dist.integrity was a JSON array/object; expected one SRI string",
    };
  }
  const hex = sriToHex(value);
  if (!hex) {
    return {
      ok: false,
      problem: "dist.integrity is not exactly one valid sha512 SRI string",
    };
  }
  return { ok: true, sri: value, hex };
}

/**
 * The seven specs a release makes live, in bundle order: the launcher at the
 * staging launcher version, then the six platforms at the release version.
 * Returns null when either version is missing, so the CLI refuses rather than
 * comparing against a half-built set.
 */
export function expectedRequiredSpecs({ version, launcherVersion }) {
  // The release version is a plain X.Y.Z; the launcher is exactly
  // <version>-rc.N with N a positive integer. Anything else refuses rather
  // than building a set from a value the release could not have made live.
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    return null;
  }
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const launcherShape = new RegExp(`^${escaped}-rc\\.[1-9][0-9]*$`);
  if (
    typeof launcherVersion !== "string" ||
    !launcherShape.test(launcherVersion)
  ) {
    return null;
  }
  return packageNames({ includeAlias: false }).map(
    (name, index) => `${name}@${index === 0 ? launcherVersion : version}`,
  );
}

/**
 * OTSK-614 RULING 4: the eight specs a promoted (final) release serves at X
 * -- the launcher, the alias and the six platform packages, all at the
 * release version. Returns null unless `version` is a plain X.Y.Z.
 */
export function expectedPromotedSpecs({ version }) {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    return null;
  }
  return packageNames({ includeAlias: true }).map(
    (name) => `${name}@${version}`,
  );
}

/**
 * Problems with the CLI's required spec list against the release's own set:
 * wrong count, a duplicate, a missing package, an extra package, or a wrong
 * version. Only called when the CLI has supplied the expected set, so a
 * focused library/test call is not forced to name the whole release.
 */
export function releaseSpecProblems(
  required,
  expectedSpecs,
  composition = "1 launcher + 6 platforms",
) {
  const problems = [];
  const expected = [...new Set(expectedSpecs)];
  if (required.length !== expected.length) {
    problems.push(
      `--require names ${required.length} packages; the release makes ${expected.length} live (${composition})`,
    );
  }
  if (new Set(required).size !== required.length) {
    problems.push("--require repeats a package");
  }
  const missing = expected.filter((spec) => !required.includes(spec));
  const extra = required.filter((spec) => !expected.includes(spec));
  if (missing.length)
    problems.push(`--require is missing ${missing.join(", ")}`);
  if (extra.length) {
    problems.push(
      `--require names ${extra.join(", ")} which the release does not make live`,
    );
  }
  return problems;
}

/**
 * The AC 2 commit binding: given a fetched registry attestation document, pass
 * only when its single SLSA v1 statement names `expectedRepository` and its
 * one distinct `resolvedDependencies[].digest.gitCommit` is `expectedCommit`,
 * and its subject names `spec`'s purl with the served `dist.integrity` digest.
 *
 * Every key is tested for PRESENCE, never compared as `undefined === undefined`,
 * and both expected values are validated first so an empty comparand refuses.
 */
export function checkSlsaCommitBinding({
  document,
  expectedRepository,
  expectedCommit,
  spec,
  expectedIntegrity,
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

  // The statement's SUBJECT ties the provenance to the exact tarball the
  // registry serves, not only to the source commit. The purl must name the
  // required spec and the sha512 must equal the served dist.integrity.
  const expectedPurl = purlForSpec(spec);
  if (!expectedPurl) {
    return {
      ok: false,
      problem: `the expected spec ${JSON.stringify(spec)} is not <name>@<version>`,
    };
  }
  const expectedDigest = sriToHex(expectedIntegrity);
  if (!expectedDigest) {
    return {
      ok: false,
      problem:
        "the served dist.integrity is unreadable, so the subject digest cannot be compared",
    };
  }
  const subjects = statement?.subject;
  if (!Array.isArray(subjects) || subjects.length === 0) {
    return { ok: false, problem: "the SLSA statement has no subject" };
  }
  if (subjects.length !== 1) {
    return {
      ok: false,
      problem: `the SLSA statement names ${subjects.length} subjects, expected exactly one`,
    };
  }
  const subject = subjects[0];
  if (!subject || typeof subject !== "object") {
    return {
      ok: false,
      problem: "the SLSA statement subject is not an object",
    };
  }
  if (typeof subject.name !== "string" || subject.name === "") {
    return {
      ok: false,
      problem: "the SLSA statement subject names no package",
    };
  }
  if (subject.name !== expectedPurl) {
    return {
      ok: false,
      problem: `the statement subject ${JSON.stringify(subject.name)} is not the required ${expectedPurl}`,
    };
  }
  const subjectDigest = subject.digest?.sha512;
  if (typeof subjectDigest !== "string" || subjectDigest === "") {
    return {
      ok: false,
      problem: "the statement subject has no sha512 digest",
    };
  }
  if (!/^[0-9a-f]{128}$/.test(subjectDigest)) {
    return {
      ok: false,
      problem: `the statement subject sha512 ${subjectDigest} is not 128 lowercase hex`,
    };
  }
  if (subjectDigest !== expectedDigest) {
    return {
      ok: false,
      problem: `the statement subject sha512 ${subjectDigest} is not the served dist.integrity ${expectedDigest}`,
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
    const urlCheck = checkAttestationUrl(url);
    if (!urlCheck.ok) {
      return {
        ok: false,
        problem: `${spec} names an attestation url that ${urlCheck.problem}: ${url}`,
      };
    }
    let document;
    try {
      // Fetch the PARSED href, so the bytes fetched are the bytes validated
      // (host case, default ports and encoding are normalized together).
      document = await fetchJson(urlCheck.href);
    } catch (thrown) {
      return {
        ok: false,
        problem: `${spec}: could not fetch ${urlCheck.href} (${thrown instanceof Error ? thrown.message : String(thrown)})`,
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
  {
    entries,
    expectedRepository,
    expectedCommit,
    expectedIntegrity,
    fetchJson,
    bindingCheck,
  },
) {
  const fetched = await fetchAttestationDocument(spec, entries, fetchJson);
  if (!fetched.ok) return fetched;
  const verdict = bindingCheck({
    document: fetched.document,
    expectedRepository,
    expectedCommit,
    spec,
    expectedIntegrity,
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
  expectedSpecs,
  skipReleaseSetCheck = false,
  controlRepo = CONTROL_SOURCE_REPO,
  controlCommit = CONTROL_SOURCE_COMMIT,
  view = defaultView,
  fetchJson = defaultFetchJson,
  bindingCheck = checkSlsaCommitBinding,
  log = console.log,
  error = console.error,
}) {
  const requiredList = [...required];
  const skipReleaseSet = skipReleaseSetCheck === true;
  // Fail closed: unless the focused test path explicitly opts out, the
  // release's own package set is REQUIRED and the source values are required.
  if (
    (!skipReleaseSet || requiredList.length > 0) &&
    (!sourceRepo || !sourceCommit)
  ) {
    error(
      "usage: --source-repo <owner/name> and --source-commit <40-hex sha> are required with --require; the G3 commit binding must not silently skip",
    );
    return 2;
  }
  if (!skipReleaseSet) {
    if (!Array.isArray(expectedSpecs)) {
      error(
        "usage: expectedSpecs is required unless skipReleaseSetCheck is true; refusing rather than skipping the release package-set guard",
      );
      return 2;
    }
    // The promoted (final) set has eight specs; the staged set has seven.
    const composition =
      expectedSpecs.length === PROMOTED_PACKAGE_COUNT
        ? "1 launcher + 1 alias + 6 platforms"
        : "1 launcher + 6 platforms";
    const problems = releaseSpecProblems(
      requiredList,
      expectedSpecs,
      composition,
    );
    if (problems.length) {
      for (const problem of problems) error(`::error::${problem}`);
      error(
        "the G3 step does not name the release's own package set; refusing rather than checking a smaller or different release.",
      );
      return 2;
    }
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
    const integrity = await readIntegrity(spec, view);
    if (!integrity.ok) {
      failed = true;
      error(
        `${spec}'s dist.integrity is unreadable (${integrity.problem}); the statement subject digest cannot be compared, so the provenance is not bound to the served tarball.`,
      );
      continue;
    }
    const bound = await bindSpec(spec, {
      entries: result.entries,
      expectedRepository: sourceRepo,
      expectedCommit: sourceCommit,
      expectedIntegrity: integrity.sri,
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
  const controlIntegrity = await readIntegrity(control, view);
  if (!controlIntegrity.ok) {
    error(
      `the positive control ${control}'s dist.integrity is unreadable (${controlIntegrity.problem}); the control's subject digest cannot be compared.`,
    );
    return 1;
  }
  const controlBound = await bindSpec(control, {
    entries: controlResult.entries,
    expectedRepository: controlRepo,
    expectedCommit: controlCommit,
    expectedIntegrity: controlIntegrity.sri,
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
    spec: control,
    expectedIntegrity: controlIntegrity.sri,
  });
  if (negative.ok) {
    error(
      "the mismatched-commit negative control PASSED; the checker cannot refuse a commit mismatch, so the G3 commit binding is not proven. Refusing the run.",
    );
    return 1;
  }
  if (!/commit/i.test(negative.problem ?? "")) {
    error(
      `the mismatched-commit negative control was refused for the wrong reason (problem: ${negative.problem}); it must name the commit mismatch, otherwise the commit binding is not proven. Refusing the run.`,
    );
    return 1;
  }
  const negativeRepo = bindingCheck({
    document: controlBound.document,
    expectedRepository: `${controlRepo}-fork`,
    expectedCommit: controlCommit,
    spec: control,
    expectedIntegrity: controlIntegrity.sri,
  });
  if (negativeRepo.ok) {
    error(
      "the mismatched-repository negative control PASSED; the checker cannot refuse a repository mismatch, so the G3 commit binding is not proven. Refusing the run.",
    );
    return 1;
  }
  if (!/repositor/i.test(negativeRepo.problem ?? "")) {
    error(
      `the mismatched-repository negative control was refused for the wrong reason (problem: ${negativeRepo.problem}); it must name the repository mismatch. Refusing the run.`,
    );
    return 1;
  }
  // The subject negative arm: the REAL control document with the right source
  // but a deliberately wrong served integrity must be refused, and the
  // refusal must name the digest.
  const wrongHex = controlIntegrity.hex.startsWith("0")
    ? `1${controlIntegrity.hex.slice(1)}`
    : `0${controlIntegrity.hex.slice(1)}`;
  const wrongSri = `sha512-${Buffer.from(wrongHex, "hex").toString("base64")}`;
  const negativeSubject = bindingCheck({
    document: controlBound.document,
    expectedRepository: controlRepo,
    expectedCommit: controlCommit,
    spec: control,
    expectedIntegrity: wrongSri,
  });
  if (negativeSubject.ok) {
    error(
      "the mismatched-subject negative control PASSED; the checker cannot refuse a subject digest mismatch, so the provenance is not bound to the served tarball. Refusing the run.",
    );
    return 1;
  }
  if (
    !/is not the served dist\.integrity/.test(negativeSubject.problem ?? "")
  ) {
    error(
      `the mismatched-subject negative control was refused for the wrong reason (problem: ${negativeSubject.problem}); it must name the subject digest. Refusing the run.`,
    );
    return 1;
  }

  log(
    `${control}: positive control passed and all three negative controls were refused (${controlRepo}@${controlCommit})`,
  );
  return failed ? 1 : 0;
}

function usage() {
  console.error(
    "usage: require-attestations.mjs --source-repo <owner/name> --source-commit <40-hex sha> [--mode staged|promoted] --release-version <X> [--launcher-version <X-rc.N>] --control <name>@<version> --require <name>@<version> [--require ...]",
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
  const releaseVersions = values("--release-version");
  const launcherVersions = values("--launcher-version");
  const modes = values("--mode");
  const releaseVersion = releaseVersions[0];
  const launcherVersion = launcherVersions[0];
  // RULING 4 (OTSK-614): a promoted (final) mode checks the eight packages the
  // release serves at X; the staged mode (the default) checks the seven the
  // staging run makes live.
  const mode = modes[0] ?? "staged";
  if (modes.length > 1 || (argv.includes("--mode") && modes.length === 0)) {
    console.error(
      "::error::--mode takes exactly one value (staged or promoted); refusing a repeated or missing value rather than silently taking the first.",
    );
    usage();
    return 2;
  }
  if (mode !== "staged" && mode !== "promoted") {
    console.error(
      `::error::--mode must be staged or promoted; got ${JSON.stringify(mode)}.`,
    );
    usage();
    return 2;
  }
  if (releaseVersions.length > 1 || launcherVersions.length > 1) {
    console.error(
      "::error::--release-version and --launcher-version may each be given at most once; refusing a repeated value rather than silently taking the first.",
    );
    usage();
    return 2;
  }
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
  let expectedSpecs;
  if (mode === "promoted") {
    if (launcherVersions.length > 0) {
      console.error(
        "::error::--launcher-version is the staged mode's X-rc.N input; the promoted mode names every package at X and takes --release-version only. Refusing.",
      );
      usage();
      return 2;
    }
    if (!releaseVersion) {
      console.error(
        "::error::--release-version and --launcher-version are required with --require; refusing rather than skipping the release package-set check.",
      );
      usage();
      return 2;
    }
    expectedSpecs = expectedPromotedSpecs({ version: releaseVersion });
    if (!expectedSpecs) {
      console.error(
        "::error::could not build the promoted package set from --release-version; refusing.",
      );
      usage();
      return 2;
    }
  } else {
    if (!releaseVersion || !launcherVersion) {
      console.error(
        "::error::--release-version and --launcher-version are required with --require; refusing rather than skipping the release package-set check.",
      );
      usage();
      return 2;
    }
    expectedSpecs = expectedRequiredSpecs({
      version: releaseVersion,
      launcherVersion,
    });
    if (!expectedSpecs) {
      console.error(
        "::error::could not build the release package set from --release-version/--launcher-version; refusing.",
      );
      usage();
      return 2;
    }
  }
  return checkAttestations({
    required,
    control,
    sourceRepo,
    sourceCommit,
    expectedSpecs,
  });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

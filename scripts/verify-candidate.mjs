#!/usr/bin/env node
// OTSK-665 (DEC-317 (a13) Q2, (a16)/(a17)/(a18), (a47)). The STORED-candidate
// verification half of release.yml's stage-candidate job: it verifies a
// candidate packed by the pack-only release run against its receipt, the
// stored tarball bytes, the candidate run record and the release history,
// then copies the verified tarballs untouched to --out. Under (a17) the release
// stages only the six platform packages; the launcher X and alias X travel in
// the receipt/artifact for the existing latest publish.
//
// DEC-317 (a47) supersedes (a44)'s proper-ancestor allowance: the release run's
// head M MUST EQUAL the candidate commit S. --sha carries M (the tag commit),
// the receipt's S must equal it, and --reachable-from must name the same M,
// which must be reachable from origin/main (--head-reachable-from). Any change
// that must ship means a new candidate.
//
// Exit codes: 0 verified and staged, 1 refuse, 2 usage.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { REQUIRED_PLATFORMS } from "./build-candidate-bundle.mjs";
import { readPackedManifest } from "./candidate-receipt.mjs";
import { ALIAS_NAME } from "./quest-alias-package.mjs";

export const CANDIDATE_WORKFLOW_PATH = ".github/workflows/release.yml";
export const LAUNCHER_NAME = "@opum-ai/tasks";
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COUNT = /^[1-9][0-9]{0,17}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const ATTESTATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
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
const TARBALL_KEYS = [
  "name",
  "version",
  "filename",
  "integrity",
  "attestation_id",
];

const str = (value) => (typeof value === "string" ? value : "");

/** `refs/heads/<name>` with no whitespace or control character in the name. */
function isBranchRef(value) {
  if (typeof value !== "string" || !value.startsWith("refs/heads/"))
    return false;
  const name = value.slice("refs/heads/".length);
  if (name.length === 0) return false;
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || /\s/u.test(character)) return false;
  }
  return true;
}

export function sha512Integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** npm pack's filename for name@version. */
export function candidateFilename(name, version) {
  return `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

/** The exact eight-tarball set, all at X. */
export function expectedTarballs(version) {
  const x = str(version);
  if (!VERSION.test(x))
    throw new Error(
      `the release version ${JSON.stringify(version)} is not X.Y.Z`,
    );
  const names = [
    LAUNCHER_NAME,
    ALIAS_NAME,
    ...REQUIRED_PLATFORMS.map((platform) => `${LAUNCHER_NAME}-${platform}`),
  ];
  return names.map((name) => ({
    name,
    version: x,
    filename: candidateFilename(name, x),
  }));
}

/** Every reason the stored candidate is not this release's bytes. */
export function candidateStagingProblems(
  receipt,
  { dir, repository, runId, sha, version } = {},
) {
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt))
    return [
      "the candidate receipt is not an object; an unreadable receipt is not a proven candidate",
    ];
  const problems = [];
  if (Object.keys(receipt).sort().join() !== RECEIPT_KEYS.slice().sort().join())
    problems.push(
      `the receipt keys [${Object.keys(receipt)}] are not exactly [${RECEIPT_KEYS}]`,
    );
  if (!REPOSITORY.test(str(repository)))
    problems.push(
      `the repository ${JSON.stringify(repository)} is not owner/name`,
    );
  else if (receipt.repository !== repository)
    problems.push(
      `the receipt belongs to '${str(receipt.repository)}', not '${repository}'; refusing`,
    );
  if (receipt.workflow !== CANDIDATE_WORKFLOW_PATH)
    problems.push(
      `the receipt's workflow is ${JSON.stringify(receipt.workflow)}, not ${JSON.stringify(CANDIDATE_WORKFLOW_PATH)}; it was not packed by release.yml`,
    );
  if (!COUNT.test(str(runId)))
    problems.push(
      `the candidate run id ${JSON.stringify(runId)} is not a plain positive integer`,
    );
  else if (receipt.run_id !== Number(runId))
    problems.push(
      `the receipt is run ${JSON.stringify(receipt.run_id)}, not the requested ${runId}`,
    );
  if (!Number.isSafeInteger(receipt.run_attempt) || receipt.run_attempt < 1)
    problems.push(
      `the receipt's run_attempt ${JSON.stringify(receipt.run_attempt)} is not a positive integer`,
    );
  if (!Number.isSafeInteger(receipt.rc) || receipt.rc < 1)
    problems.push(
      `the receipt's rc ${JSON.stringify(receipt.rc)} is not a positive integer (the candidate label N)`,
    );
  if (!isBranchRef(receipt.ref))
    problems.push(
      `the receipt's ref ${JSON.stringify(receipt.ref)} is not a named branch ref (refs/heads/<name>)`,
    );
  if (!SHA.test(str(sha)))
    problems.push(
      `the release's proven sha ${JSON.stringify(sha)} is not 40 lowercase hex characters`,
    );
  if (!SHA.test(str(receipt.sha)))
    problems.push(
      `the receipt's sha ${JSON.stringify(receipt.sha)} is not 40 lowercase hex characters (the candidate commit S)`,
    );
  else if (SHA.test(str(sha)) && receipt.sha !== sha)
    problems.push(
      `the release run head M ${sha} (the tag commit) is not the candidate receipt's S ${receipt.sha}; the release run's head M must equal the candidate commit S (DEC-317 (a47)); refusing`,
    );
  if (!VERSION.test(str(version)))
    problems.push(
      `the release version ${JSON.stringify(version)} is not X.Y.Z`,
    );
  if (receipt.tarballs === undefined || !Array.isArray(receipt.tarballs))
    problems.push("the receipt carries no tarballs array");
  if (problems.length) return problems;

  const expected = expectedTarballs(version);
  if (receipt.tarballs.length !== expected.length)
    problems.push(
      `the receipt carries ${receipt.tarballs.length} tarballs, expected exactly the eight (the launcher, the alias and six platforms)`,
    );
  const wanted = expected.map((row) => row.filename).sort();
  const actual = (() => {
    try {
      return readdirSync(str(dir)).sort();
    } catch (error) {
      problems.push(
        `the candidate directory ${JSON.stringify(dir)} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  })();
  if (actual === null) return problems;
  const missing = wanted.filter((filename) => !actual.includes(filename));
  const extra = actual.filter((filename) => !wanted.includes(filename));
  if (missing.length || extra.length)
    problems.push(
      `the candidate directory does not hold exactly the eight tarballs${missing.length ? `; missing ${missing.join(", ")}` : ""}${extra.length ? `; unexpected ${extra.join(", ")}` : ""}`,
    );

  const rows = new Map(receipt.tarballs.map((row) => [row?.filename, row]));
  let attestationId;
  for (const entry of expected) {
    const row = rows.get(entry.filename);
    if (row === undefined) {
      problems.push(`the receipt does not name ${entry.filename}`);
      continue;
    }
    if (Object.keys(row).sort().join() !== TARBALL_KEYS.slice().sort().join())
      problems.push(
        `${entry.filename}: the tarball entry keys [${Object.keys(row)}] are not exactly [${TARBALL_KEYS}]`,
      );
    if (row.name !== entry.name)
      problems.push(
        `${entry.filename}: the receipt names ${JSON.stringify(row.name)}, not ${entry.name}`,
      );
    if (row.version !== version)
      problems.push(
        `${entry.filename}: the receipt says ${str(row.version)}, not the release version ${JSON.stringify(version)}`,
      );
    if (row.filename !== entry.filename)
      problems.push(
        `${entry.filename}: the receipt's filename ${JSON.stringify(row.filename)} is not ${JSON.stringify(entry.filename)}`,
      );
    if (!INTEGRITY.test(str(row.integrity)))
      problems.push(
        `${entry.filename}: integrity ${JSON.stringify(row.integrity)} is not sha512-<base64>`,
      );
    if (!ATTESTATION_ID.test(str(row.attestation_id)))
      problems.push(
        `${entry.filename}: attestation_id ${JSON.stringify(row.attestation_id)} is not a GitHub attestation id`,
      );
    else if (attestationId === undefined) attestationId = row.attestation_id;
    else if (row.attestation_id !== attestationId)
      problems.push(
        `${entry.filename}: attestation_id ${JSON.stringify(row.attestation_id)} differs from ${JSON.stringify(attestationId)}; one candidate carries one attestation set`,
      );
    const file = join(str(dir), entry.filename);
    let bytes;
    try {
      bytes = readFileSync(file);
    } catch (error) {
      problems.push(
        `${entry.filename}: unreadable (${error instanceof Error ? error.message : String(error)})`,
      );
      continue;
    }
    if (INTEGRITY.test(str(row.integrity))) {
      const computed = sha512Integrity(bytes);
      if (computed !== row.integrity)
        problems.push(
          `${entry.filename}: the stored bytes hash to ${computed}, not the receipt's ${row.integrity}; refusing`,
        );
    }
    // OTSK-667's strict reader: the bytes must still carry the name/version the
    // receipt claims, even if a tampered receipt and tampered bytes agree.
    try {
      const manifest = readPackedManifest(bytes, entry.filename);
      if (manifest.name !== entry.name || manifest.version !== version)
        problems.push(
          `${entry.filename}: the bytes carry ${JSON.stringify(manifest.name)}@${JSON.stringify(manifest.version)}, not ${entry.name}@${version}`,
        );
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  return problems;
}

/** The candidate's own run record (Core's B1 shape). */
export function candidateRunProblems(run, { repository, receipt } = {}) {
  if (run === null || typeof run !== "object" || Array.isArray(run))
    return [
      "the candidate run record is not an object; a run that was not read is not a proven candidate",
    ];
  const problems = [];
  const name = (value) =>
    value && typeof value === "object" ? value.full_name : undefined;
  if (!Number.isSafeInteger(run.id) || run.id < 1)
    problems.push(
      `the candidate run record's id ${JSON.stringify(run.id)} is not a positive integer`,
    );
  else if (Number.isSafeInteger(receipt?.run_id) && run.id !== receipt.run_id)
    problems.push(
      `the candidate run record is run ${run.id}, not the receipt's run_id ${receipt.run_id}`,
    );
  if (run.path !== CANDIDATE_WORKFLOW_PATH)
    problems.push(
      `the candidate run's workflow path is ${JSON.stringify(run.path)}, not ${JSON.stringify(CANDIDATE_WORKFLOW_PATH)}`,
    );
  if (name(run.repository) !== repository)
    problems.push(
      `the candidate run belongs to ${JSON.stringify(name(run.repository))}, not ${JSON.stringify(repository)}`,
    );
  if (name(run.head_repository) !== repository)
    problems.push(
      `the candidate run's head repository is ${JSON.stringify(name(run.head_repository))}, not ${JSON.stringify(repository)}`,
    );
  if (run.event !== "workflow_dispatch")
    problems.push(
      `the candidate run was triggered by ${JSON.stringify(run.event)}, not workflow_dispatch`,
    );
  if (run.status !== "completed" || run.conclusion !== "success")
    problems.push(
      `the candidate run is ${JSON.stringify(run.status)}/${JSON.stringify(run.conclusion)}, not completed/success`,
    );
  if (run.head_sha !== receipt?.sha)
    problems.push(
      `the candidate run's head_sha ${JSON.stringify(run.head_sha)} is not the receipt's sha ${JSON.stringify(receipt?.sha)}`,
    );
  const branch =
    typeof receipt?.ref === "string" && receipt.ref.startsWith("refs/heads/")
      ? receipt.ref.slice("refs/heads/".length)
      : undefined;
  if (run.head_branch !== branch)
    problems.push(
      `the candidate run's head_branch ${JSON.stringify(run.head_branch)} is not the receipt's ref branch ${JSON.stringify(branch)}`,
    );
  if (run.run_attempt !== receipt?.run_attempt)
    problems.push(
      `the candidate run's attempt ${JSON.stringify(run.run_attempt)} is not the receipt's run_attempt ${JSON.stringify(receipt?.run_attempt)}`,
    );
  return problems;
}

/** `git merge-base --is-ancestor <sha> <ref>`; fail closed on no result. */
export function reachableProblems(
  sha,
  ref,
  run = (a, b) =>
    spawnSync("git", ["merge-base", "--is-ancestor", a, b], {
      stdio: "ignore",
    }),
  label = "the candidate's SHA",
) {
  if (typeof ref !== "string" || ref === "")
    return [
      "no reachability ref was given; the candidate's commit cannot be checked against main",
    ];
  if (!SHA.test(str(sha)))
    return [
      `the candidate's SHA ${JSON.stringify(sha)} is not 40 lowercase hex characters`,
    ];
  let result;
  try {
    result = run(sha, ref);
  } catch (error) {
    return [
      `could not check whether ${sha} is reachable from ${ref}: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  if (result === undefined || result === null)
    return [
      `the reachability check for ${sha} against ${ref} returned no result; refusing`,
    ];
  const status = typeof result === "number" ? result : result.status;
  if (status !== 0)
    return [
      `${label} ${sha} is not reachable from ${ref}; under DEC-317 (a47) a release stages only a candidate whose commit equals the release run's head M, and M must be reachable from origin/main`,
    ];
  return [];
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const required = [
    "receipt",
    "run-json",
    "dir",
    "repository",
    "run-id",
    "sha",
    "version",
    "reachable-from",
    "head-reachable-from",
    "out",
  ];
  const known = new Set(required.map((name) => `--${name}`));
  const stray = argv.filter(
    (arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""),
  );
  if (stray.length || required.some((name) => !flag(name))) {
    console.error(
      "usage: verify-candidate.mjs --receipt <file> --run-json <file> --dir <candidate-dl> --repository <owner/name> --run-id <digits> --sha <M> --version <X> --reachable-from <M> --head-reachable-from origin/main --out <dir>\n  (DEC-317 (a47): M is the release run's head and must equal the receipt's candidate commit S; --reachable-from must name the same M)",
    );
    return 2;
  }
  let receipt;
  let run;
  try {
    receipt = JSON.parse(readFileSync(flag("receipt"), "utf8"));
  } catch (error) {
    console.error(
      `::error::the candidate receipt is unreadable: ${error instanceof Error ? error.message : error}`,
    );
    return 1;
  }
  try {
    run = JSON.parse(readFileSync(flag("run-json"), "utf8"));
  } catch (error) {
    console.error(
      `::error::the candidate run record is unreadable: ${error instanceof Error ? error.message : error}`,
    );
    return 1;
  }
  const problems = candidateStagingProblems(receipt, {
    dir: flag("dir"),
    repository: flag("repository"),
    runId: flag("run-id"),
    sha: flag("sha"),
    version: flag("version"),
  });
  problems.push(
    ...candidateRunProblems(run, { repository: flag("repository"), receipt }),
  );
  if (flag("reachable-from") !== flag("sha"))
    problems.push(
      `--reachable-from ${flag("reachable-from")} is not --sha ${flag("sha")}; under DEC-317 (a47) both name the release run's head M, which must equal the candidate commit S; refusing`,
    );
  problems.push(
    ...reachableProblems(
      flag("sha"),
      flag("head-reachable-from"),
      undefined,
      "M, the staging head,",
    ),
  );
  if (problems.length) {
    for (const problem of problems) console.error(`::error::${problem}`);
    return 1;
  }
  const out = flag("out");
  try {
    mkdirSync(out, { recursive: true });
    for (const entry of expectedTarballs(flag("version"))) {
      const destination = join(out, entry.filename);
      if (existsSync(destination)) {
        console.error(
          `::error::${destination} already exists; refusing to overwrite it`,
        );
        return 1;
      }
      copyFileSync(join(flag("dir"), entry.filename), destination);
      const staged = sha512Integrity(readFileSync(destination));
      const row = (receipt.tarballs ?? []).find(
        (candidate) => candidate.filename === entry.filename,
      );
      if (row === undefined || staged !== row.integrity) {
        console.error(
          `::error::the staged ${entry.filename}'s ${staged} is not the receipt's integrity; refusing`,
        );
        return 1;
      }
      console.log(`tarball_sha512=${entry.filename} ${staged}`);
    }
  } catch (error) {
    console.error(
      `::error::could not stage the stored candidate: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  console.log(`candidate_sha=${receipt.sha}`);
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  process.exitCode = main(process.argv.slice(2));

// Native-execution receipt tooling (QCLI-135).
//
// A native-execution receipt is the artifact downstream qualification binds to
// when it needs to attest that a published Quest release was EXECUTED on every
// platform it claims to support, not merely built for them. Its consumer is
// opum-cli-e2e, whose validator is fail-closed: a stale commit, a missing or
// failed job, or a digest that disagrees with the package manifest all refuse
// the binding.
//
// That consumer USED to reject any job name outside the seven required ones.
// It no longer does (opum-cli-e2e@b16cbab): extra jobs are permitted and each
// must have succeeded. The rule was simultaneously too strict for any honest
// emitter to satisfy and near-vacuous. This file must not drift back into
// assuming it, because doing so would make the receipt a curated assertion
// about a run rather than a record of one.
//
// The reason this file exists rather than a hand-written JSON blob: a receipt
// produced by hand after the fact describes whatever its author believed at the
// time. QCLI-135 was filed because exactly that happened - a receipt for one
// commit outlived the release it described, and six qualification rows moved
// from BLOCKED to FAIL, which is a worse evidential position than having no
// receipt at all.
//
// Two claims that are easy to conflate and are kept separate here on purpose:
//   "these bytes are what was published"  - provable from digests alone.
//   "these bytes ran on this platform"    - provable only from a CI run whose
//                                           per-target jobs executed them.
// A receipt that merges them issues a certificate it did not earn, so the
// emitted document states each separately and names what it does NOT claim.

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { REGISTRY_PINS } from "./registry-visibility.mjs";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export const REQUIRED_PLATFORMS = Object.freeze([
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
]);

/**
 * The source-gates job plus one job per platform. Every one of these must be
 * present and successful before a receipt can exist.
 *
 * The receipt records the run's jobs faithfully, with exactly one exclusion:
 * the job that emits it. That job cannot honestly appear in a document it is
 * itself writing — at the moment of writing it has not concluded, so recording
 * it as successful would be an assertion about the future rather than a record
 * of the past. Everything else in the run is recorded as it actually was.
 */
export const REQUIRED_JOBS = Object.freeze([
  "source-gates",
  ...REQUIRED_PLATFORMS,
]);

const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMIT_HEX = /^[0-9a-f]{40}$/;

/** Conclusions that mean a job went red. `null` and "skipped" are neither. */
const FAILING_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
  "neutral",
]);

export function executableFor(platform) {
  return platform.startsWith("win32-") ? "opum-tasks.exe" : "opum-tasks";
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Reads one platform's declared digest and independently re-derives it from the
 * tracked binary. A manifest that disagrees with the artifact beside it must
 * never reach a receipt: that disagreement is the defect the receipt exists to
 * rule out, so it is an error here rather than a value to be copied through.
 */
export async function platformEvidence(platform, { directory = root } = {}) {
  const packageDirectory = join(directory, "npm", `tasks-${platform}`);
  const manifest = JSON.parse(
    await readFile(join(packageDirectory, "package.json"), "utf8"),
  );
  const declared = manifest.taskBinarySha256;
  if (!SHA256_HEX.test(String(declared ?? "")))
    throw new Error(
      `${platform}: taskBinarySha256 is not a lowercase sha256 hex digest`,
    );
  const binary = join(packageDirectory, "bin", executableFor(platform));
  const actual = sha256(await readFile(binary));
  if (actual !== declared)
    throw new Error(
      `${platform}: the tracked binary does not match its own manifest — manifest ${declared}, binary ${actual}`,
    );
  return {
    platform,
    packageName: manifest.name,
    executableSha256: declared,
    declaredIn: `npm/tasks-${platform}/package.json#taskBinarySha256`,
  };
}

/**
 * Builds the receipt document.
 *
 * `jobs` is the workflow run's real job list. Every required job must be
 * present and successful; anything else in the list is dropped rather than
 * recorded, because the emitting job is itself in that list.
 */
export async function buildReceipt({
  commit,
  version,
  runId,
  runUrl,
  runEvent,
  runRef,
  jobs,
  committedPrograms = false,
  selfJobName = "native-execution-receipt",
  directory = root,
}) {
  if (!COMMIT_HEX.test(String(commit ?? "")))
    throw new Error(`source commit is not a 40-hex commit id: ${commit}`);
  if (!Number.isInteger(runId))
    throw new Error(`CI run id must be an integer, got ${runId}`);
  // The receipt must say truthfully how the run was made. Never default the
  // event or the ref: a fabricated default describes a different run.
  if (typeof runEvent !== "string" || runEvent.trim() === "")
    throw new Error(
      "the CI run event is required; the receipt must say what triggered the run",
    );
  if (typeof runRef !== "string" || !runRef.startsWith("refs/"))
    throw new Error(
      `the CI run ref must be a full ref (refs/...), got ${JSON.stringify(runRef)}`,
    );
  const committed =
    committedPrograms === true || runRef.startsWith("refs/tags/v");
  if (!committed)
    throw new Error(
      "a native-execution receipt is emitted only when the committed programs were executed: a tag ref, or workflow_dispatch with committed_programs=true",
    );

  const present = (jobs ?? []).filter((job) => job.name !== selfJobName);

  // A red job is never hidden, whether or not it is one of the required seven.
  // This throw comes FIRST, so nothing below can drop an inconvenient failure.
  const failed = present
    .filter((job) => FAILING_CONCLUSIONS.has(job.conclusion))
    .map((job) => `${job.name} (${job.conclusion})`);
  if (failed.length)
    throw new Error(
      `a receipt cannot describe a failed run; these jobs did not succeed: ${failed.join(", ")}`,
    );

  // Only successful jobs are recorded. A job still running reports a null
  // conclusion and a conditionally-skipped one reports "skipped"; neither is a
  // failure, and neither can honestly be written down as a success. The
  // workflow may legitimately grow such a job — a docs lint, a code scan — and
  // that must not block a release, so they are omitted rather than fatal.
  const recorded = present.filter((job) => job.conclusion === "success");
  const byName = new Map(recorded.map((job) => [job.name, job]));
  const missing = REQUIRED_JOBS.filter((name) => !byName.has(name));
  if (missing.length)
    throw new Error(
      `the run did not execute every required job successfully; missing: ${missing.join(", ")}`,
    );

  const platforms = [];
  for (const platform of REQUIRED_PLATFORMS)
    platforms.push(await platformEvidence(platform, { directory }));

  return {
    schemaVersion: 1,
    kind: "opum.native-execution-receipt.v1",
    source: {
      repository: "opum-ai/opum-tasks",
      commit,
      ...(version ? { version } : {}),
    },
    ciRun: {
      id: runId,
      url:
        runUrl ?? `https://github.com/opum-ai/opum-tasks/actions/runs/${runId}`,
      event: runEvent,
      ref: runRef,
      headSha: commit,
      // Derived from the jobs the claim rests on, every one of which has
      // concluded successfully by the time this runs. The run's own conclusion
      // is still pending here precisely because the emitting job is part of it.
      conclusion: "success",
      jobs: recorded.map((job) => ({
        name: job.name,
        conclusion: job.conclusion,
      })),
    },
    platforms,
    coverageClaim: [
      `each of the ${REQUIRED_JOBS.length} required jobs (${REQUIRED_JOBS.join(", ")}) executed bun scripts/qualification/prepublish.mjs against the pinned commit on its own target and reported success;`,
      "any further job recorded above succeeded in the same run, but this receipt makes no claim about what it did;",
      "the committed programs were executed rather than a rebuild: each platform job attested its binary byte-identical to the blob committed at this ref before running it, so the bytes this receipt names are the bytes that ran;",
      "every executableSha256 below was re-derived from the tracked binary beside its manifest, not copied from the manifest alone.",
    ],
    notClaimed: [
      "byte identity between outer CI-repacked tarballs and any locally staged tarball family;",
      "execution of any artifact outside its own recorded runner;",
      "anything about a version other than the source commit named above.",
    ],
  };
}

/** Fetches the run's jobs through the GitHub API, for use inside Actions. */
async function fetchJobs(runId, token) {
  const response = await fetch(
    `https://api.github.com/repos/opum-ai/opum-tasks/actions/runs/${runId}/jobs?per_page=100`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    },
  );
  if (!response.ok)
    throw new Error(
      `GitHub API returned ${response.status} listing jobs for run ${runId}`,
    );
  const body = await response.json();
  return (body.jobs ?? []).map((job) => ({
    name: job.name,
    conclusion: job.conclusion,
  }));
}

/**
 * AC#1, mechanised: asserts the receipt's digests are the bytes npm actually
 * serves. This is the check whose absence let a receipt describe a build nobody
 * had published, so it runs against the registry rather than against the repo.
 */
export async function verifyPublished(receipt, version) {
  const problems = [];
  const workspace = await mkdtemp(join(tmpdir(), "quest-receipt-verify-"));
  try {
    for (const entry of receipt.platforms) {
      const specifier = `${entry.packageName}@${version}`;
      let tarball;
      try {
        const { stdout } = await execFile("npm", [
          "view",
          specifier,
          "dist.tarball",
          ...REGISTRY_PINS,
        ]);
        tarball = stdout.trim();
      } catch {
        problems.push(`${entry.platform}: ${specifier} is not published`);
        continue;
      }
      const response = await fetch(tarball);
      if (!response.ok) {
        problems.push(
          `${entry.platform}: could not download ${tarball} (${response.status})`,
        );
        continue;
      }
      const archive = join(workspace, `${entry.platform}.tgz`);
      await writeFile(archive, Buffer.from(await response.arrayBuffer()));
      const extracted = join(workspace, entry.platform);
      await execFile("mkdir", ["-p", extracted]);
      await execFile("tar", ["xzf", archive, "-C", extracted]);
      const binary = join(
        extracted,
        "package",
        "bin",
        executableFor(entry.platform),
      );
      const digest = sha256(await readFile(binary));
      if (digest !== entry.executableSha256)
        problems.push(
          `${entry.platform}: published bytes are ${digest}, receipt says ${entry.executableSha256}`,
        );
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Retries verifyPublished with backoff across ONE shared wall-clock window
 * for every platform together, not one window per platform (QCLI-285,
 * following lore-cli's own measured design). npm's publish confirmation is
 * authoritative; its read API lags behind it, and the lag has been measured
 * WORSENING release to release elsewhere in this fleet (seconds, then tens of
 * seconds, then tens of minutes) — so a fixed short timeout is not a
 * conservative choice, it is a coin flip that gets worse over time.
 *
 * A timed-out result is returned, not thrown: the last attempt's problems are
 * still the most accurate diagnosis, but the caller must present a timeout as
 * "registry lag, not a failed release" — see `publish-release.mjs`. Treating
 * this function's own timeout as failure would repeat the mistake it exists
 * to prevent.
 */
export async function waitForPublished(
  receipt,
  version,
  {
    maxWaitMs = 30 * 60 * 1000,
    initialDelayMs = 5000,
    maxDelayMs = 60 * 1000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    verify = verifyPublished,
  } = {},
) {
  const deadline = now() + maxWaitMs;
  let delay = initialDelayMs;
  let attempts = 0;
  let result;
  for (;;) {
    attempts += 1;
    result = await verify(receipt, version);
    if (result.ok) return { ...result, attempts, timedOut: false };
    if (now() >= deadline) return { ...result, attempts, timedOut: true };
    await sleep(Math.min(delay, maxDelayMs, deadline - now()));
    delay = Math.min(delay * 2, maxDelayMs);
  }
}

/**
 * The AC#3 release gate: the reason a version cannot ship without a receipt.
 *
 * It deliberately re-derives everything rather than trusting the document. A
 * receipt is only evidence if the thing it describes is the thing being
 * published, so this checks the receipt against the working tree and the tag,
 * not against itself. The failure QCLI-135 was filed for - a receipt that
 * outlived its release - is exactly what the commit and version bindings here
 * refuse.
 */
export async function validateReceipt(
  doc,
  { commit, version, directory = root, ref } = {},
) {
  const problems = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc))
    return { ok: false, problems: ["receipt is not a JSON object"] };
  if (doc.schemaVersion !== 1)
    problems.push(
      `schemaVersion must be 1, got ${JSON.stringify(doc.schemaVersion)}`,
    );
  if (doc.kind !== "opum.native-execution-receipt.v1")
    problems.push(
      `kind must be opum.native-execution-receipt.v1, got ${JSON.stringify(doc.kind)}`,
    );
  if (commit && doc.source?.commit !== commit)
    problems.push(
      `receipt describes commit ${doc.source?.commit}, but the release is ${commit}`,
    );
  if (version && doc.source?.version !== version)
    problems.push(
      `receipt describes version ${doc.source?.version}, but the release is ${version}`,
    );
  const receiptRef =
    typeof doc.ciRun?.ref === "string" ? doc.ciRun.ref : undefined;
  if (ref !== undefined) {
    if (typeof receiptRef !== "string" || !receiptRef.startsWith("refs/"))
      problems.push(
        `ciRun.ref must be the full ref the run was made at (refs/...), got ${JSON.stringify(doc.ciRun?.ref)}`,
      );
    else if (receiptRef !== ref)
      problems.push(
        `receipt describes a run at ${receiptRef}, but the release is at ${ref}`,
      );
  }
  if (doc.ciRun?.headSha !== doc.source?.commit)
    problems.push("ciRun.headSha does not equal the source commit");
  if (doc.ciRun?.conclusion !== "success")
    problems.push("ciRun.conclusion must be success");

  const recorded = (doc.ciRun?.jobs ?? []).map((job) => job?.name);
  for (const name of REQUIRED_JOBS)
    if (!recorded.includes(name))
      problems.push(
        `no CI job named "${name}" — that target was never executed`,
      );
  // Extra jobs are allowed — a workflow may legitimately grow one — but every
  // recorded job must have succeeded, so the list cannot be padded.
  for (const job of doc.ciRun?.jobs ?? [])
    if (job?.conclusion !== "success")
      problems.push(`CI job "${job?.name}" did not succeed`);

  // Re-derive every digest from the artifact actually on disk. A receipt that
  // agrees only with itself proves nothing.
  for (const platform of REQUIRED_PLATFORMS) {
    const entry = (doc.platforms ?? []).find(
      (row) => row?.platform === platform,
    );
    if (!entry) {
      problems.push(`missing native receipt for platform ${platform}`);
      continue;
    }
    try {
      const evidence = await platformEvidence(platform, { directory });
      if (evidence.executableSha256 !== entry.executableSha256)
        problems.push(
          `${platform}: receipt says ${entry.executableSha256}, the artifact on disk is ${evidence.executableSha256}`,
        );
    } catch (error) {
      problems.push(`${platform}: ${error.message}`);
    }
  }
  return {
    ok: problems.length === 0,
    problems,
    ref: receiptRef === undefined || receiptRef === "" ? "unknown" : receiptRef,
  };
}

/**
 * Compares two receipts for the same source commit and the same six
 * executable digests. Each receipt must be a native-execution receipt from a
 * successful run with a valid source commit, and the two must come from
 * different runs: the same artifact name makes a repeated or mixed-up file
 * easy, and comparing a receipt with itself proves nothing. The refs and run
 * identities may differ (a dev attestation and the tag run are different
 * runs), so they are printed but not compared beyond being distinct.
 */
export function compareReceipts(first, second) {
  const differences = [];
  const asRecord = (value, label) => {
    if (value && typeof value === "object" && !Array.isArray(value))
      return value;
    differences.push(`${label} receipt is not a JSON object`);
    return undefined;
  };
  const a = asRecord(first, "first");
  const b = asRecord(second, "second");
  const checkShape = (receipt, label) => {
    if (!receipt) return;
    if (receipt.kind !== "opum.native-execution-receipt.v1")
      differences.push(
        `${label} receipt is not a native-execution receipt: kind is ${JSON.stringify(receipt.kind)}`,
      );
    const commit = receipt.source?.commit;
    if (!COMMIT_HEX.test(String(commit ?? "")))
      differences.push(
        `${label} receipt has no valid source commit (40 hex): ${JSON.stringify(commit)}`,
      );
    if (receipt.ciRun?.conclusion !== "success")
      differences.push(
        `${label} receipt does not record a successful ciRun: conclusion is ${JSON.stringify(receipt.ciRun?.conclusion)}`,
      );
  };
  checkShape(a, "first");
  checkShape(b, "second");
  const aCommit = a?.source?.commit;
  const bCommit = b?.source?.commit;
  if (aCommit !== bCommit)
    differences.push(`source commit differs: ${aCommit} vs ${bCommit}`);
  const aRunId = a?.ciRun?.id;
  const bRunId = b?.ciRun?.id;
  if (a && b && aRunId === bRunId)
    differences.push(
      `both receipts name the same CI run id: ${JSON.stringify(aRunId)}`,
    );
  const findPlatform = (receipt, platform) =>
    Array.isArray(receipt?.platforms)
      ? receipt.platforms.find((row) => row?.platform === platform)
      : undefined;
  for (const platform of REQUIRED_PLATFORMS) {
    const left = findPlatform(a, platform);
    const right = findPlatform(b, platform);
    if (!left || !right) {
      differences.push(
        `${platform}: missing from ${
          !left && !right
            ? "both receipts"
            : !left
              ? "the first receipt"
              : "the second receipt"
        }`,
      );
      continue;
    }
    const leftDigest = left.executableSha256;
    const rightDigest = right.executableSha256;
    if (
      typeof leftDigest !== "string" ||
      leftDigest === "" ||
      typeof rightDigest !== "string" ||
      rightDigest === ""
    ) {
      differences.push(
        `${platform}: executable digests are not both recorded (${JSON.stringify(leftDigest)} vs ${JSON.stringify(rightDigest)})`,
      );
      continue;
    }
    if (leftDigest !== rightDigest)
      differences.push(`${platform}: ${leftDigest} vs ${rightDigest}`);
  }
  return { ok: differences.length === 0, differences };
}

/**
 * The release-ref attestation gate.
 *
 * This replaces a reproduction check that could never pass, and the reason is
 * worth keeping: Bun's `--compile` output is NOT byte-reproducible. The same
 * source, at the same Bun version, produces a different binary on a different
 * machine — measured, not assumed, when six platform jobs all reported a
 * mismatch against binaries built locally minutes earlier.
 *
 * So "rebuild and check it matches" was the wrong question. A native-execution
 * receipt attests that the bytes being PUBLISHED ran on their target, and the
 * published bytes are the ones committed at the release ref. Rebuilding them
 * first destroys the very thing the receipt is about.
 *
 * On a release ref the platform job therefore skips the rebuild and executes
 * the committed artifact, and this gate is the precondition that makes that
 * attestation mean anything: the binary about to be executed is byte-identical
 * to the one committed at this ref, not a rebuild and not a local edit.
 */
export async function verifyCommitted(target, { directory = root } = {}) {
  if (!REQUIRED_PLATFORMS.includes(target))
    throw new Error(`unknown platform target: ${target}`);
  const relative = `npm/tasks-${target}/bin/${executableFor(target)}`;
  const { stdout } = await execFile("git", ["rev-parse", `HEAD:${relative}`], {
    cwd: directory,
  });
  const committedBlob = stdout.trim();
  const onDisk = await execFile("git", ["hash-object", relative], {
    cwd: directory,
    maxBuffer: 256 * 1024 * 1024,
  });
  const workingBlob = onDisk.stdout.trim();

  const manifest = JSON.parse(
    await readFile(
      join(directory, "npm", `tasks-${target}`, "package.json"),
      "utf8",
    ),
  );
  const digest = sha256(await readFile(join(directory, relative)));
  return {
    ok: committedBlob === workingBlob && manifest.taskBinarySha256 === digest,
    target,
    committedBlob,
    workingBlob,
    declared: manifest.taskBinarySha256,
    digest,
  };
}

async function readReceiptFile(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot read receipt ${path}: ${error.message}`);
  }
}

function describeReceiptRun(doc) {
  const ciRun =
    doc && typeof doc === "object" && !Array.isArray(doc)
      ? doc.ciRun
      : undefined;
  const id = ciRun?.id ?? "unknown";
  const ref =
    typeof ciRun?.ref === "string" && ciRun.ref !== "" ? ciRun.ref : "unknown";
  const event =
    typeof ciRun?.event === "string" && ciRun.event !== ""
      ? ciRun.event
      : "unknown";
  const url =
    typeof ciRun?.url === "string" && ciRun.url !== "" ? ` ${ciRun.url}` : "";
  const commit =
    typeof doc?.source?.commit === "string" ? doc.source.commit : "unknown";
  return `run ${id} at ${ref} (${event}) for commit ${commit}${url}`;
}

async function main(argv) {
  // A missing value must not silently consume the next flag: on the mode whose
  // whole job is to distinguish "not published" from "wrong invocation", that
  // turns a usage error into six misleading failures.
  const flag = (name) => {
    const index = argv.indexOf(name);
    if (index === -1) return undefined;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`${name} requires a value`);
    return value;
  };

  if (argv.includes("--verify-committed")) {
    const target = flag("--verify-committed");
    const result = await verifyCommitted(target);
    if (!result.ok) {
      console.error(
        `${target}: the binary about to be executed is not the one committed at this ref.`,
      );
      if (result.committedBlob !== result.workingBlob) {
        console.error(`  committed blob: ${result.committedBlob}`);
        console.error(`  on disk blob:   ${result.workingBlob}`);
        console.error(
          "  A rebuild or a local edit replaced it. Bun's --compile output is not byte-reproducible, so a rebuilt binary is a DIFFERENT artifact from the one being published — and a receipt naming it would attest bytes nobody ships.",
        );
      }
      if (result.declared !== result.digest) {
        console.error(`  manifest declares: ${result.declared}`);
        console.error(`  binary is:         ${result.digest}`);
      }
      process.exit(1);
    }
    console.log(
      `${target}: executing the committed artifact ${result.digest}, unmodified.`,
    );
    return;
  }

  if (argv.includes("--compare")) {
    const index = argv.indexOf("--compare");
    const firstPath = argv[index + 1];
    const secondPath = argv[index + 2];
    if (
      firstPath === undefined ||
      firstPath.startsWith("--") ||
      secondPath === undefined ||
      secondPath.startsWith("--")
    )
      throw new Error(
        "--compare requires two receipt paths: --compare <a> <b>",
      );
    const first = await readReceiptFile(firstPath);
    const second = await readReceiptFile(secondPath);
    console.log(`First receipt:  ${describeReceiptRun(first)}`);
    console.log(`Second receipt: ${describeReceiptRun(second)}`);
    const comparison = compareReceipts(first, second);
    if (!comparison.ok) {
      console.error("The two receipts do not agree; nothing is staged:");
      for (const difference of comparison.differences)
        console.error(`  - ${difference}`);
      process.exit(1);
    }
    console.log(
      "Both receipts name the same source commit and the same six executable digests.",
    );
    return;
  }

  if (argv.includes("--require")) {
    const receiptPath = flag("--receipt");
    if (!receiptPath) {
      console.error(
        "Refusing to publish: no native-execution receipt was supplied (--receipt).",
      );
      process.exit(1);
    }
    const version = JSON.parse(
      await readFile(join(root, "package.json"), "utf8"),
    ).version;
    const commit = (
      await execFile("git", ["rev-parse", "HEAD"], { cwd: root })
    ).stdout.trim();
    let doc;
    try {
      doc = JSON.parse(await readFile(receiptPath, "utf8"));
    } catch (error) {
      console.error(
        `Refusing to publish: ${receiptPath} is unreadable — ${error.message}`,
      );
      process.exit(1);
    }
    const expectedRef = flag("--ref");
    const structural = await validateReceipt(doc, {
      commit,
      version,
      ...(expectedRef === undefined ? {} : { ref: expectedRef }),
    });
    if (!structural.ok) {
      console.error(`Refusing to publish ${version} at ${commit.slice(0, 7)}:`);
      for (const problem of structural.problems)
        console.error(`  - ${problem}`);
      process.exit(1);
    }
    console.log(
      `Native-execution receipt binds ${version} at ${commit.slice(0, 7)} across all six platforms (run ref: ${structural.ref ?? "unknown"}).`,
    );
    return;
  }

  if (argv.includes("--verify-published")) {
    const version = flag("--verify-published");
    const receiptPath = flag("--receipt");
    if (!receiptPath)
      throw new Error(
        "--verify-published requires --receipt <path>; there is no default, because a default that names no file anyone produces fails as an unreadable-file stack rather than as a usage error",
      );
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    const result = await verifyPublished(receipt, version);
    if (!result.ok) {
      console.error(
        `Receipt does not describe the bytes published as ${version}:`,
      );
      for (const problem of result.problems) console.error(`  - ${problem}`);
      process.exit(1);
    }
    console.log(
      `Receipt matches every platform package published as ${version}.`,
    );
    return;
  }

  const commit =
    flag("--commit") ??
    process.env.GITHUB_SHA ??
    (await execFile("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  const runId = Number(flag("--run-id") ?? process.env.GITHUB_RUN_ID);
  const token = process.env.GITHUB_TOKEN;
  const jobs = flag("--jobs")
    ? JSON.parse(await readFile(flag("--jobs"), "utf8"))
    : await fetchJobs(runId, token);
  const version = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ).version;

  const receipt = await buildReceipt({
    commit,
    version,
    runId,
    runUrl: process.env.GITHUB_SERVER_URL
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${runId}`
      : undefined,
    runEvent: process.env.GITHUB_EVENT_NAME,
    runRef: process.env.GITHUB_REF,
    jobs,
    committedPrograms: process.env.QUEST_COMMITTED_PROGRAMS === "true",
    selfJobName: process.env.GITHUB_JOB ?? "native-execution-receipt",
  });
  const out =
    flag("--out") ??
    join(root, `quest-${commit.slice(0, 7)}-native-receipts.json`);
  await writeFile(out, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(
    `Wrote native-execution receipt for ${commit.slice(0, 7)} to ${out}`,
  );
}

// NOT `import.meta.main`: that property only exists on Node >= 22.18, and on
// anything older it is undefined, so main() would never run and the process
// would exit 0. This file IS the publication gate — failing open here means a
// release passes its own receipt check by doing nothing at all.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    // A stack trace on a release gate tells the operator nothing about what to
    // do next. The message does.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

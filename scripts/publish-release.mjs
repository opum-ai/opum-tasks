// Local, interactive release publish (QCLI-135, extended by QCLI-285).
//
// The CI path (.github/workflows/release.yml) is the intended one and needs no
// credential once trusted publishing is configured. This exists for the case
// that blocked 0.3.0: trusted publishing not yet set up, and every stored token
// dead because npm restricted the kind that could be stored.
//
// Two auth mechanisms, tried in this order:
//
//   1. A stored npm granular access token, in the macOS Keychain under the
//      service name below or in $NPM_TOKEN. Written to a TEMP npmrc for the
//      duration of the run (npm_config_userconfig) so ~/.npmrc is never
//      touched and the token never lands in a file that outlives the
//      process. Shape-checked (length/prefix/whitespace, value never
//      printed) before any publish attempt: an npm PUT to an unauthorised
//      package returns 404, not 403, so it does not disclose whether the
//      package exists -- "wrong credential", "expired credential", and "not
//      a credential at all" all look identical from that response alone,
//      and the cheapest way to rule the last one out is to look at the
//      credential's own shape before ever sending it. Confirmed necessary by
//      a sibling repo's release tonight: a malformed stored value cost two
//      full publish attempts before the shape check existed.
//
//   2. An interactive `npm login` session token, used with --otp. This is
//      the human publish path and it works with 2FA; a stored token above
//      bypasses the interactive OTP requirement entirely (that is what an
//      automation-shaped token is for), so --otp is neither required nor
//      sent when one is present.
//
// Deliberately NOT implemented: npm whoami / npm owner ls / npm config get
// as a pre-publish permission gate. All three were tried and rejected
// elsewhere in this fleet -- whoami 401s for a correctly scoped
// package-only granular token (too strict), owner ls succeeds with no
// token at all (vacuous), and config get redacts the value it would need to
// inspect (a false negative). Write permission is only observable by
// writing, which is exactly why the fail-closed platform-then-root ordering
// and the resumability below matter together: a refusal costs one package,
// not the release.
//
// It refuses for the same reasons CI refuses. A publish performed by hand at
// the end of a long day is exactly when the gates matter most.

import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  changelogSection,
  changelogVersionHeadings,
} from "./github-release.mjs";
import { hasNotes } from "./check-breaking-bump.mjs";
import {
  registryHoldsTarball,
  verifyRegistryHoldsBundle,
} from "./qualification/bundle-integrity.mjs";
import {
  ALIAS,
  describeOverride,
  requireQualification,
  tarballName,
} from "./qualification/e2e-receipt.mjs";
import {
  REQUIRED_PLATFORMS,
  validateReceipt,
  waitForPublished,
} from "./qualification/native-execution-receipt.mjs";
import {
  classifyPublishError,
  classifyVersion,
  describeVersionState,
  REGISTRY_PINS,
  waitForConsumerVisibility,
} from "./qualification/registry-visibility.mjs";
import { requireVersionParity } from "./qualification/version-parity.mjs";
import { requireReleaseChanges } from "./release-changes.mjs";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));

const KEYCHAIN_SERVICE = "npm-opum-ai-publish";

/**
 * Constitution Article 3 clause 5 (QCLI-385): a release is STAGED under this
 * dist-tag, never published straight to `latest`. opum-cli-e2e qualifies the
 * staged pair from clean registry installs, and only then does
 * scripts/promote-release.mjs move `latest`. `npm publish` with no `--tag`
 * moves `latest` as a side effect, so every publish this script makes -- the
 * `--diagnose-staged` re-attempt included, which is a real write -- goes
 * through publishArgs rather than spelling its own argument list.
 */
export const STAGE_TAG = "release-candidate";

/** The one argument list for every `npm publish` this script runs. */
export function publishArgs(tarball, { dryRun = false, otp } = {}) {
  return [
    "publish",
    tarball,
    "--access",
    "public",
    "--tag",
    STAGE_TAG,
    ...REGISTRY_PINS,
    ...(dryRun ? ["--dry-run"] : []),
    ...(otp ? ["--otp", otp] : []),
  ];
}
const REPOSITORY = "opum-ai/opum-tasks";
const QUALIFICATION_WORKFLOW =
  ".github/workflows/prepublication-qualification.yml";

// Builds its own argument list, so every npm spawn in this file is a pinned
// publishArgs list; there is no argv parameter for a caller to fill.
async function runPublish(tarball, options, cwd, envOverrides = {}) {
  const { stdout, stderr } = await execFile(
    "npm",
    publishArgs(tarball, options),
    {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, ...envOverrides },
    },
  );
  return `${stdout}${stderr}`;
}

/**
 * Length, prefix, and an internal-whitespace flag -- never the value itself.
 * A granular access token is `npm_` followed by 36 characters (length 40).
 */
export function tokenShape(token) {
  return {
    length: token.length,
    prefix: token.startsWith("npm_") ? "npm_" : "OTHER",
    hasWhitespace: /\s/.test(token),
  };
}

export function isValidGranularTokenShape(shape) {
  return shape.prefix === "npm_" && shape.length === 40 && !shape.hasWhitespace;
}

// `security` exit codes that decide the remedy (QCLI-349). A locked entry and a
// missing one used to be reported identically, as "no stored token", which
// sent the reader to create a credential that already existed.
const SECURITY_INTERACTION_NOT_ALLOWED = 36; // errSecInteractionNotAllowed
const SECURITY_ITEM_NOT_FOUND = 44; // errSecItemNotFound

/**
 * Reads the token and says which state the entry is in: `found`, `absent`
 * (nothing stored, or an empty value), `locked` (present, but the item's ACL
 * wants a prompt a non-interactive shell cannot answer), or `unreadable`
 * (anything else, `security` missing included). Only `found` carries the
 * value; every other state leaves the next mechanism to be tried.
 */
export async function findKeychainToken(service, execFileFn) {
  try {
    const { stdout } = await execFileFn("security", [
      "find-generic-password",
      "-s",
      service,
      "-w",
    ]);
    const token = stdout.trim();
    return token ? { state: "found", token } : { state: "absent" };
  } catch (error) {
    return classifyKeychainFailure(error);
  }
}

/** Maps a failed `security` call to a Keychain state. Never sees a value. */
export function classifyKeychainFailure(error) {
  const code = error?.code;
  if (code === SECURITY_ITEM_NOT_FOUND) return { state: "absent" };
  if (code === SECURITY_INTERACTION_NOT_ALLOWED)
    return { state: "locked", exitCode: code };
  if (code === "ENOENT")
    return { state: "unreadable", reason: "security is not available" };
  return {
    state: "unreadable",
    reason:
      typeof code === "number"
        ? `security exited ${code}`
        : `security failed (${code ?? "no exit code"})`,
  };
}

/**
 * Tries the Keychain, then $NPM_TOKEN. Returns `{ token: null, source: null }`
 * when neither is present, which the caller reads as "fall back to
 * interactive npm login + --otp" rather than an error: not having a stored
 * token is a normal, supported state. `keychain` carries the Keychain read's
 * state either way, so the caller can say WHY the Keychain supplied nothing.
 */
export async function resolveToken({
  env = process.env,
  keychainService = KEYCHAIN_SERVICE,
  findKeychainPassword = (service) => findKeychainToken(service, execFile),
} = {}) {
  const { token, ...keychain } = await findKeychainPassword(keychainService);
  if (keychain.state === "found")
    return { token, source: `Keychain (${keychainService})`, keychain };
  if (env.NPM_TOKEN)
    return { token: env.NPM_TOKEN, source: "NPM_TOKEN", keychain };
  return { token: null, source: null, keychain };
}

/**
 * The Keychain half of the auth report, worded per state so the two remedies
 * are never presented interchangeably: `absent` means create and store a
 * token, `locked` means unlock the Keychain at a terminal and create nothing.
 */
export function describeKeychainState(
  keychain,
  keychainService = KEYCHAIN_SERVICE,
) {
  switch (keychain.state) {
    case "found":
      return `the Keychain entry ${keychainService} was read`;
    case "absent":
      return `no Keychain entry ${keychainService} exists; to use the token route, create an npm granular access token and store it under that service`;
    case "locked":
      return `the Keychain entry ${keychainService} EXISTS but could not be read non-interactively (security exit ${keychain.exitCode}, errSecInteractionNotAllowed); run \`security unlock-keychain\` at a terminal and re-run -- there is no token to create, and the token route needs no --otp`;
    default:
      return `the Keychain entry ${keychainService} could not be checked (${keychain.reason}); this is neither a confirmed absence nor a locked entry`;
  }
}

/**
 * QCLI-366. Fetches the candidate bundle the release is made of and gates it
 * on an opum-cli-e2e qualification receipt, before anything touches npm.
 *
 * The run id is the only input. The bundle is downloaded from that run rather
 * than accepted as a directory, and the run is checked to be this repository's
 * prepublication qualification of this exact commit, so "these tarballs came
 * from run N" is established here rather than asserted by whoever runs this.
 */
export async function qualifyBundle({
  runId,
  commit,
  version,
  into,
  gh = (args) => execFile("gh", args, { maxBuffer: 32 * 1024 * 1024 }),
  gate = requireQualification,
}) {
  if (!/^[0-9]+$/.test(String(runId ?? "")))
    return {
      ok: false,
      problems: [`--qualification-run must be a numeric run id, got ${runId}`],
    };
  const { stdout } = await gh([
    "api",
    `repos/${REPOSITORY}/actions/runs/${runId}`,
  ]);
  const run = JSON.parse(stdout);
  const problems = [];
  if (run.path !== QUALIFICATION_WORKFLOW)
    problems.push(`run ${runId} is ${run.path}, not ${QUALIFICATION_WORKFLOW}`);
  if (run.head_sha !== commit)
    problems.push(
      `run ${runId} qualified ${run.head_sha}, the release is ${commit}`,
    );
  if (run.conclusion !== "success")
    problems.push(
      `run ${runId} concluded ${JSON.stringify(run.conclusion)}, not success`,
    );
  // OTSK-712: a dev dispatch with committed_programs=true also emits a
  // native-execution receipt at the same commit. Only the run on the release
  // tag is the tag's.
  if (run.event !== "push" && run.event !== "workflow_dispatch")
    problems.push(
      `run ${runId} was triggered by ${JSON.stringify(run.event)}, not a tag push or dispatch, so its artifacts cannot qualify the release`,
    );
  const releaseTag = `v${version}`;
  if (run.head_branch !== releaseTag)
    problems.push(
      `run ${runId} was made at ${JSON.stringify(run.head_branch)}, not the release tag ${releaseTag}; a dev run's artifacts cannot qualify the release`,
    );
  if (problems.length) return { ok: false, problems };
  await gh([
    "run",
    "download",
    String(runId),
    "--repo",
    REPOSITORY,
    "--name",
    "quest-candidate-bundle",
    "--dir",
    into,
  ]);
  return gate({ bundleDir: into, version, commit, releaseRunId: runId });
}

/**
 * Resumability (QCLI-285): a target already on the registry at this exact
 * version is skipped, not re-attempted. Combined with fail-closed
 * platform-then-root ordering, this is what makes a rerun after a partial
 * failure safe -- without it, every failure after the first successful
 * platform publish needs a human to work out what already landed.
 */
export async function isPublished(
  pkgName,
  version,
  { execFile: execFileFn = execFile } = {},
) {
  try {
    await execFileFn("npm", [
      "view",
      `${pkgName}@${version}`,
      "version",
      ...REGISTRY_PINS,
    ]);
    return true;
  } catch (error) {
    // Only npm's own "not there" is absence: E404 for an unknown package,
    // "No match found for version" for an unknown version of a known one
    // (both measured on npm 12.1.0). Anything else -- ETIMEDOUT, a 5xx, a
    // missing npm -- is an unanswered question, and reading it as absent
    // turns the pre-flight that relies on this into a no-op (lore-cli,
    // LCLI-621).
    const text = `${error?.stderr ?? ""}\n${error?.message ?? ""}`;
    if (/\bE404\b|\b404 Not Found\b|No match found for version/.test(text))
      return false;
    throw new Error(
      `could not tell whether ${pkgName}@${version} is on the registry: ${text.trim().split("\n")[0]}`,
    );
  }
}

// QCLI-366 review: an already-published package is skipped only when npm
// holds the qualified tarball's bytes. Lives beside the post-publish check
// that uses the same comparison (QCLI-368); re-exported for the tests.
export { registryHoldsTarball };

/**
 * The publish sequence, with every side effect injected so the gate can be
 * tested by making it fail on purpose (QCLI-299 AC#6).
 *
 * The ordering guarantee this provides is the one the old comment claimed and
 * the old code could not deliver: the wrapper is not published until a read
 * confirms every platform package RESOLVES, not merely that its write
 * returned success. Write order cannot produce visibility order, and on
 * 0.7.0 the two disagreed in four of six positions.
 *
 * A failed gate returns rather than throws, and leaves the wrapper
 * unpublished. That is the whole point: with no wrapper on the registry at
 * this version, there is nothing advertising an optionalDependency that does
 * not resolve, so the failure mode is a release that did not happen instead
 * of one that installs and leaves no binary.
 */
export async function publishPlatformsThenWrapper({
  platforms,
  wrapper,
  alias,
  publish,
  alreadyPublished,
  gate,
  log = () => {},
}) {
  const platformNames = platforms.map((target) => target.name);
  for (const target of platforms) {
    if (await alreadyPublished(target.name)) {
      log(`${target.name} ... skip (already on the registry at this version)`);
      continue;
    }
    await publish(target);
  }

  log(
    `\nGating the wrapper publish on all ${platforms.length} platform packages resolving` +
      " for a consumer -- not on their writes having returned success...",
  );
  const visibility = await gate(platformNames);
  if (!visibility.ok)
    return { ok: false, wrapperPublished: false, visibility, platformNames };

  if (await alreadyPublished(wrapper.name))
    log(`${wrapper.name} ... skip (already on the registry at this version)`);
  else await publish(wrapper);
  if (!alias)
    return { ok: true, wrapperPublished: true, visibility, platformNames };

  // OTSK-594 / DEC-317 (a1) clause 1: the same rule one level up. The alias
  // pins the module exactly, so it is not published until a consumer-side read
  // confirms the MODULE resolves at that version, not merely that its write
  // returned. An alias on the registry ahead of a visible module installs and
  // leaves no `tasks` binary; a failed gate leaves the alias unpublished, so
  // nothing advertises a module version that does not resolve.
  log(
    `\nGating the alias publish on ${wrapper.name}@${wrapper.version} resolving for a consumer -- not on its write having returned success...`,
  );
  const moduleVisibility = await gate([wrapper.name], wrapper.version);
  if (!moduleVisibility.ok)
    return {
      ok: false,
      stage: "module",
      wrapperPublished: true,
      aliasPublished: false,
      visibility,
      moduleVisibility,
      platformNames,
    };
  if (await alreadyPublished(alias.name))
    log(`${alias.name} ... skip (already on the registry at this version)`);
  else await publish(alias);
  return {
    ok: true,
    wrapperPublished: true,
    aliasPublished: true,
    visibility,
    moduleVisibility,
    platformNames,
  };
}

/**
 * OTSK-594: the alias stages with the launcher. The bundle builder makes the two
 * staged versions equal, so a difference here means a builder defect, and it
 * becomes a refused publish rather than a mismatched pair on the registry.
 * Returns the alias's own staged version, which is the one it publishes at.
 */
export function requireAliasStagedWithLauncher(metadata) {
  const launcher = metadata?.launcher?.stagedVersion;
  const alias = metadata?.alias?.stagedVersion;
  if (typeof alias !== "string" || !alias)
    throw new Error(
      "refusing to publish: the bundle records no alias.stagedVersion; it predates the quest alias (OTSK-594)",
    );
  if (alias !== launcher)
    throw new Error(
      `refusing to publish: alias.stagedVersion ${JSON.stringify(alias)} differs from launcher.stagedVersion ${JSON.stringify(launcher)}; they stage together`,
    );
  return alias;
}

/**
 * Per-package state for everything the gate could not confirm, read from the
 * public registry at the moment of the failure rather than asserted from what
 * npm said earlier in the run.
 */
export async function describeUnresolvedPackages(
  names,
  version,
  { classify = classifyVersion, ...options } = {},
) {
  const lines = [];
  const states = {};
  for (const name of names) {
    const classification = await classify(name, version, options);
    states[name] = classification.state;
    lines.push(...describeVersionState(name, version, classification));
  }
  return { lines, states };
}

/**
 * Everything after the writes, with every read injected so the wrapper's
 * consumer-side check can be driven to fail on purpose (QCLI-304). The success
 * line prints only on the last path through here, after a plain anonymous
 * read resolves the wrapper -- never on a write returning success, and never
 * on the publishing client's own read, which sees a write early (0.7.1: about
 * a minute before the first public read did).
 *
 * Returns `{ ok, stage }`, naming the check that stopped it: `receipt`,
 * `bundle`, `wrapper`, or `verified`.
 */
export async function verifyPublishedRelease({
  version,
  receipt,
  receiptPath,
  wrapperName,
  // QCLI-399: the launcher stages at its own X-rc.N, not at the platforms' X.
  wrapperVersion = version,
  verifyBundle,
  waitForReceipt = waitForPublished,
  // Passed through to the consumer gate: `fetchImpl`, `now`, `sleep` and so on.
  // A `read` in here is ignored, so a test drives the real anonymous read.
  consumerOptions = {},
  describeUnresolved = describeUnresolvedPackages,
  log = console.log,
  logError = console.error,
}) {
  log(
    "\nWaiting for the registry to serve what was just published. npm's write already succeeded; its read API can lag behind it by minutes...",
  );
  const wait = await waitForReceipt(receipt, version);
  if (!wait.ok) {
    if (wait.timedOut) {
      // What this used to say -- "npm ALREADY CONFIRMED this publish
      // succeeded above, this is registry lag, not a failed release" -- was
      // an assertion the script had not verified at the moment it printed
      // it, and on 0.7.0 it was wrong about the one package that decided
      // whether the release shipped. The unpublish warning stays: that half
      // is protecting against a genuinely destructive action.
      logError(
        `\nThe registry still does not reflect every published byte after ${wait.attempts} check(s) across the full wait window.\n` +
          "npm's write returned success for every package above. That is NOT evidence the release is fine --\n" +
          "a version can be accepted into a STAGED state: reserved, non-public, and awaiting a 2FA approval.\n" +
          "Nor is it evidence of failure: on 0.9.0 a package that had landed stayed invisible for minutes.\n" +
          "Do NOT run npm unpublish.\n\nPer-package state, read from the public registry just now:",
      );
      const { lines } = await describeUnresolved(
        receipt.platforms.map((entry) => entry.packageName),
        version,
      );
      const { lines: wrapperLines } = await describeUnresolved(
        [wrapperName],
        wrapperVersion,
      );
      for (const line of [...lines, ...wrapperLines]) logError(line);
      logError(
        "\nOnce every line above reads public, re-run just the verification:\n" +
          `  node scripts/qualification/native-execution-receipt.mjs --verify-published ${version} --receipt ${receiptPath}\n`,
      );
    } else {
      logError(
        `\nReceipt does not describe the bytes published as ${version}:`,
      );
    }
    for (const problem of wait.problems) logError(`  - ${problem}`);
    return { ok: false, stage: "receipt" };
  }
  // QCLI-368: the executables matching is not the tarballs matching. Only
  // the whole-tarball comparison sees a difference outside the binary.
  const served = await verifyBundle(version);
  if (!served.ok) {
    logError(
      `\nnpm does not serve the qualified bundle for ${version}. Do NOT run npm unpublish.`,
    );
    for (const problem of served.problems) logError(`  - ${problem}`);
    return { ok: false, stage: "bundle" };
  }
  // QCLI-350: neither check above is a consumer's read of the wrapper.
  // waitForPublished verifies the platforms against the receipt, and the
  // integrity comparison goes through the publishing npm client, which reads
  // early. On 0.9.0 the old success line printed while an anonymous read
  // of the wrapper still returned 404.
  log(
    `\nConfirming ${wrapperName}@${wrapperVersion} resolves for a consumer, with the same anonymous read that gated the platform packages...`,
  );
  // `read` is dropped so the wrapper is always checked by the plain HTTPS read.
  const { read: _read, ...gateOptions } = consumerOptions;
  const wrapperVisibility = await waitForConsumerVisibility(
    [wrapperName],
    wrapperVersion,
    gateOptions,
  );
  if (!wrapperVisibility.ok) {
    logError(
      `\n${wrapperName}@${wrapperVersion} does not resolve for a consumer after ${wrapperVisibility.attempts} check(s) across the full wait window.\n` +
        "Its publish returned success and npm's own client reads it with the qualified integrity, so this is\n" +
        "NOT a verified release yet. Do NOT run npm unpublish.\n\nState, read from the public registry just now:",
    );
    const { lines } = await describeUnresolved([wrapperName], wrapperVersion);
    for (const line of lines) logError(line);
    return { ok: false, stage: "wrapper" };
  }
  log(
    describeVerifiedRelease({
      version,
      wrapperName,
      wrapperVersion,
      platformCount: receipt.platforms.length,
      receiptChecks: wait.attempts,
      wrapperPublishedAt:
        wrapperVisibility.lastSeen?.[wrapperName]?.publishedAt ?? null,
    }),
  );
  return { ok: true, stage: "verified" };
}

/**
 * The success line, which names each object beside the check that verified
 * it (QCLI-350). It used to read "@opum-ai/quest <v> published and verified
 * (N checks)" while the N checks were of the six platform packages against
 * the receipt, not of the wrapper it named.
 */
export function describeVerifiedRelease({
  version,
  wrapperName,
  wrapperVersion = version,
  platformCount,
  receiptChecks,
  wrapperPublishedAt,
}) {
  return [
    `Staged ${version}: the ${platformCount} platform packages at ${version} and ${wrapperName}@${wrapperVersion}, under the ${STAGE_TAG} dist-tag. latest is unmoved until scripts/promote-release.mjs runs, which publishes ${wrapperName}@${version} itself. Verified:`,
    `  - the ${platformCount} platform packages match the qualification receipt (${receiptChecks} registry check${receiptChecks === 1 ? "" : "s"})`,
    `  - all ${platformCount + 1} tarballs npm serves are byte-identical to the qualified bundle`,
    `  - ${wrapperName}@${wrapperVersion} resolves for an anonymous consumer${wrapperPublishedAt ? ` (published ${wrapperPublishedAt})` : ""}`,
  ].join("\n");
}

/**
 * The 409 probe, behind an explicit operator flag.
 *
 * Staged and never-landed are indistinguishable by reading -- a stage is
 * invisible to the credential that created it -- and the only thing that
 * separates them is attempting the publish again. That costs a write, so it
 * is the operator's decision to make and not a poll's.
 */
export async function diagnoseStaged(target, { publish }) {
  try {
    await publish(target);
    return { state: "was-absent-now-published", detail: null };
  } catch (error) {
    return {
      state: classifyPublishError(error),
      detail: String(error?.stderr ?? error?.message ?? error).slice(0, 600),
    };
  }
}

/**
 * OTSK-514: the GitHub Release for a version is cut from the `## <version>`
 * section of CHANGELOG.md at the release commit, so that section must exist
 * there -- with notes, and exactly once (QCLI-499: 0.14.1 was tagged and
 * staged with no 0.14.1 heading, and the refusal came only at promote time).
 * A placeholder or heading-only section is not notes (hasNotes, OTSK-686 N3).
 * A second heading for the version refuses: only the first reaches the
 * release. Notes left under "## Unreleased" beside the filled section are a
 * warning, not a refusal. The full explanation is the package-and-release
 * runbook, step 5.
 *
 * `changelogRead` is `{ ok: true, text }` or `{ ok: false, error }`. A failed
 * read refuses too -- fail closed, never assume the section is there.
 * Refusals name the missing `## <version>` heading and the commit.
 */
export function checkChangelogHeading({ version, commit, changelogRead }) {
  if (
    !changelogRead ||
    changelogRead.ok !== true ||
    typeof changelogRead.text !== "string"
  ) {
    const error = changelogRead?.error ?? "the read returned no text";
    return {
      ok: false,
      problem: `CHANGELOG.md could not be read at commit ${commit} (${error}); refusing rather than assuming the "## ${version}" section exists`,
    };
  }
  const headings = changelogVersionHeadings(changelogRead.text, version);
  if (headings.length > 1)
    return {
      ok: false,
      problem: `CHANGELOG.md at commit ${commit} carries ${headings.length} "## ${version}" headings; only the first reaches the GitHub Release, so merge them and leave exactly one`,
    };
  const section = changelogSection(changelogRead.text, version);
  if (!section)
    return {
      ok: false,
      problem: `CHANGELOG.md at commit ${commit} has no "## ${version}" section (the heading is absent or fenced, or the section is empty); rename "## Unreleased" to "## ${version}" so it carries the release notes`,
    };
  if (!hasNotes(section.body))
    return {
      ok: false,
      problem: `CHANGELOG.md at commit ${commit} has a "## ${version}" section with no notes (a placeholder or headings are not notes); add the notes there, or rename "## Unreleased" to "## ${version}" and delete the empty section`,
    };
  const leftover = changelogSection(changelogRead.text, "Unreleased");
  return {
    ok: true,
    problem: null,
    message: `CHANGELOG.md at ${commit.slice(0, 7)} carries the "## ${version}" section with notes.`,
    warning:
      leftover !== null && hasNotes(leftover.body)
        ? `notes are also left under "## Unreleased" beside the filled "## ${version}" section; move them into the version section, or they will not reach the release notes`
        : null,
  };
}

/**
 * Reads CHANGELOG.md at `commit` through git (`git show <commit>:CHANGELOG.md`),
 * never from the working tree, so an uncommitted heading cannot satisfy the
 * check for a commit that lacks it. A failed git read comes back as
 * `{ ok: false, error }` with its first stderr line, never thrown.
 */
export async function readChangelogAt(
  commit,
  { execFile: execFileFn = execFile, cwd = root } = {},
) {
  try {
    const { stdout } = await execFileFn(
      "git",
      ["show", `${commit}:CHANGELOG.md`],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    return { ok: true, text: stdout };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return { ok: false, error: detail || "git show failed" };
  }
}

/** Reads CHANGELOG.md at `commit` and returns the heading verdict (OTSK-514). */
export async function requireChangelogHeading({
  version,
  commit,
  read = () => readChangelogAt(commit),
} = {}) {
  return checkChangelogHeading({
    version,
    commit,
    changelogRead: await read(),
  });
}

/**
 * OTSK-286 / opum-doc rulings 2026-12-20 B and DEC-343 (6): a fail-closed
 * release-path check that CHANGELOG.md at the release commit carries notes
 * for this release, and that the CHANGELOG did not stay unchanged while a
 * shipped path changed since the previous release.
 *
 * The baseline is the newest v<semver> tag reachable from HEAD. Under ruling
 * B(4) the baseline tag is proof that the tags were fetched and the name in
 * the message; the NOTES check compares nothing against it. With no such tag
 * the check refuses by name: tags were not fetched or have been lost. A
 * non-empty "## Unreleased" section, or a non-empty section for the
 * package.json version, satisfies the notes check; notes-free template text
 * is not notes (the same hasNotes rule as OTSK-686 N3).
 *
 * DEC-343 (6) adds the staleness rule: once the baseline tag is resolved, if
 * any commit in <baseline>..HEAD touches a shipped path and CHANGELOG.md is
 * unchanged between them (`git diff --quiet <baseline> HEAD -- CHANGELOG.md`
 * reports no change), refuse by name -- CHANGELOG.md unchanged since
 * <baseline> while shipped paths changed. The shipped paths are read from
 * HEAD (opum-doc widening ruling of 2026-12-20, A: "in addition to", not "in
 * place of"): `src/`, the root package.json `files` paths, the root
 * package.json itself, and every npm/<pkg>/package.json with its own `files`
 * paths. That rule DOES compare against a tag, so its baseline is the newest
 * reachable v<semver> tag OTHER than the release's own v<package.json
 * version> tag: at a tag dispatch HEAD IS the release tag, so including it
 * would make the range empty and pass vacuously; on the local route before
 * tagging the own tag does not exist yet. With no earlier tag it refuses,
 * fail closed -- as it does when package.json or an npm package manifest is
 * unreadable, when the root `files` list is missing or empty, when no
 * npm/<pkg>/package.json manifest is found at HEAD, or when a root
 * `optionalDependencies` package has no npm/<pkg>/package.json declaring it.
 * No note content is parsed (accepted as the ruling's deliberate trade: any
 * byte change to CHANGELOG.md clears the staleness check).
 */

const RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** The X.Y.Z of a `v<semver>` release tag, or null for any other name. */
export function releaseTagVersion(tag) {
  const match = RELEASE_TAG.exec(tag);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

/** `left` against `right` by semver: negative, zero, positive. */
export function compareReleaseVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** The newest `v<semver>` tag in `tags` by semver, or null. */
export function newestReleaseTag(tags) {
  let best = null;
  for (const tag of tags) {
    const version = releaseTagVersion(tag);
    if (version === null) continue;
    if (best === null || compareReleaseVersions(version, best.version) > 0)
      best = { tag, version };
  }
  return best;
}

/**
 * The tag the DEC-343 (6) staleness comparison runs from: the newest
 * reachable `v<semver>` tag OTHER than the release's own
 * `v<package.json version>` tag. At a tag dispatch HEAD IS that tag, so
 * excluding it is what leaves the work since the previous release inside
 * `<previous>..HEAD`; before tagging the own tag is not there anyway.
 */
export function previousReleaseTag(tags, version) {
  return newestReleaseTag(tags.filter((tag) => tag !== `v${version}`));
}

/**
 * The shipped paths whose change makes a release's CHANGELOG stale, read from
 * HEAD (opum-doc widening ruling of 2026-12-20, A: "in addition to", not "in
 * place of"): `src/`, the root package.json `files` paths, the root
 * package.json itself, and every `npm/<pkg>/package.json` with its own
 * `files` paths (prefixed by its directory). Every manifest is read at
 * `commit` through git, never from the working tree. Fail closed by name: an
 * unreadable or unparsable root package.json, a root `files` that is missing
 * or empty, a malformed `optionalDependencies` field, an unreadable or
 * unparsable npm package manifest, a malformed `files` field, no
 * npm/<pkg>/package.json manifests at all, or a root `optionalDependencies`
 * package name that no npm/<pkg>/package.json declares (matched by each
 * manifest's `name`) comes back as `{ ok: false, error }`.
 */
export async function readShippedPaths(
  commit,
  { execFile: execFileFn = execFile, cwd = root } = {},
) {
  const firstLine = (error) =>
    String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
  const show = async (file) => {
    try {
      const { stdout } = await execFileFn(
        "git",
        ["show", `${commit}:${file}`],
        { cwd, maxBuffer: 16 * 1024 * 1024 },
      );
      return { ok: true, text: stdout };
    } catch (error) {
      return { ok: false, error: firstLine(error) || "git show failed" };
    }
  };
  const parseManifest = (text) => {
    try {
      const manifest = JSON.parse(text);
      return manifest &&
        typeof manifest === "object" &&
        !Array.isArray(manifest)
        ? { ok: true, manifest }
        : { ok: false, error: "not a JSON object" };
    } catch {
      return { ok: false, error: "not valid JSON" };
    }
  };
  const paths = new Set(["src", "package.json"]);

  const rootRead = await show("package.json");
  if (!rootRead.ok)
    return {
      ok: false,
      error: `root package.json at ${commit} could not be read (${rootRead.error})`,
    };
  const rootParsed = parseManifest(rootRead.text);
  if (!rootParsed.ok)
    return {
      ok: false,
      error: `root package.json at ${commit} is ${rootParsed.error}`,
    };
  const rootFiles = rootParsed.manifest.files;
  if (
    !Array.isArray(rootFiles) ||
    rootFiles.length === 0 ||
    !rootFiles.every((one) => typeof one === "string" && one.trim() !== "")
  )
    return {
      ok: false,
      error: `root package.json at ${commit} has a missing or empty "files" list; the shipped-path staleness trigger is read from it, so refusing rather than assuming what ships`,
    };
  for (const file of rootFiles) paths.add(file);
  const optionalDependencies = rootParsed.manifest.optionalDependencies;
  if (
    optionalDependencies !== undefined &&
    (optionalDependencies === null ||
      typeof optionalDependencies !== "object" ||
      Array.isArray(optionalDependencies))
  )
    return {
      ok: false,
      error: `root package.json at ${commit} has a malformed "optionalDependencies" field; refusing rather than assuming which npm packages ship`,
    };

  let npmList;
  try {
    const { stdout } = await execFileFn(
      "git",
      ["ls-tree", "-r", "--name-only", commit, "--", "npm"],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    npmList = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  } catch (error) {
    return {
      ok: false,
      error: `could not list the npm package manifests at ${commit} (${firstLine(error) || "git ls-tree failed"}); refusing rather than assuming which packages ship`,
    };
  }
  const npmManifests = npmList.filter((one) =>
    /^npm\/[^/]+\/package\.json$/.test(one),
  );
  if (npmManifests.length === 0)
    return {
      ok: false,
      error: `no npm/*/package.json manifests were found at ${commit} (npm/ is absent or holds none); refusing rather than assuming no npm package ships`,
    };
  const declaredNames = new Set();
  for (const file of npmManifests) {
    paths.add(file);
    const read = await show(file);
    if (!read.ok)
      return {
        ok: false,
        error: `${file} at ${commit} could not be read (${read.error}); refusing rather than assuming what it ships`,
      };
    const parsed = parseManifest(read.text);
    if (!parsed.ok)
      return {
        ok: false,
        error: `${file} at ${commit} is ${parsed.error}; refusing rather than assuming what it ships`,
      };
    const files = parsed.manifest.files;
    if (files !== undefined && !Array.isArray(files))
      return {
        ok: false,
        error: `${file} at ${commit} has a malformed "files" field; refusing rather than assuming what it ships`,
      };
    const dir = file.slice(0, file.lastIndexOf("/") + 1);
    for (const one of files ?? []) {
      if (typeof one !== "string" || one.trim() === "")
        return {
          ok: false,
          error: `${file} at ${commit} has a malformed "files" entry; refusing rather than assuming what it ships`,
        };
      paths.add(`${dir}${one}`);
    }
    if (typeof parsed.manifest.name === "string")
      declaredNames.add(parsed.manifest.name);
  }
  for (const name of Object.keys(optionalDependencies ?? {}))
    if (!declaredNames.has(name))
      return {
        ok: false,
        error: `root package.json at ${commit} lists ${name} in optionalDependencies, but no npm/*/package.json at ${commit} declares that package name; refusing rather than assuming its manifest exists`,
      };
  return { ok: true, paths: [...paths] };
}

/**
 * What changed between `baseline` and `commit` for the DEC-343 (6) staleness
 * rule: the commits in `<baseline>..<commit>` that touch a shipped path
 * (readShippedPaths at HEAD; empty means nothing shipped changed), and
 * whether CHANGELOG.md differs between them (`git diff --quiet <baseline>
 * <commit> -- CHANGELOG.md`: exit 0 means no change, exit 1 means a change,
 * anything else is an error). A git failure, or a manifest that cannot be
 * read, comes back as `{ ok: false, error }` -- never thrown, never read as
 * "unchanged".
 */
export async function readReleaseStaleness(
  baseline,
  commit,
  {
    execFile: execFileFn = execFile,
    cwd = root,
    readShipped = () => readShippedPaths(commit, { execFile: execFileFn, cwd }),
  } = {},
) {
  try {
    const shipped = await readShipped();
    if (
      !shipped ||
      shipped.ok !== true ||
      !Array.isArray(shipped.paths) ||
      shipped.paths.length === 0
    )
      return {
        ok: false,
        error: shipped?.error ?? "no shipped paths were read",
      };
    const { stdout } = await execFileFn(
      "git",
      ["rev-list", `${baseline}..${commit}`, "--", ...shipped.paths],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    const shippedCommits = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    let changelogChanged = true;
    try {
      await execFileFn(
        "git",
        ["diff", "--quiet", baseline, commit, "--", "CHANGELOG.md"],
        { cwd },
      );
      changelogChanged = false;
    } catch (error) {
      if (error?.code === 1) changelogChanged = true;
      else throw error;
    }
    return { ok: true, shippedCommits, changelogChanged };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return { ok: false, error: detail || "git comparison failed" };
  }
}

/** `v<semver>` tags reachable from `commit`, through git's own reachability. */
export async function readReachableReleaseTags(
  commit,
  { execFile: execFileFn = execFile, cwd = root } = {},
) {
  try {
    const { stdout } = await execFileFn(
      "git",
      ["tag", "--merged", commit, "--list", "v*"],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    return {
      ok: true,
      tags: stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return { ok: false, error: detail || "git tag failed" };
  }
}

function changelogHasNotesFor(changelog, heading) {
  const section = changelogSection(changelog, heading);
  return section !== null && hasNotes(section.body);
}

/**
 * Pure verdict for OTSK-286. `tagsRead` is `{ ok: true, tags }` or
 * `{ ok: false, error }`; `changelogRead` is OTSK-514's ChangelogRead;
 * `stalenessRead` is readReleaseStaleness's result (or null/undefined when it
 * was not read, which refuses: fail closed).
 */
export function checkReleaseChangelogBaseline({
  version,
  commit,
  tagsRead,
  changelogRead,
  stalenessRead,
}) {
  const failed = (problem, baseline = null, previous = null) => ({
    ok: false,
    problem,
    message: null,
    baseline,
    previous,
  });
  if (!tagsRead || tagsRead.ok !== true || !Array.isArray(tagsRead.tags))
    return failed(
      `could not list release tags reachable from HEAD at ${commit} (${tagsRead?.error ?? "the read returned no tags"}); refusing rather than assuming a baseline`,
    );
  const baseline = newestReleaseTag(tagsRead.tags);
  if (baseline === null)
    return failed(
      `no release tag reachable from HEAD at ${commit}: the baseline is the newest v<semver> tag reachable from HEAD, so tags were not fetched or have been lost; refusing -- run \`git fetch --tags\` in the release clone`,
    );
  if (
    !changelogRead ||
    changelogRead.ok !== true ||
    typeof changelogRead.text !== "string"
  )
    return failed(
      `CHANGELOG.md could not be read at commit ${commit} (${changelogRead?.error ?? "the read returned no text"}); refusing rather than assuming notes exist`,
      baseline,
    );
  const unreleased = changelogHasNotesFor(changelogRead.text, "Unreleased");
  const versioned = changelogHasNotesFor(changelogRead.text, version);
  if (!unreleased && !versioned)
    return failed(
      `CHANGELOG.md at commit ${commit} has neither a non-empty "## Unreleased" section nor a non-empty "## ${version}" section (release baseline ${baseline.tag}); notes-free template text is not notes -- rename "## Unreleased" to "## ${version}" and add the notes`,
      baseline,
    );
  // DEC-343 (6): the staleness comparison runs from the previous release tag,
  // never from the release's own tag (at a tag dispatch HEAD IS that tag, so
  // the range would be empty and pass vacuously). No earlier tag refuses.
  const previous = previousReleaseTag(tagsRead.tags, version);
  if (previous === null)
    return failed(
      `no release tag reachable from HEAD at ${commit} other than the release's own tag v${version}: the staleness comparison baseline is the newest v<semver> tag reachable from HEAD other than v${version}, and none exists; refusing rather than comparing against nothing`,
      baseline,
    );
  if (
    !stalenessRead ||
    stalenessRead.ok !== true ||
    !Array.isArray(stalenessRead.shippedCommits) ||
    typeof stalenessRead.changelogChanged !== "boolean"
  )
    return failed(
      `could not compare the shipped paths and CHANGELOG.md between ${previous.tag} and ${commit} (${stalenessRead?.error ?? "the comparison returned nothing"}); refusing rather than assuming the CHANGELOG is current`,
      baseline,
      previous,
    );
  if (
    stalenessRead.shippedCommits.length > 0 &&
    stalenessRead.changelogChanged === false
  )
    return failed(
      `CHANGELOG.md unchanged since ${previous.tag} while shipped paths changed (${stalenessRead.shippedCommits.length} commit(s) in ${previous.tag}..${commit} touch src/, the package.json files paths, package.json or an npm/*/package.json with its files paths); refusing: add a CHANGELOG.md entry for this release`,
      baseline,
      previous,
    );
  const heading = unreleased ? "## Unreleased" : `## ${version}`;
  return {
    ok: true,
    problem: null,
    message: `CHANGELOG.md at ${commit.slice(0, 7)} carries a non-empty "${heading}" section (release baseline ${baseline.tag}; staleness compared ${previous.tag}..${commit.slice(0, 7)}).`,
    baseline,
    previous,
  };
}

/** Reads tags, CHANGELOG.md and the shipped-path staleness comparison at `commit`. */
export async function requireReleaseChangelogBaseline({
  version,
  commit,
  cwd = root,
  readTags = () => readReachableReleaseTags(commit, { cwd }),
  readChangelog = () => readChangelogAt(commit, { cwd }),
  readStaleness = (baseline, head) =>
    readReleaseStaleness(baseline, head, { cwd }),
} = {}) {
  const tagsRead = await readTags();
  const changelogRead = await readChangelog();
  const previous =
    tagsRead?.ok === true && Array.isArray(tagsRead.tags)
      ? previousReleaseTag(tagsRead.tags, version)
      : null;
  const stalenessRead =
    previous === null ? null : await readStaleness(previous.tag, commit);
  return checkReleaseChangelogBaseline({
    version,
    commit,
    tagsRead,
    changelogRead,
    stalenessRead,
  });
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
  const dryRun = !argv.includes("--publish");
  const otp = flag("--otp");
  const receiptPath = flag("--receipt");
  const qualificationRun = flag("--qualification-run");
  // Opt-in, because the thing it does that a read cannot is WRITE: it
  // re-attempts the publish so that a 409 can say "staged" out loud.
  const diagnoseStagedRequested = argv.includes("--diagnose-staged");

  const version = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ).version;
  const commit = (
    await execFile("git", ["rev-parse", "HEAD"], { cwd: root })
  ).stdout.trim();

  // QCLI-386, constitution Article 3.6: lore and quest publish at one
  // version or not at all. First, and in dry runs too, because a mismatched
  // pair is a release that must not happen whatever else is in order.
  const parity = await requireVersionParity({ version });
  if (!parity.ok) {
    console.error(`Refusing to publish ${version}: ${parity.problem}`);
    process.exit(1);
  }
  console.log(parity.message);

  // OTSK-514: the GitHub Release for this version is cut from the
  // `## <version>` section of CHANGELOG.md at THIS commit. A tag whose
  // CHANGELOG lacks that heading cannot produce release notes, so refuse here
  // -- before the receipt, qualification, any credential read or any npm call
  // -- and in dry runs too, so a dry run answers "would this publish".
  const changelog = await requireChangelogHeading({ version, commit });
  if (!changelog.ok) {
    console.error(`Refusing to publish ${version}: ${changelog.problem}`);
    process.exit(1);
  }
  if (changelog.warning) console.warn(changelog.warning);
  console.log(changelog.message);

  // OTSK-286 / opum-doc ruling 2026-12-20 B: the release-path CHANGELOG
  // baseline gate -- a reachable v<semver> tag must exist, and CHANGELOG.md
  // at this commit must carry a non-empty "## Unreleased" or "## <version>"
  // section. Runs before the receipt, qualification, any credential read or
  // npm call, and in dry runs too.
  const notes = await requireReleaseChangelogBaseline({ version, commit });
  if (!notes.ok) {
    console.error(`Refusing to publish ${version}: ${notes.problem}`);
    process.exit(1);
  }
  console.log(notes.message);

  // OTSK-770: changes/<version>.json must list every task whose change
  // touches src/ since the previous release, with its changelog line or a
  // reason it is not for users. The same function the release gate runs.
  const changes = await requireReleaseChanges({ version, commit });
  if (!changes.ok) {
    console.error(`Refusing to publish ${version}: ${changes.problem}`);
    process.exit(1);
  }
  for (const warning of changes.warnings) console.warn(warning);
  console.log(changes.message);

  // Same gate as CI: the receipt must bind THIS commit and version, and every
  // digest is re-derived from the artifact on disk rather than trusted.
  if (!receiptPath)
    throw new Error(
      "--receipt <path> is required: publishing without a native-execution receipt is the failure this tooling exists to prevent",
    );
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  // OTSK-712: the receipt must be the one made by the release tag's run, not
  // a dev dispatch at the same commit and version.
  const gate = await validateReceipt(receipt, {
    commit,
    version,
    ref: `refs/tags/v${version}`,
  });
  if (!gate.ok) {
    console.error(`Refusing to publish ${version} at ${commit.slice(0, 7)}:`);
    for (const problem of gate.problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(
    `Receipt binds ${version} at ${commit.slice(0, 7)} across all six platforms.`,
  );

  // QCLI-366: the opum-cli-e2e gate, in dry runs as well as real ones, so a
  // dry run answers "would this publish" rather than a weaker question.
  if (!qualificationRun)
    throw new Error(
      "--qualification-run <id> is required: the prepublication-qualification run on the release tag whose quest-candidate-bundle is published, and which opum-cli-e2e's receipt must name",
    );
  const bundleDir = await mkdtemp(join(tmpdir(), "quest-publish-bundle-"));
  const qualified = await qualifyBundle({
    runId: qualificationRun,
    commit,
    version,
    into: bundleDir,
  });
  if (!qualified.ok) {
    console.error(
      `Refusing to publish ${version} at ${commit.slice(0, 7)}: no opum-cli-e2e qualification receipt binds these bytes (ADR harden-fleet-ci...-unqualified-publication, ruling 3).`,
    );
    for (const problem of qualified.problems) console.error(`  - ${problem}`);
    console.error(
      "An override is honoured only when opum-cli-e2e writes it into the receipt itself; there is no flag or variable for it here.",
    );
    await rm(bundleDir, { recursive: true, force: true });
    process.exit(1);
  }
  if (qualified.override)
    console.log(describeOverride(qualified.override, qualified.source));
  // QCLI-399: the launcher stages at its rc version; the X launcher in the
  // bundle's final/ is published only by scripts/promote-release.mjs.
  const launcherVersion = qualified.launcher.stagedVersion;
  const aliasVersion = requireAliasStagedWithLauncher(
    qualified.bundle.metadata,
  );
  console.log(
    `opum-cli-e2e receipt ${qualified.source} binds ${version} at ${commit.slice(0, 7)}, run ${qualificationRun}, and all ${Object.keys(qualified.bundle.tarballs).length} staged tarballs, the launcher at ${launcherVersion}. Staging those files byte-for-byte.`,
  );
  const tarballFor = (name, atVersion) =>
    join(qualified.bundle.directory, tarballName(name, atVersion));

  const { token, source, keychain } = await resolveToken();
  let tempNpmrcDir;
  let envOverrides = {};
  if (token) {
    const shape = tokenShape(token);
    if (source === "NPM_TOKEN" && keychain.state !== "absent")
      console.log(
        `Auth: NPM_TOKEN used because ${describeKeychainState(keychain)}.`,
      );
    console.log(
      `Auth: using a token from ${source} (length=${shape.length} prefix=${shape.prefix} whitespace=${shape.hasWhitespace ? "YES" : "no"}); ~/.npmrc left untouched.`,
    );
    if (!isValidGranularTokenShape(shape))
      throw new Error(
        `Refusing to publish: the credential from ${source} does not look like an npm granular access token (expected length=40 prefix=npm_ no internal whitespace; got length=${shape.length} prefix=${shape.prefix} whitespace=${shape.hasWhitespace ? "yes" : "no"}). An npm PUT to an unauthorised package returns 404, indistinguishable from a permissions problem -- this is very likely the actual cause of one. Fix the stored value before retrying; the value itself is never logged.`,
      );
    tempNpmrcDir = await mkdtemp(join(tmpdir(), "quest-publish-npmrc-"));
    const npmrcPath = join(tempNpmrcDir, ".npmrc");
    await writeFile(npmrcPath, `//registry.npmjs.org/:_authToken=${token}\n`);
    envOverrides = { npm_config_userconfig: npmrcPath };
  } else {
    console.log(
      `Auth: no token from the Keychain or NPM_TOKEN -- ${describeKeychainState(keychain)}. Falling back to the interactive npm login session, where each publish call needs --otp.`,
    );
    if (!dryRun && !otp)
      throw new Error(
        keychain.state === "locked"
          ? `No usable token: ${describeKeychainState(keychain)}. Passing --otp <code> instead publishes through the interactive npm login session.`
          : "--otp <code> is required for a real publish when no token is configured; the account has 2FA and npm will reject the write without one",
      );
  }

  try {
    // Every target publishes the qualified archive, never the package
    // directory: `npm publish <dir>` repacks the working tree, and those bytes
    // are not the ones the receipt binds (QCLI-368).
    const platforms = REQUIRED_PLATFORMS.map((platform) => ({
      name: `@opum-ai/tasks-${platform}`,
      cwd: root,
      version,
      tarball: tarballFor(`@opum-ai/tasks-${platform}`, version),
    }));
    const wrapper = {
      name: "@opum-ai/tasks",
      cwd: root,
      version: launcherVersion,
      tarball: tarballFor("@opum-ai/tasks", launcherVersion),
    };

    const alias = {
      name: ALIAS,
      cwd: root,
      version: aliasVersion,
      tarball: tarballFor(ALIAS, aliasVersion),
    };

    const publish = async (target) => {
      const options = {
        dryRun,
        // A stored token bypasses the interactive OTP requirement entirely;
        // sending --otp alongside one is unnecessary, not merely redundant.
        otp: !token ? otp : undefined,
      };
      process.stdout.write(`${target.name} ... `);
      try {
        await runPublish(target.tarball, options, target.cwd, envOverrides);
        console.log(dryRun ? "ok (dry run)" : "published");
      } catch (error) {
        console.log("FAILED");
        console.error(String(error.stderr ?? error.message).slice(0, 600));
        // Stop rather than continue: a partial platform set is worse than
        // none, because the root would resolve to a mix of versions. Safe to
        // stop here specifically because a rerun skips whatever already
        // landed (alreadyPublished below), rather than erroring on it.
        process.exit(1);
      }
    };

    const outcome = await publishPlatformsThenWrapper({
      platforms,
      wrapper,
      alias,
      publish,
      alreadyPublished: async (name) => {
        const target = [...platforms, wrapper, alias].find(
          (candidate) => candidate.name === name,
        );
        if (dryRun || !(await isPublished(name, target.version))) return false;
        const held = await registryHoldsTarball(
          name,
          target.version,
          target.tarball,
        );
        if (!held.ok) {
          console.error(
            `\nRefusing to continue: ${name}@${target.version} is already on the registry, but not as the qualified tarball.\n` +
              `  registry  ${held.actual}\n  qualified ${held.expected}\n` +
              "It was published outside this gate. A version cannot be republished; this needs a new version, not a rerun. Do NOT run npm unpublish.",
          );
          process.exit(1);
        }
        return true;
      },
      gate: (names, atVersion = version) =>
        dryRun
          ? Promise.resolve({ ok: true, attempts: 0, missing: [] })
          : waitForConsumerVisibility(names, atVersion, {
              onProgress: (event) => {
                if (event.state === "visible")
                  console.log(`  resolves for consumers: ${event.name}`);
                else if (event.state === "regressed")
                  console.log(
                    `  STOPPED resolving, back to waiting: ${event.name}`,
                  );
                else if (event.state === "settling")
                  console.log(
                    `  all ${names.length} resolve; holding ${Math.round(event.waitMs / 1000)}s to cover the measured publisher-early lag, then re-reading`,
                  );
              },
            }),
      log: console.log,
    });

    if (!outcome.ok && outcome.stage === "module") {
      const { lines } = await describeUnresolvedPackages(
        outcome.moduleVisibility.missing,
        launcherVersion,
      );
      console.error(
        `\nTHE ALIAS WAS NOT PUBLISHED. ${wrapper.name}@${launcherVersion} did not resolve for a consumer after ${outcome.moduleVisibility.attempts} check(s) across the full wait window.\n` +
          `${ALIAS}@${aliasVersion} is NOT on the registry, so nothing is advertising a module version that does not resolve.\n` +
          "That is this gate working, not a new failure. Do NOT run npm unpublish.\n\nPer-package state, read from the public registry just now:",
      );
      for (const line of lines) console.error(line);
      console.error(
        "\nRe-run this script once the state above is resolved; packages already on the registry are skipped, not re-attempted.",
      );
      process.exit(1);
    }
    if (!outcome.ok) {
      const { lines, states } = await describeUnresolvedPackages(
        outcome.visibility.missing,
        version,
      );
      console.error(
        `\nTHE WRAPPER WAS NOT PUBLISHED. ${outcome.visibility.missing.length} of ${platforms.length} platform packages did not resolve for a consumer` +
          ` after ${outcome.visibility.attempts} check(s) across the full wait window.\n` +
          `@opum-ai/tasks@${launcherVersion} is NOT on the registry, so nothing is advertising an optionalDependency that does not resolve.\n` +
          "That is this gate working, not a new failure: an install inside that window succeeds and leaves no binary.\n" +
          "Do NOT run npm unpublish.\n\nPer-package state, read from the public registry just now:",
      );
      for (const line of lines) console.error(line);
      const ambiguous = Object.entries(states)
        .filter(([, state]) => state === "absent-or-staged")
        .map(([name]) => name);
      if (ambiguous.length && diagnoseStagedRequested) {
        console.error(
          "\n--diagnose-staged: re-attempting the publish to separate staged from never-landed.",
        );
        for (const name of ambiguous) {
          const target = platforms.find((candidate) => candidate.name === name);
          const probe = await diagnoseStaged(target, {
            publish: (candidate) =>
              runPublish(
                candidate.tarball,
                { otp: !token ? otp : undefined },
                candidate.cwd,
                envOverrides,
              ),
          });
          console.error(`  ${name}: ${probe.state}`);
          if (probe.detail) console.error(`      ${probe.detail}`);
        }
      } else if (ambiguous.length) {
        console.error(
          "\nFirst re-run this script without --diagnose-staged after a few minutes: a package that is only SLOW\n" +
            "resolves by then and is skipped. If one still does not resolve, re-run with --diagnose-staged to\n" +
            "separate staged from never-landed by attempting the publish again.",
        );
      }
      console.error(
        "\nRe-run this script once the state above is resolved; packages already on the registry are skipped, not re-attempted.",
      );
      process.exit(1);
    }

    if (dryRun) {
      console.log(
        token
          ? "\nDry run only. Re-run with --publish to publish."
          : "\nDry run only. Re-run with --publish --otp <code> to publish.",
      );
      return;
    }

    const verified = await verifyPublishedRelease({
      version,
      receipt,
      receiptPath,
      wrapperName: wrapper.name,
      wrapperVersion: launcherVersion,
      // QCLI-368: the executables matching is not the tarballs matching.
      verifyBundle: (target) =>
        verifyRegistryHoldsBundle({
          bundleDir,
          version: target,
          launcherVersion,
        }),
    });
    if (!verified.ok) process.exit(1);
  } finally {
    if (tempNpmrcDir) await rm(tempNpmrcDir, { recursive: true, force: true });
    await rm(bundleDir, { recursive: true, force: true });
  }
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

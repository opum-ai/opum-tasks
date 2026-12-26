// The opum-cli-e2e gate on moving `latest` (QCLI-388).
//
// opum-agent ruling A on OPAG-465 (2026-09-27): `latest` moves only on a
// machine-readable verdict that opum-cli-e2e wrote after installing the
// STAGED lore/quest pair from the registry (constitution Article 3 clauses 5
// and 6) -- never on a relayed "it passed". The receipt format is
// opum-cli-e2e's, agreed with quest-cli and lore-cli on their TASK-120
// (opum-ai/opum-cli-e2e#298, receipts/README.md "Pair receipts"), and read
// here exactly as its "What a reader must do" section lists:
//
//   1. kind is opum.pair-qualification-receipt.v1
//   2. verdict is QUALIFIED, or a four-field override (printed verbatim)
//   3. pair.quest.version AND pair.lore.version are the version being
//      promoted -- Article 3.1 gives both the one number -- and
//      pair.quest.commit is what the v<version> tag peels to. npm's gitHead
//      is not read: it records none for a tarball publish, and G3 binds the
//      commit on the release route (OTSK-623 AC1)
//   4. pair.quest.tarballs names exactly the eight archives, and each
//      distIntegrity is what npm serves for that package right now
//   5. (QCLI-399, TASK-126) pair.quest.launcherVersion is <version>-rc.<N>,
//      and the launcher entry is keyed, read and verified at THAT version:
//      the X launcher is not on the registry until promotion publishes it
//
// Steps 6 and 7 -- the substitution re-check against the rc npm serves, and
// latest serving X afterwards -- are the promotion's, in promote-release.mjs.
//
// Also: installedFrom.quest.source must be "registry", because a verdict on
// the candidate bundle is pass 1, not this. As with pass 1, a 403, a 404, a
// network error and a malformed document all read as NO RECEIPT.
//
// OTSK-614 RULING 9 (DEC-317 (a38)): a stored-candidate promotion reads the
// pair receipt with `evaluateCandidatePairReceipt` instead. Its binding is the
// release run's retained candidate receipt: commit = S, releaseRunId = the
// candidate run, launcherVersion = X, and every tarball's distIntegrity equal
// to the candidate receipt row's integrity (the X alias included). There is no
// rc launcher or rc alias on that route, so none is accepted. The verdict must
// be QUALIFIED: the stored-candidate route honours no override (DEC-317 (a49)).

import { execFile as execFileCallback } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  ALIAS,
  describeOverride,
  evaluateVerdict,
  expectedTarballNames,
  fetchReceipt,
  isLauncherVersionOf,
  LAUNCHER,
  releaseRunIdText,
  storedCandidateAccountabilityProblems,
  tarballName,
} from "./e2e-receipt.mjs";
import { REQUIRED_PLATFORMS } from "./native-execution-receipt.mjs";
import { REGISTRY_PINS } from "./registry-visibility.mjs";
import { candidateBindingFromReceipt } from "./stored-candidate-binding.mjs";

const execFile = promisify(execFileCallback);

export const PAIR_RECEIPT_KIND = "opum.pair-qualification-receipt.v1";

export function pairReceiptPath(version) {
  return `receipts/pair/${version}.json`;
}

export { tarballName };

/** The receipt's launcherVersion when it is an rc of `version`, else null. */
export function receiptLauncherVersion(doc, version) {
  const candidate = isObject(doc) ? doc.pair?.quest?.launcherVersion : null;
  return isLauncherVersionOf(version, candidate) ? candidate : null;
}

const isObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Pure verdict over a pair receipt and what the registry serves now.
 * `observed.integrities` is keyed by tarball name; `observed.commit` is what
 * the v<version> tag peels to.
 */
export function evaluatePairReceipt(doc, { version, observed }) {
  if (!isObject(doc))
    return {
      ok: false,
      problems: ["pair receipt is not a JSON object"],
      override: null,
    };
  const problems = [];
  if (doc.kind !== PAIR_RECEIPT_KIND)
    problems.push(
      `kind must be ${PAIR_RECEIPT_KIND}, got ${JSON.stringify(doc.kind)}`,
    );

  const quest = isObject(doc.pair?.quest) ? doc.pair.quest : {};
  const lore = isObject(doc.pair?.lore) ? doc.pair.lore : {};
  if (quest.version !== version)
    problems.push(
      `pair.quest.version is ${JSON.stringify(quest.version)}, the promotion is ${version}`,
    );
  // A receipt for a different pairing -- a same-numbered quest qualified
  // against another lore -- must not read as covering this one.
  if (lore.version !== version)
    problems.push(
      `pair.lore.version is ${JSON.stringify(lore.version)}; Article 3 pairs quest ${version} with lore ${version}`,
    );
  // Condition 3 (opum-agent ruling on QCLI-393): the receipt's commit must be
  // what the v<version> tag peels to -- an unreadable tag refuses. npm's
  // gitHead is not consulted: a tarball publish records none, and the release
  // route binds the commit through G3 (OTSK-623 AC1).
  if (!observed.commit || quest.commit !== observed.commit)
    problems.push(
      `pair.quest.commit is ${JSON.stringify(quest.commit)}, ${observed.commitSource ?? `v${version}`} resolves to ${JSON.stringify(observed.commit ?? null)}${observed.commitError ? ` (${observed.commitError})` : ""}`,
    );
  // Step 5: the launcher entry is verified at launcherVersion, not version.
  const launcherVersion = receiptLauncherVersion(doc, version);
  if (!launcherVersion)
    problems.push(
      `pair.quest.launcherVersion is ${JSON.stringify(quest.launcherVersion)}, not ${version}-rc.<N>`,
    );
  if (doc.installedFrom?.quest?.source !== "registry")
    problems.push(
      `installedFrom.quest.source is ${JSON.stringify(doc.installedFrom?.quest?.source)}, not "registry": this is not a verdict on the staged packages`,
    );

  // Set equality over the names, then each digest. Object.hasOwn, never
  // `in`, for the same reason as pass 1.
  const recorded = isObject(quest.tarballs) ? quest.tarballs : {};
  if (recorded !== quest.tarballs)
    problems.push("pair.quest.tarballs is not an object");
  // Without a valid launcherVersion the launcher entry cannot be named, so
  // only the platforms are checked and the problem above refuses.
  const expected = launcherVersion
    ? expectedTarballNames(version, launcherVersion)
    : expectedTarballNames(version, `${version}-rc.1`).slice(1);
  for (const name of expected) {
    if (!Object.hasOwn(recorded, name)) {
      problems.push(
        `${name}: not in the pair receipt, so it was never qualified`,
      );
      continue;
    }
    const recordedIntegrity = recorded[name]?.distIntegrity;
    const served = observed.integrities[name];
    if (typeof recordedIntegrity !== "string" || !recordedIntegrity)
      problems.push(`${name}: pair receipt records no distIntegrity`);
    else if (recordedIntegrity !== served)
      problems.push(
        `${name}: qualified ${recordedIntegrity}, npm serves ${served ?? "nothing"}`,
      );
  }
  for (const name of Object.keys(recorded))
    if (!expected.includes(name) && launcherVersion)
      problems.push(
        `${name}: named in the pair receipt but not part of this release`,
      );

  const verdict = evaluateVerdict(doc);
  problems.push(...verdict.problems);
  return {
    ok: problems.length === 0,
    problems,
    override: verdict.override,
  };
}

/**
 * OTSK-614 RULING 9 (DEC-317 (a38)): the eight archives a stored candidate
 * ships, all at X: the launcher, the alias and the six platforms. No rc
 * launcher and no rc alias exist on this route.
 */
export function candidateTarballNames(version) {
  return [
    tarballName(LAUNCHER, version),
    tarballName(ALIAS, version),
    ...REQUIRED_PLATFORMS.map((platform) =>
      tarballName(`${LAUNCHER}-${platform}`, version),
    ),
  ];
}

/**
 * The pair-receipt verdict for a stored-candidate promotion (OTSK-614
 * RULING 9, DEC-317 (a38)). `candidate` is the binding the gate read from the
 * release run's retained candidate receipt:
 *
 *   - pair.quest.commit === S (commit = candidate S);
 *   - a releaseRunId equal to the candidate run (pair.quest.releaseRunId or a
 *     top-level releaseRunId; the aligned receipt names the run);
 *   - pair.quest.launcherVersion === X (launcher = X, never an rc);
 *   - the eight tarballs at X (no rc alias), each `distIntegrity` equal to the
 *     candidate receipt row for that filename -- the X-alias integrity match;
 *   - no aliasSubstitution anywhere in the receipt: the rc-alias substitution
 *     is refused by name (DEC-317 (a45)); the X alias is bound by the
 *     candidate receipt row above;
 *   - verdict QUALIFIED only: the stored-candidate route honours NO override
 *     (DEC-317 (a49)); a flaky leg is re-run, never waived;
 *   - the (a55) reader refusals: no non-false dryRun, complete harness,
 *     counts and qualifiedAt blocks, and no aliasSubstitution,
 *     launcherSubstitution or override* field anywhere recursively.
 *
 * `installedFrom.quest.source` is not read here: before promotion there is no
 * registry copy of the X launcher or alias, so the candidate receipt's
 * integrity set is the binding, not a registry install.
 */
export function evaluateCandidatePairReceipt(doc, { version, candidate = {} }) {
  if (!isObject(doc))
    return {
      ok: false,
      problems: ["pair receipt is not a JSON object"],
      override: null,
    };
  const problems = [];
  if (doc.kind !== PAIR_RECEIPT_KIND)
    problems.push(
      `kind must be ${PAIR_RECEIPT_KIND}, got ${JSON.stringify(doc.kind)}`,
    );
  const quest = isObject(doc.pair?.quest) ? doc.pair.quest : {};
  const lore = isObject(doc.pair?.lore) ? doc.pair.lore : {};
  // DEC-317 (a55): the (a55) reader refusals apply to the pair receipt too:
  // dryRun present and not false; complete harness, counts and qualifiedAt
  // blocks; and no aliasSubstitution, launcherSubstitution or override* field
  // anywhere in the document (a45 no rc alias, a49 no override).
  problems.push(...storedCandidateAccountabilityProblems(doc, "pair receipt"));
  if (quest.version !== version)
    problems.push(
      `pair.quest.version is ${JSON.stringify(quest.version)}, the promotion is ${version}`,
    );
  if (lore.version !== version)
    problems.push(
      `pair.lore.version is ${JSON.stringify(lore.version)}; Article 3 pairs quest ${version} with lore ${version}`,
    );
  if (quest.commit !== candidate.sha)
    problems.push(
      `pair.quest.commit is ${JSON.stringify(quest.commit)}, not the candidate's S ${JSON.stringify(candidate.sha)}`,
    );
  const recordedRun =
    quest.releaseRunId !== undefined ? quest.releaseRunId : doc.releaseRunId;
  if (recordedRun === undefined || recordedRun === null)
    problems.push(
      `the pair receipt names no releaseRunId (pair.quest.releaseRunId or releaseRunId); a stored-candidate promotion requires the candidate run ${JSON.stringify(candidate.runId)}`,
    );
  else {
    const recordedRunText = releaseRunIdText(recordedRun);
    const candidateRunText = releaseRunIdText(candidate.runId);
    if (
      recordedRunText === null ||
      candidateRunText === null ||
      recordedRunText !== candidateRunText
    )
      problems.push(
        `the pair receipt names releaseRunId ${JSON.stringify(recordedRun)}, not the candidate run ${JSON.stringify(candidate.runId)}`,
      );
  }
  if (quest.launcherVersion !== version)
    problems.push(
      `pair.quest.launcherVersion is ${JSON.stringify(quest.launcherVersion)}, not the candidate's launcher X ${JSON.stringify(version)}`,
    );
  const recorded = isObject(quest.tarballs) ? quest.tarballs : {};
  if (recorded !== quest.tarballs)
    problems.push("pair.quest.tarballs is not an object");
  const expected = candidateTarballNames(version);
  const integrities = isObject(candidate.integrities)
    ? candidate.integrities
    : {};
  for (const name of expected) {
    if (!Object.hasOwn(recorded, name)) {
      problems.push(
        `${name}: not in the pair receipt, so the candidate tarball was never qualified`,
      );
      continue;
    }
    const recordedIntegrity = recorded[name]?.distIntegrity;
    const bound = integrities[name];
    if (typeof recordedIntegrity !== "string" || !recordedIntegrity)
      problems.push(`${name}: pair receipt records no distIntegrity`);
    else if (typeof bound !== "string" || !bound)
      problems.push(
        `${name}: the candidate receipt binds no integrity for this tarball`,
      );
    else if (recordedIntegrity !== bound)
      problems.push(
        `${name}: qualified ${recordedIntegrity}, the candidate receipt binds ${bound}`,
      );
  }
  for (const name of Object.keys(recorded))
    if (!expected.includes(name))
      problems.push(
        `${name}: named in the pair receipt but not part of the stored candidate (no rc tarball exists on this route)`,
      );
  // DEC-317 (a49): the stored-candidate route honours NO verdict override,
  // on the promotion half as well as at stage. It promotes only on QUALIFIED;
  // a flaky leg is re-run, never waived.
  if (doc.verdict !== "QUALIFIED")
    problems.push(
      `verdict is ${JSON.stringify(doc.verdict)}, not "QUALIFIED"; the stored-candidate route honours no verdict override (DEC-317 (a49)): a flaky leg is re-run, never waived; refusing`,
    );
  return {
    ok: problems.length === 0,
    problems,
    override: null,
  };
}

/**
 * One version's registry metadata as an object, or null (QCLI-393). Read
 * WHOLE, as lore-cli's reader does, rather than by naming fields: npm 12
 * changes the answer's shape with how many named fields exist. 0.11.0 was
 * published from tarballs, whose registry record carries no gitHead, so a
 * two-field read came back as a bare `["sha512-..."]` and parsed as "npm
 * serves nothing" for all seven -- a uniform null from the reader, not the
 * registry. A whole-version view is one object, wrapped in a one-element
 * array by npm 12.
 */
export async function viewVersion(
  name,
  version,
  { execFile: execFileFn = execFile } = {},
) {
  const { stdout } = await execFileFn(
    "npm",
    [
      "view",
      `${name}@${version}`,
      "--json",
      "--prefer-online",
      ...REGISTRY_PINS,
    ],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout);
  const view = Array.isArray(parsed)
    ? parsed.length === 1
      ? parsed[0]
      : null
    : parsed;
  return isObject(view) ? view : null;
}

/** Annotated tags can in principle point at other tags; nothing legitimate nests this deep. */
export const MAX_PEEL_DEPTH = 8;
const SHA1_HEX = /^[0-9a-f]{40}$/;
const OWN_REPOSITORY = "opum-ai/opum-tasks";
const firstLine = (error) =>
  String(error?.stderr || error?.message || error)
    .trim()
    .split("\n")[0];

/**
 * The commit `v<version>` peels to on quest-cli, dereferenced EXPLICITLY
 * (opum-agent ruling on QCLI-393; the same function as lore-cli's
 * resolveTagCommit). quest's release tags are annotated: refs/tags/v0.11.0
 * names tag object 84cc917, which names commit eb1d9f4. Comparing with the
 * ref's own sha would never match. So: read the exact ref, follow
 * git/tags/<sha> while the object is a tag, up to MAX_PEEL_DEPTH, and accept
 * ONLY a commit. Fails closed, with the reason, on a missing tag, a ref that
 * is not exactly refs/tags/v<version>, a malformed answer, a peel that ends
 * on anything but a commit, or a chain too deep. No fallback to any branch.
 */
export async function resolveTagCommit(
  version,
  { execFile: execFileFn = execFile } = {},
) {
  const ref = `refs/tags/v${version}`;
  const chain = [];
  const fail = (error) => ({ commit: null, chain, error });
  const read = async (path) => {
    const { stdout } = await execFileFn("gh", [
      "api",
      "--hostname",
      "github.com",
      `repos/${OWN_REPOSITORY}/${path}`,
    ]);
    return JSON.parse(stdout);
  };
  let object;
  try {
    const answer = await read(`git/ref/tags/v${version}`);
    if (!isObject(answer) || answer.ref !== ref)
      return fail(
        `asked for ${ref}, the API answered ${JSON.stringify(isObject(answer) ? answer.ref : answer)}`,
      );
    object = answer.object;
  } catch (error) {
    return fail(`${ref} could not be read (${firstLine(error)})`);
  }
  for (let depth = 0; ; depth++) {
    if (
      !isObject(object) ||
      typeof object.type !== "string" ||
      !SHA1_HEX.test(String(object.sha))
    )
      return fail(
        `${ref} resolves to a malformed object ${JSON.stringify(object)}`,
      );
    chain.push(`${object.type} ${object.sha}`);
    if (object.type === "commit") return { commit: object.sha, chain };
    if (object.type !== "tag")
      return fail(
        `${ref} peels to a ${object.type} ${object.sha}, not a commit (chain: ${chain.join(" -> ")})`,
      );
    if (depth >= MAX_PEEL_DEPTH)
      return fail(
        `${ref} is still a tag after ${MAX_PEEL_DEPTH} dereferences (chain: ${chain.join(" -> ")})`,
      );
    try {
      const tag = await read(`git/tags/${object.sha}`);
      if (!isObject(tag) || tag.sha !== object.sha)
        return fail(
          `asked for tag object ${object.sha} under ${ref}, the API answered for ${JSON.stringify(isObject(tag) ? tag.sha : tag)}`,
        );
      object = tag.object;
    } catch (error) {
      return fail(
        `tag object ${object.sha} under ${ref} could not be read (${firstLine(error)})`,
      );
    }
  }
}

/**
 * What the registry serves for the seven packages at this version, and the
 * commit the release resolves to. A package that cannot be read is absent
 * from the result, which the verdict then reports; it is never guessed.
 */
export async function observeRegistry(
  version,
  packages,
  {
    // QCLI-399: the launcher is read at its staged rc version. Null leaves it
    // unread, which the verdict reports as not served.
    launcherVersion = null,
    execFile: execFileFn = execFile,
    resolveCommit = (v) => resolveTagCommit(v, { execFile: execFileFn }),
  } = {},
) {
  const integrities = {};
  for (const name of packages) {
    // OTSK-594: the alias stages with the launcher, at the launcher's rc.
    const atVersion =
      name === LAUNCHER || name === ALIAS ? launcherVersion : version;
    if (!atVersion) continue;
    try {
      const view = await viewVersion(name, atVersion, {
        execFile: execFileFn,
      });
      const integrity = isObject(view?.dist) ? view.dist.integrity : undefined;
      if (typeof integrity === "string")
        integrities[tarballName(name, atVersion)] = integrity;
    } catch {
      // Left absent on purpose: see above.
    }
  }
  const peeled = await resolveCommit(version);
  return {
    integrities,
    commit: peeled.commit,
    commitSource: `${OWN_REPOSITORY} tag v${version}`,
    ...(peeled.error ? { commitError: peeled.error } : {}),
  };
}

/**
 * The eight names the pair receipt has to cover: the launcher and the alias at
 * the launcher's rc, then the six platforms at X (OTSK-594). Same set as
 * promote-release.mjs's RELEASE_PACKAGES, kept here so this module does not
 * import the operator script it is imported by.
 */
export const PAIR_PACKAGES = Object.freeze([
  LAUNCHER,
  ALIAS,
  ...REQUIRED_PLATFORMS.map((platform) => `@opum-ai/tasks-${platform}`),
]);

/** The whole gate: fetch the pair receipt, read the registry, compare. */
export async function requirePairQualification({
  version,
  packages,
  fetch = (v) => fetchReceipt(v, { path: pairReceiptPath(v) }),
  observe = (v, launcherVersion) =>
    observeRegistry(v, packages, { launcherVersion }),
}) {
  const fetched = await fetch(version);
  if (!fetched.doc)
    return {
      ok: false,
      problems: [
        `no opum-cli-e2e pair receipt at ${fetched.source} (${fetched.error ?? "unreadable"})`,
      ],
      override: null,
      source: fetched.source,
    };
  const launcherVersion = receiptLauncherVersion(fetched.doc, version);
  const verdict = evaluatePairReceipt(fetched.doc, {
    version,
    observed: await observe(version, launcherVersion),
  });
  return { ...verdict, launcherVersion, source: fetched.source };
}

/**
 * The stored-candidate half of the gate (OTSK-614 RULING 9): fetch the pair
 * receipt and compare it with the candidate binding the release run's
 * retained candidate receipt supplied. No registry observation is made; the
 * candidate receipt's integrity set is the binding.
 */
export async function requireCandidatePairQualification({
  version,
  candidate,
  fetch = (v) => fetchReceipt(v, { path: pairReceiptPath(v) }),
}) {
  const fetched = await fetch(version);
  if (!fetched.doc)
    return {
      ok: false,
      problems: [
        `no opum-e2e pair receipt at ${fetched.source} (${fetched.error ?? "unreadable"})`,
      ],
      override: null,
      source: fetched.source,
    };
  const verdict = evaluateCandidatePairReceipt(fetched.doc, {
    version,
    candidate,
  });
  return { ...verdict, source: fetched.source };
}

/**
 * The same verdict promote-release.mjs reads, reachable from a workflow
 * (DEC-331 item 4, OTSK-614):
 *
 *   node scripts/qualification/pair-receipt.mjs --require --version X --launcher-rc N
 *
 * `--launcher-rc` is not decoration. The receipt names the rc that was
 * qualified, and a promotion must name the rc whose bytes it promotes: a
 * receipt for X-rc.3 does not vouch for a bundle built at X-rc.2, and the two
 * differ only by a version string everywhere the bytes are otherwise equal.
 * So the requested rc is checked against the receipt's, and a missing or
 * malformed one is a usage error rather than a default.
 *
 * OTSK-614 RULING 9 (DEC-317 (a38)): a stored-candidate promotion names the
 * release run's retained candidate receipt instead:
 *
 *   node scripts/qualification/pair-receipt.mjs --require --version X \
 *     --candidate-receipt <candidate-receipt.json>
 *
 * The two forms are mutually exclusive.
 *
 * Exit codes: 0 the pair is qualified, 1 refuse, 2 usage.
 */
export function requestedLauncherProblems(pairLauncherVersion, requested) {
  return pairLauncherVersion === requested
    ? []
    : [
        `the pair receipt qualified launcher ${pairLauncherVersion}, this promotion names ${requested}`,
      ];
}

async function main(argv) {
  const usage =
    "usage: pair-receipt.mjs --require --version <x.y.z> (--launcher-rc <n> | --candidate-receipt <candidate-receipt.json>)";
  if (!argv.includes("--require")) {
    console.error(usage);
    return 2;
  }
  const flag = (name) => {
    const index = argv.indexOf(name);
    const value = index === -1 ? undefined : argv[index + 1];
    return value === undefined || value.startsWith("--") ? undefined : value;
  };
  const version = flag("--version");
  const rc = flag("--launcher-rc");
  const candidatePath = flag("--candidate-receipt");
  if (!version || (!rc && !candidatePath) || (rc && candidatePath)) {
    console.error(usage);
    return 2;
  }
  if (candidatePath) {
    let receipt;
    try {
      receipt = JSON.parse(readFileSync(candidatePath, "utf8"));
    } catch (error) {
      console.error(
        `Refusing to promote ${version}: the candidate receipt ${JSON.stringify(candidatePath)} is unreadable (${error instanceof Error ? error.message : String(error)}).`,
      );
      return 1;
    }
    const { problems, binding } = candidateBindingFromReceipt(receipt, {
      version,
    });
    if (problems.length || binding === null) {
      console.error(
        `Refusing to promote ${version}: the retained candidate receipt is not a valid stored-candidate binding.`,
      );
      for (const problem of problems) console.error(`  - ${problem}`);
      return 1;
    }
    const pair = await requireCandidatePairQualification({
      version,
      candidate: {
        sha: binding.sha,
        runId: binding.candidateRunId,
        integrities: binding.integrities,
      },
    });
    if (!pair.ok) {
      console.error(
        `Refusing to promote ${version}: no opum-e2e pair receipt qualifies the stored candidate as its retained receipt binds it.`,
      );
      for (const problem of pair.problems) console.error(`  - ${problem}`);
      return 1;
    }
    console.log(
      `Pair receipt ${pair.source} qualifies stored candidate S=${binding.sha} (run ${binding.candidateRunId}) at ${version}: launcher ${version}, all ${candidateTarballNames(version).length} tarballs match the candidate receipt's integrity set, including the X alias.`,
    );
    return 0;
  }
  if (!rc || !/^[1-9]\d*$/.test(rc)) {
    console.error(usage);
    return 2;
  }
  const launcherVersion = `${version}-rc.${rc}`;
  const pair = await requirePairQualification({
    version,
    packages: PAIR_PACKAGES,
  });
  if (pair.ok)
    pair.problems.push(
      ...requestedLauncherProblems(pair.launcherVersion, launcherVersion),
    );
  if (!pair.ok || pair.problems.length) {
    console.error(
      `Refusing to promote ${version}: no opum-cli-e2e pair receipt qualifies the staged pair as npm serves it now.`,
    );
    for (const problem of pair.problems) console.error(`  - ${problem}`);
    return 1;
  }
  if (pair.override) console.log(describeOverride(pair.override, pair.source));
  console.log(
    `Pair receipt ${pair.source} qualifies quest ${version} with lore ${version}, and all ${PAIR_PACKAGES.length} staged tarballs npm serves match it (launcher at ${launcherVersion}).`,
  );
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

// lore and quest publish at one version number, or not at all (QCLI-386,
// constitution Article 3 clause 6: "Each CLI's release workflow refuses to
// publish when the two version numbers differ. That check, not this
// paragraph, is what keeps the pair together.").
//
// What is compared: this repository's package.json version against the peer's
// package.json version on the peer's `dev`, read through the GitHub contents
// API. The peer is opum-ai/opum-context, the former Lore renamed in the
// 2026-12 rebrand; opum-ai/lore-cli is its frozen predecessor, which nothing
// updates, so reading it answered about the wrong repository (OTSK-659). `dev`
// is Context's default branch and the branch its release line lives on; its
// `main` is a seed commit with no release manifest. (History: before the
// rebrand the peer was lore-cli, read at `main`, and it ran the mirror of this
// against quest-cli.) Not the registry, because whichever side stages first
// would see the other still on the old number and neither could ever go
// first. Not a lore tag, because that forces a tag order across repositories.
// `dev` reading the same number on both sides is a state a paired release
// already has to reach before either side tags.
//
// Fail closed: a read that fails, answers something that is not a
// package.json, or names another package refuses exactly like a mismatch.
// There is no override flag; changing the rule means amending Article 3.
//
// OTSK-660 N2: the release workflow resolves Context's `dev` once to a 40-hex
// commit and hands it down in OPUM_CONTEXT_SHA, so this gate and
// check-breaking-bump.mjs --pair read the SAME commit instead of each
// resolving `dev` separately. A value in that variable that is not a 40-hex
// commit SHA refuses rather than being ignored or read as a branch.
//
//   node scripts/qualification/version-parity.mjs --require

import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/**
 * The peer whose package.json this compares: opum-ai/opum-context, the former
 * Lore renamed in the 2026-12 rebrand, on its default and release-line branch
 * `dev`. Its root package is `@opum-ai/context`; `@opum-ai/lore` is the alias
 * package that stages beside this one. (History: the peer was
 * opum-ai/lore-cli@main before the rebrand.)
 */
export const PEER = Object.freeze({
  repository: "opum-ai/opum-context",
  ref: "dev",
  packageName: "@opum-ai/context",
});

/** The env var the release workflow passes the once-resolved peer commit in. */
export const PEER_SHA_ENV = "OPUM_CONTEXT_SHA";

/**
 * The peer to read: PEER (`dev`), or its ref replaced by the 40-hex commit
 * the workflow resolved once and passed in PEER_SHA_ENV (OTSK-660 N2). A set
 * value that is not a 40-hex commit SHA throws: a malformed pin is never
 * silently dropped.
 */
export function peerFromEnvironment(environment = process.env) {
  const sha = environment[PEER_SHA_ENV];
  if (sha === undefined) return PEER;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha))
    throw new Error(
      `${PEER_SHA_ENV} must be a 40-hex commit SHA, got ${JSON.stringify(sha)}`,
    );
  return { ...PEER, ref: sha };
}

/** The one argv this reads the peer with. Exported so a test can pin it. */
export function peerReadArgs(peer = PEER) {
  return [
    "api",
    "--hostname",
    "github.com",
    "-H",
    "Accept: application/vnd.github.raw",
    `repos/${peer.repository}/contents/package.json?ref=${peer.ref}`,
  ];
}

/**
 * The peer's package.json version on its ref. Every failure comes back as
 * `version: null` with the reason, never thrown and never defaulted.
 */
export async function readPeerVersion({
  peer = PEER,
  execFile: execFileFn = execFile,
} = {}) {
  const source = `${peer.repository}@${peer.ref}:package.json`;
  try {
    const { stdout } = await execFileFn("gh", peerReadArgs(peer), {
      maxBuffer: 4 * 1024 * 1024,
    });
    const manifest = JSON.parse(stdout);
    if (manifest?.name !== peer.packageName)
      return {
        version: null,
        source,
        error: `names package ${JSON.stringify(manifest?.name)}, not ${peer.packageName}`,
      };
    if (typeof manifest.version !== "string" || !manifest.version)
      return { version: null, source, error: "carries no version" };
    return { version: manifest.version, source };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return { version: null, source, error: detail };
  }
}

/** Pure verdict: both versions present and identical. */
export function checkVersionParity({ version, peerRead }) {
  if (peerRead.version === null)
    return {
      ok: false,
      problem: `opum-context's version could not be read from ${peerRead.source} (${peerRead.error}); Article 3.6 refuses rather than assumes`,
    };
  if (peerRead.version !== version)
    return {
      ok: false,
      problem: `opum-tasks is ${version} (this checkout's package.json) but opum-context is ${peerRead.version} (${peerRead.source}); Article 3.6: the pair publishes at one version, or not at all`,
    };
  return {
    ok: true,
    problem: null,
    message: `opum-tasks ${version} and opum-context ${peerRead.version} (${peerRead.source}) are one version (Article 3.6).`,
  };
}

/** Reads both sides and returns the verdict. */
export async function requireVersionParity({
  version,
  read = () => readPeerVersion(),
} = {}) {
  return checkVersionParity({ version, peerRead: await read() });
}

async function main(argv) {
  if (!argv.includes("--require"))
    throw new Error("usage: version-parity.mjs --require");
  const { version } = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  const peer = peerFromEnvironment();
  const verdict = await requireVersionParity({
    version,
    read: () => readPeerVersion({ peer }),
  });
  if (!verdict.ok) {
    console.error(`Refusing to publish: ${verdict.problem}`);
    process.exit(1);
  }
  console.log(verdict.message);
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

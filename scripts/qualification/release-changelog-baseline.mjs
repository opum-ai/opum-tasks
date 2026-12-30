// OTSK-286 / OTSK-514: fail-closed release-path CHANGELOG gate (opum-doc
// rulings 2026-12-20 B and DEC-343 (6)).
//
// Three checks, in this order. The baseline (OTSK-286): the newest v<semver>
// tag reachable from HEAD must exist (proof that tags were fetched), the
// CHANGELOG at HEAD must carry notes for this release -- a non-empty
// "## Unreleased" section or one for the package.json version, where
// notes-free template text is not notes (hasNotes, OTSK-686 N3) -- and it
// must not be unchanged since the previous release tag while a shipped path
// changed (DEC-343 (6); shipped paths are read from HEAD per the opum-doc
// widening ruling). Then the heading (OTSK-514): at a v* tag dispatch the
// release commit must carry exactly one "## <version>" section WITH notes
// for the package.json version -- the GitHub Release is cut from that
// section, so the tag has to carry it. Then the changes list (OTSK-770):
// changes/<version>.json must list every task whose change touches src/
// since the previous release tag, each with its changelog line or a reason
// it is not for users, and the public changelog stays without task numbers.
// Any check refusing exits 1.
//
// This gate runs in release.yml's credential-free gate job, directly after
// the checkout (which fetches tags explicitly: fetch-depth: 0, fetch-tags:
// true) and before every credential read in that job and the credential
// publish job. The local release route runs both checks inside
// scripts/publish-release.mjs before any credential read; run
// `git fetch --tags` in a local clone first. Full explanation and remedies:
// the package-and-release runbook, step 5.
//
//   node scripts/qualification/release-changelog-baseline.mjs --require [--root <dir>]

import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  readChangelogAt,
  requireChangelogHeading,
  requireReleaseChangelogBaseline,
} from "../publish-release.mjs";
import { requireReleaseChanges } from "../release-changes.mjs";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

async function main(argv) {
  if (!argv.includes("--require"))
    throw new Error(
      "usage: release-changelog-baseline.mjs --require [--root <dir>]",
    );
  const rootIndex = argv.indexOf("--root");
  const directory = rootIndex === -1 ? root : argv[rootIndex + 1];
  if (directory === undefined) throw new Error("--root requires a directory");
  const version = JSON.parse(
    await readFile(join(directory, "package.json"), "utf8"),
  ).version;
  const commit = (
    await execFile("git", ["rev-parse", "HEAD"], { cwd: directory })
  ).stdout.trim();
  const verdict = await requireReleaseChangelogBaseline({
    version,
    commit,
    cwd: directory,
  });
  if (!verdict.ok) {
    console.error(`Refusing to release ${version}: ${verdict.problem}`);
    process.exit(1);
  }
  console.log(verdict.message);
  const heading = await requireChangelogHeading({
    version,
    commit,
    read: () => readChangelogAt(commit, { cwd: directory }),
  });
  if (!heading.ok) {
    console.error(`Refusing to release ${version}: ${heading.problem}`);
    process.exit(1);
  }
  if (heading.warning) console.warn(heading.warning);
  console.log(heading.message);

  // OTSK-770: the release is refused unless changes/<version>.json lists
  // every task whose change touches src/ since the previous release, each
  // with its changelog line or a reason it is not for users.
  const changes = await requireReleaseChanges({
    version,
    commit,
    cwd: directory,
  });
  if (!changes.ok) {
    console.error(`Refusing to release ${version}: ${changes.problem}`);
    process.exit(1);
  }
  for (const warning of changes.warnings) console.warn(warning);
  console.log(changes.message);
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

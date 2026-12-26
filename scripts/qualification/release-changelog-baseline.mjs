// OTSK-286: fail-closed release-path CHANGELOG baseline gate (opum-doc
// rulings 2026-12-20 B and DEC-343 (6)).
//
// A release must not ship without notes for what is being released. The
// baseline is the newest v<semver> tag reachable from HEAD. Under ruling B(4)
// the baseline tag is proof that tags were fetched and the name printed in
// the message; the notes check compares nothing against it. With no such tag
// the check refuses by name: tags were not fetched or have been lost -- zero
// tags after 1.0.0 is exactly the import loss measured.
//
// A non-empty "## Unreleased" section, or a non-empty section for the
// package.json version, satisfies the notes check; notes-free template text
// is not notes (the same hasNotes rule as OTSK-686 N3). Any unreadable git or
// CHANGELOG read fails closed.
//
// DEC-343 (6) adds the staleness rule: with the baseline resolved, if any
// commit in <baseline>..HEAD touches a shipped path and `git diff --quiet
// <baseline> HEAD -- CHANGELOG.md` reports no change, refuse by name --
// CHANGELOG.md unchanged since <baseline> while shipped paths changed. The
// shipped paths (opum-doc widening ruling of 2026-12-20, A: "in addition
// to") are read from HEAD: src/, the root package.json `files` paths, the
// root package.json itself, and each npm/<pkg>/package.json with its own
// `files` paths; an unreadable manifest, a missing/empty root `files`, no
// npm/<pkg>/package.json manifest at all, or a root `optionalDependencies`
// package with no manifest declaring it refuses, fail closed. That comparison
// DOES compare against a tag, so its
// baseline is the newest reachable v<semver> tag OTHER than the release's own
// v<package.json version> tag (at a tag dispatch HEAD IS that tag); with no
// earlier tag it refuses, fail closed. No note content is parsed.
//
// This gate runs in release.yml's credential-free gate job, directly after
// the checkout (which fetches tags explicitly: fetch-depth: 0, fetch-tags:
// true) and before every credential read in that job and the credential
// publish job. The local release route runs the same check inside
// scripts/publish-release.mjs before any credential read; run
// `git fetch --tags` in a local clone first.
//
//   node scripts/qualification/release-changelog-baseline.mjs --require [--root <dir>]

import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { requireReleaseChangelogBaseline } from "../publish-release.mjs";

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

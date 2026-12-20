// OTSK-286: fail-closed release-path CHANGELOG baseline gate (opum-doc ruling
// 2026-12-20 B).
//
// A release must not ship without notes for what is being released. The
// baseline is the newest v<semver> tag reachable from HEAD. Under ruling B(4)
// the baseline tag is proof that tags were fetched and the name printed in
// the message; nothing is compared against it, so no exclusion is made for
// the release tag itself (at a tag dispatch it is the newest reachable tag).
// With no such tag the check refuses by name: tags were not fetched or have
// been lost -- zero tags after 1.0.0 is exactly the import loss measured.
//
// A non-empty "## Unreleased" section, or a non-empty section for the
// package.json version, satisfies the check; notes-free template text is not
// notes (the same hasNotes rule as OTSK-686 N3). Any unreadable git or
// CHANGELOG read fails closed.
//
// This gate runs in release.yml's credential-free gate job (after the pair
// bump gate, before the credential publish job), whose checkout fetches tags
// explicitly (fetch-depth: 0, fetch-tags: true). The local release route runs
// the same check inside scripts/publish-release.mjs before any credential
// read; run `git fetch --tags` in a local clone first.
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

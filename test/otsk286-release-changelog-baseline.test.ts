import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  checkReleaseChangelogBaseline,
  newestReleaseTag,
  previousReleaseTag,
  readReachableReleaseTags,
  readReleaseStaleness,
  readShippedPaths,
  releaseTagVersion,
  requireReleaseChangelogBaseline,
} from "../scripts/publish-release.mjs";
import { changelogSection } from "../scripts/github-release.mjs";
import { runCommand } from "./helpers/spawn.ts";

/**
 * OTSK-286 / opum-doc ruling 2026-12-20 B: a fail-closed release-path check
 * that the release CHANGELOG carries notes for this release. The baseline is
 * the newest v<semver> tag reachable from HEAD; no such tag refuses by name
 * (tags were not fetched or have been lost). Under B(4) a non-empty
 * "## Unreleased" section, or one for the package.json version, satisfies the
 * check -- the baseline tag is proof that tags were fetched and the name in
 * the message; nothing is compared against it.
 */

const repo = join(import.meta.dir, "..");
const SCRIPT = join(
  repo,
  "scripts",
  "qualification",
  "release-changelog-baseline.mjs",
);
const VERSION = "1.0.1";
const COMMIT = "a".repeat(40);
const TAGS = { ok: true as const, tags: ["v1.0.0", "v0.15.1"] };
const UNRELEASED = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "- Fixed a thing.",
  "",
  "## 1.0.0",
  "",
  "Earlier.",
].join("\n");
const VERSIONED = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "_Nothing yet._",
  "",
  "## 1.0.1",
  "",
  "- Fixed a thing.",
  "",
  "## 1.0.0",
  "",
  "Earlier.",
].join("\n");
const NEITHER = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "_Nothing yet._",
  "",
  "## 1.0.0",
  "",
  "Earlier.",
].join("\n");
const TEMPLATE_ONLY = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "<!-- notes go here -->",
  "",
  "-",
  "",
  "## 1.0.1",
  "",
  "<!-- nothing yet -->",
].join("\n");
const BRACKETED_UNRELEASED = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "- Fixed a thing.",
  "",
  "## [1.0.0] - 2026-12-01",
  "",
  "Earlier.",
].join("\n");
const BRACKETED_VERSIONED = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "_Nothing yet._",
  "",
  "## [1.0.1] - 2026-12-20",
  "",
  "- Fixed a thing.",
  "",
  "## [1.0.0] - 2026-12-01",
  "",
  "Earlier.",
].join("\n");
const BRACKETED_EMPTY = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "<!-- nothing yet -->",
  "",
  "## [1.0.1] - 2026-12-20",
  "",
  "_Nothing yet._",
].join("\n");

const readOf = (text: string) => ({ ok: true as const, text });
// DEC-343 (6) clean staleness fact: nothing under src/ changed since the
// previous tag, and the CHANGELOG did not change either.
const STALE_CLEAN = {
  ok: true as const,
  shippedCommits: [] as string[],
  changelogChanged: false,
};

// OTSK-286 widening: the staleness trigger is read from package.json `files`
// (plus src/ and package.json itself), so every fixture manifest carries one.
const manifest = (version: string, files?: string[]) =>
  JSON.stringify({
    name: "t",
    version,
    ...(files === undefined
      ? { files: ["src", "bin/opum-tasks.cjs", "README.md", "LICENSE"] }
      : { files }),
  });
// The real root package.json `files` list, which does NOT name src/ -- B2's
// fixture needs it so the hardcoded `src` arm is the only thing that can
// catch a src-only change.
const REAL_ROOT_FILES = ["bin/opum-tasks.cjs", "README.md", "LICENSE"];
const npmPlatformManifest = (name: string, version: string) =>
  JSON.stringify({ name, version, files: ["bin/opum-tasks"] });

test("accepts a non-empty ## Unreleased section, or one for the package.json version", () => {
  for (const [label, text, heading] of [
    ["Unreleased", UNRELEASED, "## Unreleased"],
    ["version section", VERSIONED, "## 1.0.1"],
  ] as const) {
    const verdict = checkReleaseChangelogBaseline({
      version: VERSION,
      commit: COMMIT,
      tagsRead: TAGS,
      changelogRead: readOf(text),
      stalenessRead: STALE_CLEAN,
    });
    expect(verdict.ok, label).toBe(true);
    expect(verdict.baseline?.tag, label).toBe("v1.0.0");
    expect(verdict.message, label).toContain(heading);
    expect(verdict.message, label).toContain("release baseline v1.0.0");
  }
});

test("accepts bracketed Keep a Changelog headings (## [Unreleased], ## [<version>] - date), both ways", () => {
  for (const [label, text, heading] of [
    ["bracketed Unreleased", BRACKETED_UNRELEASED, "## Unreleased"],
    ["bracketed version", BRACKETED_VERSIONED, "## 1.0.1"],
  ] as const) {
    const verdict = checkReleaseChangelogBaseline({
      version: VERSION,
      commit: COMMIT,
      tagsRead: TAGS,
      changelogRead: readOf(text),
      stalenessRead: STALE_CLEAN,
    });
    expect(verdict.ok, label).toBe(true);
    expect(verdict.baseline?.tag, label).toBe("v1.0.0");
    expect(verdict.message, label).toContain(heading);
    expect(verdict.message, label).toContain("release baseline v1.0.0");
  }

  // Refusal side: bracketed headings carrying no notes refuse by name.
  const empty = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: TAGS,
    changelogRead: readOf(BRACKETED_EMPTY),
    stalenessRead: STALE_CLEAN,
  });
  expect(empty.ok).toBe(false);
  if (!empty.ok) {
    expect(empty.problem).toContain('"## Unreleased"');
    expect(empty.problem).toContain(`"## ${VERSION}"`);
  }

  // changelogSection itself: both spellings accepted, an empty bracketed
  // section still returns null, and the unbracketed form is unchanged.
  expect(changelogSection(BRACKETED_VERSIONED, VERSION)?.body).toBe(
    "- Fixed a thing.",
  );
  expect(changelogSection(BRACKETED_UNRELEASED, "Unreleased")?.body).toBe(
    "- Fixed a thing.",
  );
  expect(changelogSection(VERSIONED, VERSION)?.body).toBe("- Fixed a thing.");
  expect(
    changelogSection("## [1.0.1] - 2026-12-20\n\n## [1.0.0]\n\nOld.", VERSION),
  ).toBeNull();
});

test("refuses when neither the Unreleased nor the version section carries notes", () => {
  for (const [label, text] of [
    ["no notes at all", NEITHER],
    ["template-only sections", TEMPLATE_ONLY],
  ] as const) {
    const verdict = checkReleaseChangelogBaseline({
      version: VERSION,
      commit: COMMIT,
      tagsRead: TAGS,
      changelogRead: readOf(text),
      stalenessRead: STALE_CLEAN,
    });
    expect(verdict.ok, label).toBe(false);
    expect(verdict.problem, label).toContain(`"## Unreleased"`);
    expect(verdict.problem, label).toContain(`"## ${VERSION}"`);
    expect(verdict.problem, label).toContain("release baseline v1.0.0");
    expect(verdict.problem, label).toContain(
      `rename "## Unreleased" to "## ${VERSION}"`,
    );
    expect(verdict.problem, label).toContain(COMMIT);
  }
});

test("refuses by name when no v<semver> tag is reachable from HEAD (no-tags fixture)", () => {
  const verdict = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: { ok: true, tags: [] },
    changelogRead: readOf(UNRELEASED),
    stalenessRead: STALE_CLEAN,
  });
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("no release tag reachable");
  expect(verdict.problem).toContain("tags were not fetched or have been lost");
  expect(verdict.problem).toContain("git fetch --tags");
  expect(verdict.problem).toContain(COMMIT);

  // Only non-semver names do not form a baseline either.
  const nonSemver = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: { ok: true, tags: ["v1.0.0-rc.1", "release-1"] },
    changelogRead: readOf(UNRELEASED),
    stalenessRead: STALE_CLEAN,
  });
  expect(nonSemver.ok).toBe(false);
  expect(nonSemver.problem).toContain("no release tag reachable");
});

test("fails closed on an unreadable tag list or CHANGELOG", () => {
  const tagsFailed = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: { ok: false, error: "fatal: not a git repository" },
    changelogRead: readOf(UNRELEASED),
    stalenessRead: STALE_CLEAN,
  });
  expect(tagsFailed.ok).toBe(false);
  expect(tagsFailed.problem).toContain("could not list release tags");
  expect(tagsFailed.problem).toContain("not a git repository");

  const changelogFailed = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: TAGS,
    changelogRead: { ok: false, error: "fatal: bad object" },
    stalenessRead: STALE_CLEAN,
  });
  expect(changelogFailed.ok).toBe(false);
  expect(changelogFailed.problem).toContain("CHANGELOG.md could not be read");
  expect(changelogFailed.problem).toContain("bad object");
});

test("DEC-343 (6): refuses when src/ changed since the previous tag and CHANGELOG.md is unchanged, both ways", () => {
  const stale = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: TAGS,
    changelogRead: readOf(UNRELEASED),
    stalenessRead: {
      ok: true,
      shippedCommits: ["abc123", "def456"],
      changelogChanged: false,
    },
  });
  expect(stale.ok).toBe(false);
  if (!stale.ok) {
    expect(stale.problem).toContain(
      "CHANGELOG.md unchanged since v1.0.0 while shipped paths changed",
    );
    expect(stale.problem).toContain("2 commit(s) in v1.0.0..");
    expect(stale.previous?.tag).toBe("v1.0.0");
  }

  // CHANGELOG.md changed alongside the src change: passes.
  const fresh = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: TAGS,
    changelogRead: readOf(UNRELEASED),
    stalenessRead: {
      ok: true,
      shippedCommits: ["abc123"],
      changelogChanged: true,
    },
  });
  expect(fresh.ok).toBe(true);
  if (fresh.ok) expect(fresh.previous?.tag).toBe("v1.0.0");

  // No src change: passes even with the CHANGELOG untouched.
  const docsOnly = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: TAGS,
    changelogRead: readOf(UNRELEASED),
    stalenessRead: STALE_CLEAN,
  });
  expect(docsOnly.ok).toBe(true);

  // Fail closed when the comparison was not read or failed.
  const missing = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: TAGS,
    changelogRead: readOf(UNRELEASED),
  });
  expect(missing.ok).toBe(false);
  if (!missing.ok)
    expect(missing.problem).toContain(
      "could not compare the shipped paths and CHANGELOG.md between v1.0.0",
    );
  const failedRead = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: TAGS,
    changelogRead: readOf(UNRELEASED),
    stalenessRead: { ok: false, error: "fatal: bad object" },
  });
  expect(failedRead.ok).toBe(false);
  if (!failedRead.ok) expect(failedRead.problem).toContain("fatal: bad object");
});

test("DEC-343 (6): HEAD tagged with its own version compares from the previous tag, or refuses when none exists", () => {
  // HEAD is tagged v1.0.1 (its own version); the previous reachable tag is
  // v1.0.0. src changed since v1.0.0 and CHANGELOG.md is untouched -> refuse.
  const ownTagged = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: { ok: true, tags: ["v1.0.0", "v1.0.1"] },
    changelogRead: readOf(UNRELEASED),
    stalenessRead: {
      ok: true,
      shippedCommits: ["abc123"],
      changelogChanged: false,
    },
  });
  expect(ownTagged.ok).toBe(false);
  if (!ownTagged.ok) {
    expect(ownTagged.baseline?.tag).toBe("v1.0.1");
    expect(ownTagged.previous?.tag).toBe("v1.0.0");
    expect(ownTagged.problem).toContain(
      "CHANGELOG.md unchanged since v1.0.0 while shipped paths changed",
    );
  }

  // Only the own tag: no earlier tag to compare against -> refuse by name.
  const noEarlier = checkReleaseChangelogBaseline({
    version: VERSION,
    commit: COMMIT,
    tagsRead: { ok: true, tags: ["v1.0.1"] },
    changelogRead: readOf(UNRELEASED),
    stalenessRead: STALE_CLEAN,
  });
  expect(noEarlier.ok).toBe(false);
  if (!noEarlier.ok) {
    expect(noEarlier.problem).toContain(
      "other than the release's own tag v1.0.1",
    );
    expect(noEarlier.problem).toContain("none exists");
  }
});

test("newestReleaseTag picks the newest v<X.Y.Z> by semver and ignores other tag names", () => {
  expect(releaseTagVersion("v0.15.1")).toBe("0.15.1");
  expect(releaseTagVersion("v1.0.0-rc.1")).toBeNull();
  expect(releaseTagVersion("v1.0")).toBeNull();
  expect(newestReleaseTag(["v0.9.0", "v0.15.1", "v1.0.0-rc.1"])).toEqual({
    tag: "v0.15.1",
    version: "0.15.1",
  });
  expect(newestReleaseTag(["v1.0.0", "v0.15.1", "v0.9.0"])).toEqual({
    tag: "v1.0.0",
    version: "1.0.0",
  });
  expect(newestReleaseTag(["not-a-tag", "v1.0.0-rc.1"])).toBeNull();
});

test("previousReleaseTag excludes the release's own v<version> tag and picks the newest of the rest", () => {
  expect(previousReleaseTag(["v1.0.0", "v1.0.1", "v0.15.1"], "1.0.1")).toEqual({
    tag: "v1.0.0",
    version: "1.0.0",
  });
  // Before tagging there is no own tag; the newest reachable tag is used.
  expect(previousReleaseTag(["v1.0.0", "v0.15.1"], "1.0.1")).toEqual({
    tag: "v1.0.0",
    version: "1.0.0",
  });
  // Only the own tag: no earlier tag exists, so there is nothing to compare.
  expect(previousReleaseTag(["v1.0.1"], "1.0.1")).toBeNull();
  expect(previousReleaseTag(["not-a-tag", "v1.0.1-rc.1"], "1.0.1")).toBeNull();
});

test("readReachableReleaseTags asks git for v* tags merged into the commit", async () => {
  const calls: Array<{
    file: string;
    args: readonly string[];
    options: Record<string, unknown> | undefined;
  }> = [];
  const read = await readReachableReleaseTags(COMMIT, {
    execFile: async (file, args, options) => {
      calls.push({ file, args: [...args], options });
      return { stdout: "v0.1.0\nv0.2.0\n" };
    },
  });
  expect(read).toEqual({ ok: true, tags: ["v0.1.0", "v0.2.0"] });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.file).toBe("git");
  expect(calls[0]?.args).toEqual(["tag", "--merged", COMMIT, "--list", "v*"]);
  expect(calls[0]?.options?.cwd).toBe(repo);

  const failed = await readReachableReleaseTags(COMMIT, {
    execFile: async () => {
      throw Object.assign(new Error("git failed"), {
        stderr: "fatal: not a git repository\nmore",
      });
    },
  });
  expect(failed).toEqual({
    ok: false,
    error: "fatal: not a git repository",
  });
});

test("readReleaseStaleness asks git for commits touching the shipped paths and the CHANGELOG.md diff, both ways", async () => {
  const shipped = {
    ok: true as const,
    paths: ["src", "package.json", "bin/opum-tasks.cjs", "README.md"],
  };
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const changed = await readReleaseStaleness("v1.0.0", COMMIT, {
    readShipped: async () => shipped,
    execFile: async (file, args) => {
      calls.push({ file, args: [...args] });
      if (args[0] === "rev-list") return { stdout: "abc123\n" };
      throw Object.assign(new Error("git diff --quiet exit 1"), { code: 1 });
    },
  });
  expect(changed).toEqual({
    ok: true,
    shippedCommits: ["abc123"],
    changelogChanged: true,
  });
  expect(calls).toHaveLength(2);
  expect(calls[0]?.file).toBe("git");
  expect(calls[0]?.args).toEqual([
    "rev-list",
    `v1.0.0..${COMMIT}`,
    "--",
    ...shipped.paths,
  ]);
  expect(calls[1]?.args).toEqual([
    "diff",
    "--quiet",
    "v1.0.0",
    COMMIT,
    "--",
    "CHANGELOG.md",
  ]);

  // Exit 0 from `git diff --quiet` = no CHANGELOG.md change.
  const unchanged = await readReleaseStaleness("v1.0.0", COMMIT, {
    readShipped: async () => shipped,
    execFile: async (_file, args) =>
      args[0] === "rev-list" ? { stdout: "" } : { stdout: "" },
  });
  expect(unchanged).toEqual({
    ok: true,
    shippedCommits: [],
    changelogChanged: false,
  });

  // A git failure of either read fails closed, never "unchanged".
  const revListFailed = await readReleaseStaleness("v1.0.0", COMMIT, {
    readShipped: async () => shipped,
    execFile: async () => {
      throw Object.assign(new Error("git failed"), {
        stderr: "fatal: bad revision\nmore",
      });
    },
  });
  expect(revListFailed).toEqual({
    ok: false,
    error: "fatal: bad revision",
  });
  const diffFailed = await readReleaseStaleness("v1.0.0", COMMIT, {
    readShipped: async () => shipped,
    execFile: async (_file, args) => {
      if (args[0] === "rev-list") return { stdout: "" };
      throw Object.assign(new Error("git diff failed"), {
        code: 2,
        stderr: "fatal: ambiguous argument",
      });
    },
  });
  expect(diffFailed).toEqual({
    ok: false,
    error: "fatal: ambiguous argument",
  });

  // An unreadable package.json (readShipped failed) refuses by name.
  const unreadable = await readReleaseStaleness("v1.0.0", COMMIT, {
    readShipped: async () => ({
      ok: false,
      error: "root package.json at HEAD could not be read (missing)",
    }),
    execFile: async () => ({ stdout: "" }),
  });
  expect(unreadable).toEqual({
    ok: false,
    error: "root package.json at HEAD could not be read (missing)",
  });
});

test("readShippedPaths unions src/, package.json, root files and each npm/*/package.json with its files", async () => {
  const manifests: Record<string, string> = {
    [`${COMMIT}:package.json`]: JSON.stringify({
      name: "t",
      files: ["bin/opum-tasks.cjs", "README.md", "LICENSE"],
      optionalDependencies: { "@t/tasks-linux-x64": "1.0.0" },
    }),
    [`${COMMIT}:npm/tasks-linux-x64/package.json`]: JSON.stringify({
      name: "@t/tasks-linux-x64",
      files: ["bin/opum-tasks"],
    }),
  };
  const calls: string[][] = [];
  const read = await readShippedPaths(COMMIT, {
    execFile: async (_file, args) => {
      calls.push([...args]);
      if (args[0] === "ls-tree")
        return {
          stdout:
            "npm/tasks-linux-x64/package.json\nnpm/tasks-linux-x64/bin/opum-tasks\nnpm/tasks-linux-x64/LICENSE\n",
        };
      const key = args[1] ?? "";
      if (key in manifests) return { stdout: manifests[key] };
      throw Object.assign(new Error("missing"), {
        stderr: `fatal: path '${key}' does not exist`,
      });
    },
  });
  expect(read).toEqual({
    ok: true,
    paths: [
      "src",
      "package.json",
      "bin/opum-tasks.cjs",
      "README.md",
      "LICENSE",
      "npm/tasks-linux-x64/package.json",
      "npm/tasks-linux-x64/bin/opum-tasks",
    ],
  });
  expect(calls.some((args) => args[0] === "ls-tree")).toBe(true);

  // Root package.json unreadable -> refuse by name.
  const unreadable = await readShippedPaths(COMMIT, {
    execFile: async (_file, args) => {
      if (args[0] === "ls-tree") return { stdout: "" };
      throw Object.assign(new Error("missing"), {
        stderr: "fatal: path 'package.json' does not exist",
      });
    },
  });
  expect(unreadable.ok).toBe(false);
  if (!unreadable.ok) expect(unreadable.error).toContain("root package.json");

  // Root files missing or empty -> refuse by name.
  for (const files of [undefined, []]) {
    const bad = await readShippedPaths(COMMIT, {
      execFile: async (_file, args) => {
        if (args[0] === "ls-tree") return { stdout: "" };
        return {
          stdout: JSON.stringify({
            name: "t",
            ...(files === undefined ? {} : { files }),
          }),
        };
      },
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('missing or empty "files"');
  }

  // An unreadable or invalid npm manifest -> refuse by name.
  const badNpm = await readShippedPaths(COMMIT, {
    execFile: async (_file, args) => {
      if (args[0] === "ls-tree")
        return { stdout: "npm/tasks-linux-x64/package.json\n" };
      if (
        (args[1] ?? "").endsWith(":package.json") &&
        !(args[1] ?? "").includes("/npm/")
      )
        return { stdout: JSON.stringify({ name: "t", files: ["src"] }) };
      return { stdout: "{not json" };
    },
  });
  expect(badNpm.ok).toBe(false);
  if (!badNpm.ok)
    expect(badNpm.error).toContain("npm/tasks-linux-x64/package.json");

  // B1: zero npm/*/package.json manifests (absent npm/) -> refuse by name.
  for (const listing of [
    "",
    "npm/tasks-linux-x64/bin/opum-tasks\nnpm/tasks-linux-x64/LICENSE\n",
  ]) {
    const noManifests = await readShippedPaths(COMMIT, {
      execFile: async (_file, args) => {
        if (args[0] === "ls-tree") return { stdout: listing };
        return {
          stdout: JSON.stringify({
            name: "t",
            files: ["bin/opum-tasks.cjs", "README.md", "LICENSE"],
          }),
        };
      },
    });
    expect(noManifests.ok).toBe(false);
    if (!noManifests.ok) {
      expect(noManifests.error).toContain("no npm/*/package.json manifests");
      expect(noManifests.error).toContain("npm/ is absent or holds none");
    }
  }

  // B1: every root optionalDependencies package needs an npm manifest that
  // declares its name; a missing one refuses by name.
  const missingDep = await readShippedPaths(COMMIT, {
    execFile: async (_file, args) => {
      if (args[0] === "ls-tree")
        return { stdout: "npm/tasks-linux-x64/package.json\n" };
      if (args[1] === `${COMMIT}:package.json`)
        return {
          stdout: JSON.stringify({
            name: "t",
            files: ["bin/opum-tasks.cjs", "README.md", "LICENSE"],
            optionalDependencies: {
              "@opum-ai/tasks-linux-x64": "1.0.0",
              "@opum-ai/tasks-darwin-arm64": "1.0.0",
            },
          }),
        };
      return {
        stdout: JSON.stringify({
          name: "@opum-ai/tasks-linux-x64",
          files: ["bin/opum-tasks"],
        }),
      };
    },
  });
  expect(missingDep.ok).toBe(false);
  if (!missingDep.ok) {
    expect(missingDep.error).toContain("@opum-ai/tasks-darwin-arm64");
    expect(missingDep.error).toContain("optionalDependencies");
    expect(missingDep.error).not.toContain("@opum-ai/tasks-linux-x64");
  }

  // A malformed optionalDependencies field fails closed.
  const badOptional = await readShippedPaths(COMMIT, {
    execFile: async (_file, args) => {
      if (args[0] === "ls-tree") return { stdout: "" };
      return {
        stdout: JSON.stringify({
          name: "t",
          files: ["bin/opum-tasks.cjs"],
          optionalDependencies: ["@opum-ai/tasks-linux-x64"],
        }),
      };
    },
  });
  expect(badOptional.ok).toBe(false);
  if (!badOptional.ok)
    expect(badOptional.error).toContain('malformed "optionalDependencies"');
});

function git(cwd: string, args: readonly string[]): string {
  const result = runCommand(["git", ...args], { cwd });
  if (result.exitCode !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function initRepo(dir: string): Promise<void> {
  git(dir, ["init", "--quiet"]);
  git(dir, ["config", "user.email", "otsk286@example.invalid"]);
  git(dir, ["config", "user.name", "OTSK-286"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
}

async function commitFiles(
  dir: string,
  message: string,
  files: Record<string, string>,
): Promise<string> {
  for (const [name, text] of Object.entries(files)) {
    const target = join(dir, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "--quiet", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

test("real git both ways: a reachable tag plus Unreleased/version notes passes; no notes or no tag refuses", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk286-baseline-"));
  try {
    await initRepo(work);
    const first = await commitFiles(work, "0.1.0", {
      "package.json": manifest("0.1.0"),
      "CHANGELOG.md": "# Changelog\n\n## 0.1.0\n\nNotes.\n",
      "npm/tasks-linux-x64/package.json": npmPlatformManifest(
        "@opum-ai/tasks-linux-x64",
        "0.1.0",
      ),
    });
    git(work, ["tag", "v0.1.0"]);

    // Unreleased notes satisfy the NOTES check; the baseline is named in the
    // message. The CLI additionally requires the version heading (OTSK-514),
    // so this commit carries `## 0.2.0` with notes too.
    const second = await commitFiles(work, "0.2.0 work", {
      "package.json": manifest("0.2.0"),
      "CHANGELOG.md":
        "# Changelog\n\n## Unreleased\n\n- change\n\n## 0.2.0\n\n- change\n\n## 0.1.0\n\nNotes.\n",
    });
    const accepted = await requireReleaseChangelogBaseline({
      version: "0.2.0",
      commit: second,
      cwd: work,
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.message).toContain("## Unreleased");
      expect(accepted.message).toContain("release baseline v0.1.0");
    }

    // CLI end to end: exit 0 on the same accepted state.
    const cliAccepted = runCommand(
      [process.execPath, SCRIPT, "--require", "--root", work],
      { cwd: repo },
    );
    expect(cliAccepted.exitCode).toBe(0);
    expect(cliAccepted.stdout).toContain("## Unreleased");
    expect(cliAccepted.stdout).toContain("## 0.2.0");

    // A version section also satisfies it, with no Unreleased heading needed.
    const third = await commitFiles(work, "0.3.0", {
      "package.json": manifest("0.3.0"),
      "CHANGELOG.md": "# Changelog\n\n## 0.3.0\n\nNotes.\n",
    });
    const versioned = await requireReleaseChangelogBaseline({
      version: "0.3.0",
      commit: third,
      cwd: work,
    });
    expect(versioned.ok).toBe(true);
    if (versioned.ok) expect(versioned.message).toContain("## 0.3.0");

    // Neither section carries notes: refused, and the CLI exits 1.
    const fourth = await commitFiles(work, "0.4.0 without notes", {
      "package.json": manifest("0.4.0"),
      "CHANGELOG.md":
        "# Changelog\n\n## Unreleased\n\n_Nothing yet._\n\n## 0.3.0\n\nNotes.\n",
    });
    const refused = await requireReleaseChangelogBaseline({
      version: "0.4.0",
      commit: fourth,
      cwd: work,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.problem).toContain(`"## 0.4.0"`);
      expect(refused.problem).toContain("release baseline v0.1.0");
    }
    const cliRefused = runCommand(
      [process.execPath, SCRIPT, "--require", "--root", work],
      { cwd: repo },
    );
    expect(cliRefused.exitCode).toBe(1);
    expect(cliRefused.stderr).toContain(`"## 0.4.0"`);

    // A commit before the first tag's history? Use a fresh no-tags repo: it
    // must refuse even with non-empty Unreleased notes.
    void first;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("real git no-tags fixture: a repository with no v<semver> tag refuses by name, even with notes", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk286-notags-"));
  try {
    await initRepo(work);
    const head = await commitFiles(work, "notes but no tag", {
      "package.json": manifest("1.0.1"),
      "CHANGELOG.md":
        "# Changelog\n\n## Unreleased\n\n- change\n\n## 1.0.0\n\nNotes.\n",
    });
    const verdict = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.problem).toContain("no release tag reachable");
      expect(verdict.problem).toContain(
        "tags were not fetched or have been lost",
      );
    }
    const cli = runCommand(
      [process.execPath, SCRIPT, "--require", "--root", work],
      { cwd: repo },
    );
    expect(cli.exitCode).toBe(1);
    expect(cli.stderr).toContain("no release tag reachable");
    expect(cli.stderr).toContain("git fetch --tags");

    const usage = runCommand([process.execPath, SCRIPT], { cwd: repo });
    expect(usage.exitCode).toBe(2);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("real git DEC-343 (6): src changed since the previous tag with CHANGELOG.md untouched refuses; a CHANGELOG entry passes", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk286-stale-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline with stale notes", {
      "package.json": manifest("1.0.1"),
      "CHANGELOG.md":
        "# Changelog\n\n## Unreleased\n\n_Nothing yet._\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
      "src/a.ts": "export const a = 1;\n",
      "npm/tasks-linux-x64/package.json": npmPlatformManifest(
        "@opum-ai/tasks-linux-x64",
        "1.0.1",
      ),
    });
    git(work, ["tag", "v1.0.0"]);

    // src changed since v1.0.0; CHANGELOG.md untouched. The 1.0.1 notes are
    // still present (stale), so only the staleness rule can refuse it.
    const moved = await commitFiles(work, "src change without notes", {
      "src/a.ts": "export const a = 2;\n",
    });
    const refused = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: moved,
      cwd: work,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.problem).toContain(
        "CHANGELOG.md unchanged since v1.0.0 while shipped paths changed",
      );
      expect(refused.problem).toContain("v1.0.0..");
    }

    // Add a CHANGELOG entry alongside the src change: passes.
    const noted = await commitFiles(work, "src change with notes", {
      "src/a.ts": "export const a = 3;\n",
      "CHANGELOG.md":
        "# Changelog\n\n## Unreleased\n\n- changed a\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
    });
    const accepted = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: noted,
      cwd: work,
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.previous?.tag).toBe("v1.0.0");
      expect(accepted.message).toContain("staleness compared v1.0.0..");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("real git DEC-343 (6): HEAD tagged with its own version refuses when src changed since the previous tag and CHANGELOG.md is untouched; dropping the exclusion turns it green", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk286-owntag-"));
  try {
    await initRepo(work);
    await commitFiles(work, "previous release", {
      "package.json": manifest("1.0.1"),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
      "src/a.ts": "export const a = 1;\n",
      "npm/tasks-linux-x64/package.json": npmPlatformManifest(
        "@opum-ai/tasks-linux-x64",
        "1.0.1",
      ),
    });
    git(work, ["tag", "v1.0.0"]);
    const head = await commitFiles(work, "src change without notes", {
      "src/a.ts": "export const a = 2;\n",
    });
    // HEAD IS the release's own tag: v1.0.1 peels to this commit.
    git(work, ["tag", "v1.0.1"]);

    const verdict = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.baseline?.tag).toBe("v1.0.1");
      expect(verdict.previous?.tag).toBe("v1.0.0");
      expect(verdict.problem).toContain(
        "CHANGELOG.md unchanged since v1.0.0 while shipped paths changed",
      );
    }

    // Mutation control: drop the own-tag exclusion from the source. At tag
    // dispatch the "previous" tag then becomes v1.0.1 (HEAD itself), the
    // range is empty, and this fixture goes green -- exactly what the
    // exclusion prevents.
    const needle =
      "return newestReleaseTag(tags.filter((tag) => tag !== `v${version}`));";
    expect(source.split(needle).length - 1).toBe(1);
    const mutantSource = source.replace(
      needle,
      "return newestReleaseTag(tags);",
    );
    expect(mutantSource).not.toBe(source);
    const mutant = await importMutant(mutantSource, "exclusion");
    const mutantVerdict = await mutant.requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: work,
    });
    expect(mutantVerdict.ok).toBe(true);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

async function widenBaseline(prefix: string): Promise<string> {
  const work = await mkdtemp(join(tmpdir(), prefix));
  await initRepo(work);
  await commitFiles(work, "baseline with stale notes", {
    "package.json": manifest("1.0.1"),
    "CHANGELOG.md":
      "# Changelog\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
    "bin/opum-tasks.cjs": "// launcher\n",
    "src/a.ts": "export const a = 1;\n",
    "docs/guide.md": "# guide\n",
    "npm/tasks-linux-x64/package.json": JSON.stringify({
      name: "@t/tasks-linux-x64",
      version: "1.0.1",
      files: ["bin/opum-tasks"],
    }),
    "npm/tasks-linux-x64/bin/opum-tasks": "binary\n",
  });
  git(work, ["tag", "v1.0.0"]);
  return work;
}

test("real git widening: launcher-only, package.json-only and platform-binary-only changes refuse; a docs-only change passes", async () => {
  const red: Array<[string, Record<string, string>]> = [
    ["launcher-only", { "bin/opum-tasks.cjs": "// launcher changed\n" }],
    [
      "package.json-only",
      {
        "package.json": JSON.stringify({
          name: "t",
          version: "1.0.1",
          description: "changed",
          files: ["src", "bin/opum-tasks.cjs", "README.md", "LICENSE"],
        }),
      },
    ],
    [
      "platform-binary-only",
      { "npm/tasks-linux-x64/bin/opum-tasks": "binary changed\n" },
    ],
  ];
  for (const [label, change] of red) {
    const work = await widenBaseline(`otsk286-widen-${label}-`);
    try {
      const head = await commitFiles(work, `${label} change`, change);
      const verdict = await requireReleaseChangelogBaseline({
        version: "1.0.1",
        commit: head,
        cwd: work,
      });
      expect(verdict.ok, label).toBe(false);
      if (!verdict.ok) {
        expect(verdict.problem, label).toContain(
          "CHANGELOG.md unchanged since v1.0.0 while shipped paths changed",
        );
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  // A change only to a path outside src/, files or any npm manifest passes.
  const docs = await widenBaseline("otsk286-widen-docs-");
  try {
    const head = await commitFiles(docs, "docs-only change", {
      "docs/guide.md": "# guide changed\n",
    });
    const verdict = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: docs,
    });
    expect(verdict.ok).toBe(true);
  } finally {
    await rm(docs, { recursive: true, force: true });
  }
});

test("real git widening: a missing or empty root files list, or an unreadable npm manifest, refuses by name", async () => {
  // Missing root `files` at HEAD.
  const missing = await mkdtemp(join(tmpdir(), "otsk286-nofiles-"));
  try {
    await initRepo(missing);
    await commitFiles(missing, "no files list", {
      "package.json": JSON.stringify({ name: "t", version: "1.0.1" }),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
    });
    git(missing, ["tag", "v1.0.0"]);
    const head = await commitFiles(missing, "src change", {
      "src/a.ts": "export const a = 2;\n",
    });
    const verdict = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: missing,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.problem).toContain('missing or empty "files"');
      expect(verdict.problem).toContain("root package.json");
    }
  } finally {
    await rm(missing, { recursive: true, force: true });
  }

  // Empty root `files` at HEAD.
  const empty = await mkdtemp(join(tmpdir(), "otsk286-emptyfiles-"));
  try {
    await initRepo(empty);
    await commitFiles(empty, "baseline", {
      "package.json": manifest("1.0.1"),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
    });
    git(empty, ["tag", "v0.9.0"]);
    const head = await commitFiles(empty, "empty files", {
      "package.json": manifest("1.0.1", []),
    });
    const verdict = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: empty,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok)
      expect(verdict.problem).toContain('missing or empty "files"');
  } finally {
    await rm(empty, { recursive: true, force: true });
  }

  // An unreadable npm/*/package.json at HEAD refuses by name.
  const badNpm = await mkdtemp(join(tmpdir(), "otsk286-badnpm-"));
  try {
    await initRepo(badNpm);
    await commitFiles(badNpm, "baseline", {
      "package.json": manifest("1.0.1"),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
    });
    git(badNpm, ["tag", "v0.9.0"]);
    const head = await commitFiles(badNpm, "bad npm manifest", {
      "npm/tasks-linux-x64/package.json": "{not json",
    });
    const verdict = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: badNpm,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok)
      expect(verdict.problem).toContain("npm/tasks-linux-x64/package.json");
  } finally {
    await rm(badNpm, { recursive: true, force: true });
  }
});

test("real git B1: a tree with no npm/*/package.json manifests refuses by name instead of passing silently", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk286-nonpm-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline without npm manifests", {
      "package.json": JSON.stringify({
        name: "@opum-ai/tasks",
        version: "1.0.1",
        files: REAL_ROOT_FILES,
      }),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
      "bin/opum-tasks.cjs": "// launcher\n",
      "src/a.ts": "export const a = 1;\n",
    });
    git(work, ["tag", "v1.0.0"]);
    // A docs-only change is not a shipped path, so without the B1 refusal
    // this fixture would pass silently with zero npm manifests read.
    const head = await commitFiles(work, "docs-only change", {
      "docs/guide.md": "# guide\n",
    });
    const verdict = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.problem).toContain("no npm/*/package.json manifests");
      expect(verdict.problem).toContain("npm/ is absent or holds none");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("real git B1: a root optionalDependencies package with no npm/*/package.json manifest refuses by name", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk286-missingoptdep-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline missing one platform manifest", {
      "package.json": JSON.stringify({
        name: "@opum-ai/tasks",
        version: "1.0.1",
        files: REAL_ROOT_FILES,
        optionalDependencies: {
          "@opum-ai/tasks-linux-x64": "1.0.1",
          "@opum-ai/tasks-darwin-arm64": "1.0.1",
        },
      }),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
      "npm/tasks-linux-x64/package.json": npmPlatformManifest(
        "@opum-ai/tasks-linux-x64",
        "1.0.1",
      ),
    });
    git(work, ["tag", "v1.0.0"]);
    const head = await commitFiles(work, "docs-only change", {
      "docs/guide.md": "# guide\n",
    });
    const verdict = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.problem).toContain("@opum-ai/tasks-darwin-arm64");
      expect(verdict.problem).toContain("optionalDependencies");
      expect(verdict.problem).not.toContain("@opum-ai/tasks-linux-x64");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("real git B2: the real root files list (no src in files) still refuses a src-only change", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk286-realfiles-src-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline with the real root files shape", {
      "package.json": JSON.stringify({
        name: "@opum-ai/tasks",
        version: "1.0.1",
        files: REAL_ROOT_FILES,
        optionalDependencies: {
          "@opum-ai/tasks-linux-x64": "1.0.1",
        },
      }),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.0.1\n\n- planned\n\n## 1.0.0\n\nNotes.\n",
      "bin/opum-tasks.cjs": "// launcher\n",
      "src/a.ts": "export const a = 1;\n",
      "npm/tasks-linux-x64/package.json": npmPlatformManifest(
        "@opum-ai/tasks-linux-x64",
        "1.0.1",
      ),
    });
    git(work, ["tag", "v1.0.0"]);
    const head = await commitFiles(work, "src-only change", {
      "src/a.ts": "export const a = 2;\n",
    });
    const verdict = await requireReleaseChangelogBaseline({
      version: "1.0.1",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.problem).toContain(
        "CHANGELOG.md unchanged since v1.0.0 while shipped paths changed",
      );
      expect(verdict.problem).toContain("v1.0.0..");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

const source = await readFile(
  join(repo, "scripts", "publish-release.mjs"),
  "utf8",
);

test("source order: the baseline check runs in main() after the heading check and before receipt, qualification and credentials", () => {
  const baseline = source.indexOf("await requireReleaseChangelogBaseline(");
  expect(baseline).toBeGreaterThan(-1);
  const mainStart = source.indexOf("async function main(");
  expect(baseline).toBeGreaterThan(mainStart);
  expect(baseline).toBeGreaterThan(
    source.indexOf("await requireChangelogHeading("),
  );
  for (const later of [
    "if (!receiptPath)",
    "const receipt = JSON.parse(await readFile(receiptPath",
    "validateReceipt(receipt",
    "await qualifyBundle({",
    "await resolveToken()",
    "await publishPlatformsThenWrapper({",
  ])
    expect(baseline).toBeLessThan(source.indexOf(later));
  const refusal = source.indexOf("if (!notes.ok)");
  expect(refusal).toBeGreaterThan(baseline);
  expect(source.slice(refusal, refusal + 160)).toContain("process.exit(1)");
});

test("release.yml's gate checkout fetches tags explicitly and the gate job runs the baseline check before every credential read and the publish job", async () => {
  const workflow = await readFile(
    join(repo, ".github", "workflows", "release.yml"),
    "utf8",
  );
  const gateStart = workflow.indexOf("\n  gate:\n");
  const gateEnd = workflow.indexOf("\n  preflight:\n", gateStart);
  expect(gateStart).toBeGreaterThan(-1);
  expect(gateEnd).toBeGreaterThan(gateStart);
  const gate = workflow.slice(gateStart, gateEnd);
  const checkout = gate.slice(
    gate.indexOf("actions/checkout@"),
    gate.indexOf("actions/setup-node@"),
  );
  expect(checkout).toContain("fetch-depth: 0");
  expect(checkout).toContain("fetch-tags: true");
  const needle =
    "node scripts/qualification/release-changelog-baseline.mjs --require";
  expect(gate).toContain(needle);
  const step = workflow.indexOf(needle);
  const publish = workflow.search(/^\s+npmc stage publish "/m);
  expect(step).toBeLessThan(publish);

  // OTSK-286 review follow-up: the step sits directly after the checkout and
  // node setup, before every credential read that follows the checkout in
  // the gate job (the qualification lookup, artifact reads and the
  // E2E_RECEIPT_READ_TOKEN step) -- not only before the npm token.
  const inGate = gate.indexOf(needle);
  const checkoutAt = gate.indexOf("actions/checkout@");
  const setupNode = gate.indexOf("actions/setup-node@");
  expect(checkoutAt).toBeGreaterThan(-1);
  expect(setupNode).toBeGreaterThan(checkoutAt);
  expect(inGate).toBeGreaterThan(setupNode);
  const firstCredentialAfterCheckout = gate.indexOf("secrets.", checkoutAt);
  expect(firstCredentialAfterCheckout).toBeGreaterThan(-1);
  expect(inGate).toBeLessThan(firstCredentialAfterCheckout);
  const e2eToken = gate.indexOf("secrets.E2E_RECEIPT_READ_TOKEN");
  expect(e2eToken).toBeGreaterThan(-1);
  expect(inGate).toBeLessThan(e2eToken);
});

async function importMutant(mutatedSource: string, name: string) {
  const file = join(
    repo,
    "scripts",
    `.otsk286-mutant-${process.pid}-${name}.mjs`,
  );
  await writeFile(file, mutatedSource);
  try {
    return (await import(pathToFileURL(file).href)) as {
      checkReleaseChangelogBaseline: typeof checkReleaseChangelogBaseline;
      requireReleaseChangelogBaseline: typeof requireReleaseChangelogBaseline;
    };
  } finally {
    await rm(file, { force: true });
  }
}

test("mutant: removing the notes check from the source makes exactly the predicted refusal rows flip to accepted", async () => {
  const needle = "if (!unreleased && !versioned)\n    return failed(";
  expect(source.split(needle).length - 1).toBe(1);
  const mutatedSource = source.replace(
    needle,
    "if (false)\n    return failed(",
  );
  expect(mutatedSource).not.toBe(source);
  const mutant = await importMutant(mutatedSource, "notes");
  const cases: Array<
    [string, { ok: boolean; tags: string[] } | object, string]
  > = [
    ["Unreleased notes", TAGS, UNRELEASED],
    ["version notes", TAGS, VERSIONED],
    ["no notes", TAGS, NEITHER],
    ["template-only", TAGS, TEMPLATE_ONLY],
    ["no tags", { ok: true, tags: [] }, UNRELEASED],
  ];
  const flipped = cases
    .filter(
      ([, tagsRead, text]) =>
        !checkReleaseChangelogBaseline({
          version: VERSION,
          commit: COMMIT,
          tagsRead: tagsRead as typeof TAGS,
          changelogRead: readOf(text),
          stalenessRead: STALE_CLEAN,
        }).ok,
    )
    .filter(
      ([, tagsRead, text]) =>
        mutant.checkReleaseChangelogBaseline({
          version: VERSION,
          commit: COMMIT,
          tagsRead: tagsRead as typeof TAGS,
          changelogRead: readOf(text),
          stalenessRead: STALE_CLEAN,
        }).ok,
    )
    .map(([label]) => label);
  // PREDICTION: exactly the missing-notes refusals flip; the accepted rows
  // stay accepted and the no-tags refusal stays refused.
  expect(flipped).toEqual(["no notes", "template-only"]);
  expect(
    mutant.checkReleaseChangelogBaseline({
      version: VERSION,
      commit: COMMIT,
      tagsRead: TAGS,
      changelogRead: readOf(UNRELEASED),
      stalenessRead: STALE_CLEAN,
    }).ok,
  ).toBe(true);
  expect(
    mutant.checkReleaseChangelogBaseline({
      version: VERSION,
      commit: COMMIT,
      tagsRead: { ok: true, tags: [] },
      changelogRead: readOf(UNRELEASED),
      stalenessRead: STALE_CLEAN,
    }).ok,
  ).toBe(false);
});

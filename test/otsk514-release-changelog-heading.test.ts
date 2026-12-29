import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  checkChangelogHeading,
  readChangelogAt,
  requireChangelogHeading,
} from "../scripts/publish-release.mjs";
import { runCommand } from "./helpers/spawn.ts";

/**
 * OTSK-514 (QCLI-499): a release tag that cannot produce its GitHub Release
 * notes must be refused on the publish path before any credential read or npm
 * call -- not at promote time after qualification and staging have consumed
 * the tag. The heading must exist in CHANGELOG.md AT THE RELEASE COMMIT.
 *
 * Rows: the pure check both ways, the real git read both ways, the source
 * order inside main(), and a mutation control that removes the heading check
 * from the source (not from its input) and proves the predicted refusal rows
 * flip to accepted.
 */

const repo = join(import.meta.dir, "..");
const VERSION = "1.0.0";
const COMMIT = "a".repeat(40);
const GOOD = [
  "# Changelog",
  "",
  "## 1.0.1 - 2026-12-21",
  "",
  "Next.",
  "",
  "## 1.0.0 - 2026-12-20",
  "",
  "First.",
].join("\n");
const MISSING = ["# Changelog", "", "## 0.9.0", "", "Older."].join("\n");
const EMPTY = [
  "# Changelog",
  "",
  "## 1.0.0",
  "",
  "## 0.9.0",
  "",
  "Older.",
].join("\n");
const FENCED = [
  "# Changelog",
  "",
  "```md",
  "## 1.0.0",
  "```",
  "",
  "Older.",
].join("\n");
const NEAR_MISS = ["# Changelog", "", "## 1.0.01", "", "Wrong."].join("\n");
const PLACEHOLDER = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "- Fixed a thing.",
  "",
  "## 1.0.0",
  "",
  "_Nothing yet._",
].join("\n");
const HEADING_ONLY = ["# Changelog", "", "## 1.0.0", "", "### Fixed"].join(
  "\n",
);
const DOUBLED = [
  "# Changelog",
  "",
  "## 1.0.0 - 2026-12-20",
  "",
  "First.",
  "",
  "## 1.0.0",
  "",
  "Second.",
].join("\n");
const LEFTOVER = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "- Left behind.",
  "",
  "## 1.0.0 - 2026-12-20",
  "",
  "First.",
].join("\n");
const RUNBOOK_FORM = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "_Nothing yet._",
  "",
  "## 1.0.0 - 2026-12-20",
  "",
  "- First.",
].join("\n");
const GATE_SCRIPT = join(
  repo,
  "scripts",
  "qualification",
  "release-changelog-baseline.mjs",
);

const readOf = (text: string) => ({ ok: true as const, text });

test("acceptance: a dated `## <version>` heading at the commit is accepted and names it", () => {
  const verdict = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(GOOD),
  });
  expect(verdict.ok).toBe(true);
  if (!verdict.ok) return;
  expect(verdict.message).toContain(`## ${VERSION}`);
  expect(verdict.message).toContain(COMMIT.slice(0, 7));
});

test("acceptance: a bracketed `## [<version>]` heading (Keep a Changelog) is accepted too", () => {
  const bracketed = [
    "# Changelog",
    "",
    "## [1.0.0] - 2026-12-20",
    "",
    "First.",
  ].join("\n");
  const verdict = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(bracketed),
  });
  expect(verdict.ok).toBe(true);
  if (!verdict.ok) return;
  expect(verdict.message).toContain(`## ${VERSION}`);
  expect(verdict.message).toContain(COMMIT.slice(0, 7));
});

test("refusal: a missing, empty, fenced or near-miss heading names the missing heading, the commit and the rename remedy", () => {
  const red: Array<[string, string]> = [
    ["missing heading", MISSING],
    ["empty section", EMPTY],
    ["fenced heading only", FENCED],
    ["near-miss version 1.0.01", NEAR_MISS],
  ];
  for (const [label, text] of red) {
    const verdict = checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: readOf(text),
    });
    expect(verdict.ok, label).toBe(false);
    if (verdict.ok) continue;
    expect(verdict.problem, label).toContain(`"## ${VERSION}"`);
    expect(verdict.problem, label).toContain(COMMIT);
    expect(verdict.problem, label).toContain(
      `rename "## Unreleased" to "## ${VERSION}"`,
    );
  }
});

test("refusal: a section holding only a placeholder or headings has no notes (OTSK-514 repair)", () => {
  for (const [label, text] of [
    ["placeholder", PLACEHOLDER],
    ["heading only", HEADING_ONLY],
  ] as const) {
    const verdict = checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: readOf(text),
    });
    expect(verdict.ok, label).toBe(false);
    if (verdict.ok) continue;
    expect(verdict.problem, label).toContain(`"## ${VERSION}"`);
    expect(verdict.problem, label).toContain("with no notes");
    expect(verdict.problem, label).toContain(
      `rename "## Unreleased" to "## ${VERSION}"`,
    );
  }
});

test("refusal: more than one heading for the version names the count and the merge remedy", () => {
  const verdict = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(DOUBLED),
  });
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.problem).toContain(`2 "## ${VERSION}" headings`);
    expect(verdict.problem).toContain("exactly one");
  }
  // A fenced duplicate is content, not a heading: accepted.
  const fenced = [
    "# Changelog",
    "",
    "## 1.0.0 - 2026-12-20",
    "",
    "First.",
    "",
    "```md",
    "## 1.0.0",
    "```",
  ].join("\n");
  expect(
    checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: readOf(fenced),
    }).ok,
  ).toBe(true);
});

test("acceptance with a warning: notes left under Unreleased beside the filled version section", () => {
  const verdict = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(LEFTOVER),
  });
  expect(verdict.ok).toBe(true);
  if (!verdict.ok) return;
  expect(verdict.warning).toContain('"## Unreleased"');
  // The runbook form (fresh empty Unreleased above the version) draws none.
  const clean = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(RUNBOOK_FORM),
  });
  expect(clean.ok).toBe(true);
  if (clean.ok) expect(clean.warning).toBeNull();
});

test("a failed read refuses naming what could not be read, never assumes the heading", () => {
  const failed = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: {
      ok: false,
      error: "fatal: path 'CHANGELOG.md' does not exist",
    },
  });
  expect(failed.ok).toBe(false);
  if (!failed.ok) {
    expect(failed.problem).toContain("CHANGELOG.md could not be read");
    expect(failed.problem).toContain(COMMIT);
    expect(failed.problem).toContain("does not exist");
    expect(failed.problem).toContain(`"## ${VERSION}"`);
  }

  const absent = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: null,
  });
  expect(absent.ok).toBe(false);
  if (!absent.ok) expect(absent.problem).toContain("no text");
});

test("readChangelogAt runs `git show <commit>:CHANGELOG.md` at the repository root", async () => {
  const calls: Array<{
    file: string;
    args: readonly string[];
    options: Record<string, unknown> | undefined;
  }> = [];
  const read = await readChangelogAt(COMMIT, {
    execFile: async (file, args, options) => {
      calls.push({ file, args: [...args], options });
      return { stdout: GOOD };
    },
  });
  expect(read).toEqual({ ok: true, text: GOOD });
  expect(calls).toHaveLength(1);
  expect(calls[0].file).toBe("git");
  expect(calls[0].args).toEqual(["show", `${COMMIT}:CHANGELOG.md`]);
  expect(calls[0].options?.cwd).toBe(repo);
});

test("readChangelogAt returns a failed git read with its first stderr line", async () => {
  const read = await readChangelogAt(COMMIT, {
    execFile: async () => {
      throw Object.assign(new Error("Command failed"), {
        stderr:
          "fatal: path 'CHANGELOG.md' does not exist in 'aaaaaaa'\nmore detail",
      });
    },
  });
  expect(read).toEqual({
    ok: false,
    error: "fatal: path 'CHANGELOG.md' does not exist in 'aaaaaaa'",
  });
});

function git(cwd: string, args: readonly string[]): string {
  const result = runCommand(["git", ...args], { cwd });
  if (result.exitCode !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

test("real git both ways: a committed heading is accepted, a missing one refused, and an uncommitted heading cannot mask it", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk514-changelog-"));
  try {
    git(work, ["init", "--quiet"]);
    git(work, ["config", "user.email", "otsk514@example.invalid"]);
    git(work, ["config", "user.name", "OTSK-514"]);
    git(work, ["config", "commit.gpgsign", "false"]);
    await writeFile(join(work, "CHANGELOG.md"), MISSING);
    git(work, ["add", "CHANGELOG.md"]);
    git(work, ["commit", "--quiet", "-m", "changelog without the heading"]);
    const missingCommit = git(work, ["rev-parse", "HEAD"]);

    const refused = await requireChangelogHeading({
      version: VERSION,
      commit: missingCommit,
      read: () => readChangelogAt(missingCommit, { cwd: work }),
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.problem).toContain(`"## ${VERSION}"`);
      expect(refused.problem).toContain(missingCommit);
    }

    // The working tree gains the heading, uncommitted: the read is at the
    // commit, so the same commit still refuses.
    await writeFile(join(work, "CHANGELOG.md"), GOOD);
    const stillRefused = await requireChangelogHeading({
      version: VERSION,
      commit: missingCommit,
      read: () => readChangelogAt(missingCommit, { cwd: work }),
    });
    expect(stillRefused.ok).toBe(false);

    git(work, ["add", "CHANGELOG.md"]);
    git(work, ["commit", "--quiet", "-m", "add the release heading"]);
    const goodCommit = git(work, ["rev-parse", "HEAD"]);
    const accepted = await requireChangelogHeading({
      version: VERSION,
      commit: goodCommit,
      read: () => readChangelogAt(goodCommit, { cwd: work }),
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.message).toContain(`## ${VERSION}`);

    // A commit whose CHANGELOG.md cannot be read fails closed and names it.
    const unknownCommit = "0".repeat(40);
    const unreadable = await requireChangelogHeading({
      version: VERSION,
      commit: unknownCommit,
      read: () => readChangelogAt(unknownCommit, { cwd: work }),
    });
    expect(unreadable.ok).toBe(false);
    if (!unreadable.ok) {
      expect(unreadable.problem).toContain("CHANGELOG.md could not be read");
      expect(unreadable.problem).toContain(unknownCommit);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

const manifest = (version: string) =>
  JSON.stringify({
    name: "t",
    version,
    files: ["src", "bin/opum-tasks.cjs", "README.md", "LICENSE"],
  });
const npmManifest = JSON.stringify({
  name: "@t/tasks-linux-x64",
  version: "1.1.0",
  files: ["bin/opum-tasks"],
});

/** A tagged v1.0.0 repo whose HEAD is version 1.1.0 with the given CHANGELOG. */
async function gateRepo(changelog: string): Promise<string> {
  const work = await mkdtemp(join(tmpdir(), "otsk514-gate-"));
  git(work, ["init", "--quiet"]);
  git(work, ["config", "user.email", "otsk514gate@example.invalid"]);
  git(work, ["config", "user.name", "OTSK-514-gate"]);
  git(work, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(work, "package.json"), manifest("1.0.0"));
  await writeFile(
    join(work, "CHANGELOG.md"),
    "# Changelog\n\n## 1.0.0\n\nOld.\n",
  );
  await mkdir(join(work, "npm", "tasks-linux-x64"), { recursive: true });
  await writeFile(
    join(work, "npm", "tasks-linux-x64", "package.json"),
    npmManifest,
  );
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "1.0.0"]);
  git(work, ["tag", "v1.0.0"]);
  await writeFile(join(work, "package.json"), manifest("1.1.0"));
  await writeFile(join(work, "CHANGELOG.md"), changelog);
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "1.1.0 changelog"]);
  return work;
}

const runGate = (rootDir: string) =>
  runCommand([process.execPath, GATE_SCRIPT, "--require", "--root", rootDir], {
    cwd: repo,
  });

test("the gate script requires the version heading: Unreleased notes without it exit 1, a placeholder-only section exits 1, the runbook form exits 0", async () => {
  const unheaded = await gateRepo(
    "# Changelog\n\n## Unreleased\n\n- change\n\n## 1.0.0\n\nOld.\n",
  );
  try {
    const refused = runGate(unheaded);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(`"## 1.1.0"`);
  } finally {
    await rm(unheaded, { recursive: true, force: true });
  }

  const placeholder = await gateRepo(
    "# Changelog\n\n## Unreleased\n\n- change\n\n## 1.1.0\n\n_Nothing yet._\n\n## 1.0.0\n\nOld.\n",
  );
  try {
    const refused = runGate(placeholder);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("with no notes");
  } finally {
    await rm(placeholder, { recursive: true, force: true });
  }

  const runbook = await gateRepo(
    "# Changelog\n\n## Unreleased\n\n_Nothing yet._\n\n## 1.1.0 - 2026-12-29\n\n- change\n\n## 1.0.0\n\nOld.\n",
  );
  try {
    const accepted = runGate(runbook);
    expect(accepted.exitCode).toBe(0);
    expect(accepted.stdout).toContain(`## 1.1.0`);
  } finally {
    await rm(runbook, { recursive: true, force: true });
  }

  // Notes left under Unreleased beside the filled section: exit 0, warned.
  const leftover = await gateRepo(
    "# Changelog\n\n## Unreleased\n\n- left behind\n\n## 1.1.0 - 2026-12-29\n\n- change\n\n## 1.0.0\n\nOld.\n",
  );
  try {
    const warned = runGate(leftover);
    expect(warned.exitCode).toBe(0);
    expect(warned.stderr).toContain('"## Unreleased"');
  } finally {
    await rm(leftover, { recursive: true, force: true });
  }
});

test("mutant: taking the heading requirement out of the gate script lets the Unreleased-only changelog through (exit 0)", async () => {
  const scriptSource = await readFile(GATE_SCRIPT, "utf8");
  const needle = "  const heading = await requireChangelogHeading({";
  expect(scriptSource.split(needle).length - 1).toBe(1);
  const mutantSource = scriptSource.replace(
    needle,
    '  const heading = { ok: true, problem: null, message: "heading check removed", warning: null };\n  await requireChangelogHeading({',
  );
  expect(mutantSource).not.toBe(scriptSource);
  const file = join(
    repo,
    "scripts",
    "qualification",
    `.otsk514-gate-mutant-${process.pid}.mjs`,
  );
  await writeFile(file, mutantSource);
  const unheaded = await gateRepo(
    "# Changelog\n\n## Unreleased\n\n- change\n\n## 1.0.0\n\nOld.\n",
  );
  try {
    const green = runCommand(
      [process.execPath, file, "--require", "--root", unheaded],
      { cwd: repo },
    );
    expect(green.exitCode).toBe(0);
  } finally {
    await rm(file, { force: true });
    await rm(unheaded, { recursive: true, force: true });
  }
});

const source = await readFile(
  join(repo, "scripts", "publish-release.mjs"),
  "utf8",
);

test("source order: the heading check runs before the receipt, qualification, credentials and any publish, and not only in real runs", () => {
  const heading = source.indexOf("await requireChangelogHeading(");
  expect(heading).toBeGreaterThan(-1);
  // Both inputs were read before the check, and it is in main().
  const mainStart = source.indexOf("async function main(");
  expect(heading).toBeGreaterThan(mainStart);
  expect(heading).toBeGreaterThan(source.indexOf('"rev-parse", "HEAD"'));
  for (const later of [
    "if (!receiptPath)",
    "const receipt = JSON.parse(await readFile(receiptPath",
    "validateReceipt(receipt",
    "await qualifyBundle({",
    "await resolveToken()",
    "await publishPlatformsThenWrapper({",
  ])
    expect(heading).toBeLessThan(source.indexOf(later));
  // Not behind a dry-run switch: a dry run answers "would this publish".
  expect(source.slice(mainStart, heading)).not.toMatch(
    /\bif\s*\([^)]*dryRun[^)]*\)/,
  );
  // The refusal exits non-zero and names the reason.
  const refusal = source.indexOf("if (!changelog.ok)");
  expect(refusal).toBeGreaterThan(heading);
  expect(source.slice(refusal, refusal + 160)).toContain("process.exit(1)");
});

async function importMutant(mutatedSource: string, name: string) {
  // Written beside the source so its relative imports resolve; removed in the
  // finally, so the tree is left clean.
  const file = join(
    repo,
    "scripts",
    `.otsk514-mutant-${process.pid}-${name}.mjs`,
  );
  await writeFile(file, mutatedSource);
  try {
    return (await import(pathToFileURL(file).href)) as {
      checkChangelogHeading: typeof checkChangelogHeading;
      requireChangelogHeading: typeof requireChangelogHeading;
    };
  } finally {
    await rm(file, { force: true });
  }
}

test("mutant: removing the heading check from the source makes exactly the predicted refusal rows flip to accepted", async () => {
  const needle = "  if (!section)\n    return {";
  expect(source.split(needle).length - 1).toBe(1);
  // Both halves of the heading check come out: the missing/empty-section
  // refusal and the no-notes refusal, so a null section cannot crash.
  const mutatedSource = source
    .replace(needle, "  if (false)\n    return {")
    .replace("if (!hasNotes(section.body))", "if (false)");
  expect(mutatedSource).not.toBe(source);
  const mutant = await importMutant(mutatedSource, "heading");
  const cases: Array<
    [string, Parameters<typeof checkChangelogHeading>[0]["changelogRead"]]
  > = [
    ["good heading", readOf(GOOD)],
    ["missing heading", readOf(MISSING)],
    ["empty section", readOf(EMPTY)],
    ["fenced heading only", readOf(FENCED)],
    ["read failure", { ok: false, error: "fatal: bad object" }],
  ];
  const flipped = cases
    .filter(
      ([, changelogRead]) =>
        !checkChangelogHeading({
          version: VERSION,
          commit: COMMIT,
          changelogRead,
        }).ok,
    )
    .filter(
      ([, changelogRead]) =>
        mutant.checkChangelogHeading({
          version: VERSION,
          commit: COMMIT,
          changelogRead,
        }).ok,
    )
    .map(([label]) => label);
  // PREDICTION: exactly the heading-check refusals flip to accepted; the
  // acceptance row stays accepted and the read-failure row stays refused.
  expect(flipped).toEqual([
    "missing heading",
    "empty section",
    "fenced heading only",
  ]);
  expect(
    mutant.checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: readOf(GOOD),
    }).ok,
  ).toBe(true);
  expect(
    mutant.checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: { ok: false, error: "fatal: bad object" },
    }).ok,
  ).toBe(false);

  // The same flip through the function main() calls: its injected read is
  // unchanged, only the check in the source was removed.
  const missingRead = async () => readOf(MISSING);
  expect(
    (
      await requireChangelogHeading({
        version: VERSION,
        commit: COMMIT,
        read: missingRead,
      })
    ).ok,
  ).toBe(false);
  expect(
    (
      await mutant.requireChangelogHeading({
        version: VERSION,
        commit: COMMIT,
        read: missingRead,
      })
    ).ok,
  ).toBe(true);
});

test("mutant: taking the hasNotes requirement out of the heading check makes exactly the placeholder rows flip to accepted", async () => {
  const needle = "if (!hasNotes(section.body))";
  expect(source.split(needle).length - 1).toBe(1);
  const mutatedSource = source.replace(needle, "if (false)");
  expect(mutatedSource).not.toBe(source);
  const mutant = await importMutant(mutatedSource, "hasnotes");
  for (const text of [PLACEHOLDER, HEADING_ONLY]) {
    expect(
      checkChangelogHeading({
        version: VERSION,
        commit: COMMIT,
        changelogRead: readOf(text),
      }).ok,
    ).toBe(false);
    expect(
      mutant.checkChangelogHeading({
        version: VERSION,
        commit: COMMIT,
        changelogRead: readOf(text),
      }).ok,
    ).toBe(true);
  }
  // The missing-heading refusal and the doubled-heading refusal stay.
  expect(
    mutant.checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: readOf(MISSING),
    }).ok,
  ).toBe(false);
  expect(
    mutant.checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: readOf(DOUBLED),
    }).ok,
  ).toBe(false);
});

test("mutant: taking the doubled-heading refusal out makes the doubled row flip to accepted", async () => {
  const needle = "if (headings.length > 1)";
  expect(source.split(needle).length - 1).toBe(1);
  const mutatedSource = source.replace(needle, "if (false)");
  expect(mutatedSource).not.toBe(source);
  const mutant = await importMutant(mutatedSource, "doubled");
  expect(
    checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: readOf(DOUBLED),
    }).ok,
  ).toBe(false);
  expect(
    mutant.checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: readOf(DOUBLED),
    }).ok,
  ).toBe(true);
  // The placeholder refusal stays.
  expect(
    mutant.checkChangelogHeading({
      version: VERSION,
      commit: COMMIT,
      changelogRead: readOf(PLACEHOLDER),
    }).ok,
  ).toBe(false);
});

test("mutant: taking the leftover-notes warning out makes the warning row go quiet", async () => {
  const needle =
    'const leftover = changelogSection(changelogRead.text, "Unreleased");';
  expect(source.split(needle).length - 1).toBe(1);
  const mutatedSource = source.replace(needle, "const leftover = null;");
  expect(mutatedSource).not.toBe(source);
  const mutant = await importMutant(mutatedSource, "leftover");
  const original = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(LEFTOVER),
  });
  expect(original.ok).toBe(true);
  if (original.ok) expect(original.warning).toBeTruthy();
  const quiet = mutant.checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(LEFTOVER),
  });
  expect(quiet.ok).toBe(true);
  if (quiet.ok) expect(quiet.warning).toBeNull();
});

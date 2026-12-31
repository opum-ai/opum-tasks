import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  breakingBumpProblems,
  hasNotes,
} from "../scripts/check-breaking-bump.mjs";
import {
  blankCommentLines,
  changelogSection,
  changelogVersionHeadings,
} from "../scripts/github-release.mjs";
import { checkChangelogHeading } from "../scripts/publish-release.mjs";
import {
  checkReleaseChanges,
  readReleaseChangesFile,
  readReleaseCommits,
  requireReleaseChanges,
  taskIds,
} from "../scripts/release-changes.mjs";
import { runCommand } from "./helpers/spawn.ts";

/**
 * OTSK-770: a release carries changes/<version>.json, read at the release
 * commit through git, listing every task whose change touches src/ since
 * the previous release tag, each with its changelog line or a reason it is
 * not for users. The check refuses when the file is missing, when a task of
 * a src-touching commit is not in the list (one message names them all),
 * when a commit names no task id, when a line does not stand in the
 * release's changelog section, and when a task id stands in that section
 * itself. Commits are read first-parent only, so a merge is judged by its
 * own subject, and a commit that does not touch src/ is not required.
 */

const repo = join(import.meta.dir, "..");
const GATE_SCRIPT = join(
  repo,
  "scripts",
  "qualification",
  "release-changelog-baseline.mjs",
);
const VERSION = "1.1.0";
const COMMIT = "a".repeat(40);
const TAGS = { ok: true as const, tags: ["v1.0.0"] };
const CHANGELOG_GOOD = [
  "# Changelog",
  "",
  "## 1.1.0 - 2026-12-29",
  "",
  "- The thing is fixed now.",
  "",
  "## 1.0.0",
  "",
  "Old.",
].join("\n");

type Facts = Parameters<typeof checkReleaseChanges>[0];
const readOf = (text: string) => ({ ok: true as const, text });
const fileOf = (value: unknown) => ({
  ok: true as const,
  text: typeof value === "string" ? value : JSON.stringify(value),
});
const commitsOf = (rows: Array<[string, string]>) => ({
  ok: true as const,
  commits: rows.map(([hash, subject]) => ({ hash, subject })),
});
const facts = (extra: Partial<Facts> = {}): Facts => ({
  version: VERSION,
  commit: COMMIT,
  tagsRead: TAGS,
  changesRead: fileOf({
    version: VERSION,
    changes: [{ task: "OTSK-760", line: "The thing is fixed" }],
  }),
  commitsRead: commitsOf([[COMMIT, "fix(OTSK-760): fix the thing"]]),
  changelogRead: readOf(CHANGELOG_GOOD),
  ...extra,
});

test("taskIds reads only OTSK-<n> and QCLI-<n> from a subject", () => {
  expect(taskIds("fix(OTSK-760): fix the thing")).toEqual(["OTSK-760"]);
  expect(taskIds("pair QCLI-280 and OTSK-771")).toEqual([
    "QCLI-280",
    "OTSK-771",
  ]);
  expect(taskIds("ruled by DEC-343, UTF-8 and SHA-256")).toEqual([]);
  expect(taskIds("OTSK-760 OTSK-760")).toEqual(["OTSK-760"]);
});

test("acceptance: a good list passes and names the file and the previous tag", () => {
  const verdict = checkReleaseChanges(facts());
  expect(verdict.ok).toBe(true);
  if (!verdict.ok) return;
  expect(verdict.message).toContain("changes/1.1.0.json");
  expect(verdict.message).toContain("v1.0.0");
  expect(verdict.message).toContain('"## 1.1.0 - 2026-12-29"');
  expect(verdict.previous?.tag).toBe("v1.0.0");
  expect(verdict.warnings).toEqual([]);
});

test("acceptance: a line may be a part of an entry, with list marks and white space runs compared away", () => {
  const verdict = checkReleaseChanges(
    facts({
      changelogRead: readOf(
        "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n  - The   thing   is fixed now.\n",
      ),
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "The thing is fixed" }],
      }),
    }),
  );
  expect(verdict.ok).toBe(true);

  // Several line entries for one task are allowed.
  const several = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [
          { task: "OTSK-760", line: "The thing is fixed" },
          { task: "OTSK-760", line: "The thing is fixed now" },
        ],
      }),
    }),
  );
  expect(several.ok).toBe(true);

  // A numbered list mark is compared away too.
  const numbered = checkReleaseChanges(
    facts({
      changelogRead: readOf(
        "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n1. The thing is fixed now.\n",
      ),
    }),
  );
  expect(numbered.ok).toBe(true);
});

test("refusals: a missing file reads as an empty list, and the unreadable reads", () => {
  // A missing file is an empty list, so the missing-task message names the
  // task to add (OTSK-770 review, point 1).
  const missing = checkReleaseChanges(
    facts({ changesRead: { ok: false, missing: true } }),
  );
  expect(missing.ok).toBe(false);
  if (!missing.ok) {
    expect(missing.problem).toContain("these tasks are missing");
    expect(missing.problem).toContain('{"task":"OTSK-760","line":""}');
    expect(missing.problem).toContain("v1.0.0");
  }

  // No commit touches src/: an empty list passes.
  const none = checkReleaseChanges(
    facts({
      changesRead: { ok: false, missing: true },
      commitsRead: commitsOf([]),
    }),
  );
  expect(none.ok).toBe(true);
  if (!none.ok) return;
  expect(none.message).toContain("0 commit(s)");

  const readError = checkReleaseChanges(
    facts({ changesRead: { ok: false, error: "fatal: bad object" } }),
  );
  expect(readError.ok).toBe(false);
  if (!readError.ok) expect(readError.problem).toContain("could not be read");
});

test("refusals: a wrong version, broken JSON and unknown fields name the reason", () => {
  const wrongVersion = checkReleaseChanges(
    facts({ changesRead: fileOf({ version: "1.0.9", changes: [] }) }),
  );
  expect(wrongVersion.ok).toBe(false);
  if (!wrongVersion.ok)
    expect(wrongVersion.problem).toContain('carries version "1.0.9"');

  const broken = checkReleaseChanges(
    facts({ changesRead: fileOf("{not json") }),
  );
  expect(broken.ok).toBe(false);
  if (!broken.ok) expect(broken.problem).toContain("not valid JSON");

  const unknown = checkReleaseChanges(
    facts({ changesRead: fileOf({ version: VERSION, changes: [], extra: 1 }) }),
  );
  expect(unknown.ok).toBe(false);
  if (!unknown.ok) expect(unknown.problem).toContain("unknown top-level field");
  const unknownEntry = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "The thing is fixed", why: 1 }],
      }),
    }),
  );
  expect(unknownEntry.ok).toBe(false);
  if (!unknownEntry.ok) expect(unknownEntry.problem).toContain("unknown field");
});

test("refusals: entry and commits entry shapes", () => {
  const cases: Array<[string, unknown]> = [
    [
      "both kinds",
      {
        version: VERSION,
        changes: [
          { task: "OTSK-760", line: "The thing is fixed", notForUsers: "why" },
        ],
      },
    ],
    ["neither kind", { version: VERSION, changes: [{ task: "OTSK-760" }] }],
    [
      "empty line",
      { version: VERSION, changes: [{ task: "OTSK-760", line: "  " }] },
    ],
    [
      "empty reason",
      { version: VERSION, changes: [{ task: "OTSK-760", notForUsers: "" }] },
    ],
    [
      "bad task",
      {
        version: VERSION,
        changes: [{ task: "DEC-343", line: "The thing is fixed" }],
      },
    ],
  ];
  for (const [label, value] of cases) {
    const verdict = checkReleaseChanges(facts({ changesRead: fileOf(value) }));
    expect(verdict.ok, label).toBe(false);
    if (verdict.ok) continue;
    expect(verdict.problem, label).toContain("changes[0]");
  }

  const mixed = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [
          { task: "OTSK-760", line: "The thing is fixed" },
          { task: "OTSK-760", notForUsers: "why" },
        ],
      }),
    }),
  );
  expect(mixed.ok).toBe(false);
  if (!mixed.ok) expect(mixed.problem).toContain("entries of both kinds");

  const shortCommit = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "The thing is fixed" }],
        commits: [{ commit: "abc123", task: "OTSK-760" }],
      }),
    }),
  );
  expect(shortCommit.ok).toBe(false);
  if (!shortCommit.ok)
    expect(shortCommit.problem).toContain("at least 7 hex digits");

  const bothCommit = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [],
        commits: [{ commit: "abcdef1", task: "OTSK-760", notForUsers: "why" }],
      }),
    }),
  );
  expect(bothCommit.ok).toBe(false);
  if (!bothCommit.ok) expect(bothCommit.problem).toContain("commits[0]");
});

test("refusals: every missing task is named in one message with a pasteable line and the subject", () => {
  const verdict = checkReleaseChanges(
    facts({
      commitsRead: commitsOf([
        ["b".repeat(40), "fix(OTSK-760): fix the thing"],
        ["c".repeat(40), "fix(OTSK-769): fix another thing"],
      ]),
      changesRead: fileOf({ version: VERSION, changes: [] }),
    }),
  );
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.problem).toContain('{"task":"OTSK-760","line":""}');
    expect(verdict.problem).toContain('{"task":"OTSK-769","line":""}');
    expect(verdict.problem).toContain("fix(OTSK-760): fix the thing");
    expect(verdict.problem).toContain("fix(OTSK-769): fix another thing");
    expect(verdict.problem).toContain("these tasks are missing");
  }
});

test("refusals: a commit with no task id names its short hash and subject", () => {
  const verdict = checkReleaseChanges(
    facts({
      commitsRead: commitsOf([["b".repeat(40), "tidy up the internals"]]),
    }),
  );
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.problem).toContain("b".repeat(7));
    expect(verdict.problem).toContain("tidy up the internals");
    expect(verdict.problem).toContain('"commits"');
  }
});

test("refusals: a line must stand in the version section, fall back to Unreleased, and be long enough", () => {
  const notStanding = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [
          { task: "OTSK-760", line: "words that never stand anywhere" },
        ],
      }),
    }),
  );
  expect(notStanding.ok).toBe(false);
  if (!notStanding.ok) {
    expect(notStanding.problem).toContain("must stand");
    expect(notStanding.problem).toContain("OTSK-760");
    expect(notStanding.problem).toContain('"## 1.1.0 - 2026-12-29"');
  }

  // No version section yet: the lines stand in Unreleased.
  const unreleased = checkReleaseChanges(
    facts({
      changelogRead: readOf(
        "# Changelog\n\n## Unreleased\n\n- The thing is fixed now.\n",
      ),
    }),
  );
  expect(unreleased.ok).toBe(true);
  if (unreleased.ok) expect(unreleased.message).toContain('"## Unreleased"');

  // Neither section: refused, never a vacuous pass.
  const none = checkReleaseChanges(
    facts({
      changelogRead: readOf("# Changelog\n\nIntro.\n"),
    }),
  );
  expect(none.ok).toBe(false);
  if (!none.ok)
    expect(none.problem).toContain('no non-empty "## 1.1.0" section');

  // A line under 15 characters cannot be checked as a part of an entry.
  const short = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "short" }],
      }),
    }),
  );
  expect(short.ok).toBe(false);
  if (!short.ok) expect(short.problem).toContain("at least 15 characters");
});

test("refusals: a task id in the version section refuses; the public changelog stays without task numbers", () => {
  const verdict = checkReleaseChanges(
    facts({
      changelogRead: readOf(
        "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n- The thing is fixed (OTSK-760).\n",
      ),
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", notForUsers: "internal" }],
      }),
    }),
  );
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.problem).toContain("task id(s) OTSK-760");
    expect(verdict.problem).toContain("without task numbers");
  }

  // An id inside an HTML comment is not part of the public changelog.
  const commented = checkReleaseChanges(
    facts({
      changelogRead: readOf(
        "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n- The thing is fixed now.\n<!-- OTSK-999 -->\n",
      ),
    }),
  );
  expect(commented.ok).toBe(true);
});

test("warnings: an entry whose task no commit names, and a commits entry naming no commit, warn but do not refuse", () => {
  const verdict = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [
          { task: "OTSK-760", line: "The thing is fixed" },
          { task: "OTSK-999", notForUsers: "not shipped" },
        ],
      }),
    }),
  );
  expect(verdict.ok).toBe(true);
  if (verdict.ok) {
    expect(verdict.warnings.join(" ")).toContain("OTSK-999");
    expect(verdict.warnings.join(" ")).toContain("may be stale");
  }

  const dangling = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "The thing is fixed" }],
        commits: [{ commit: "deadbeef", notForUsers: "why" }],
      }),
    }),
  );
  expect(dangling.ok).toBe(true);
  if (dangling.ok)
    expect(dangling.warnings.join(" ")).toContain("names no commit");
});

test("fail closed: tags, the commit list, the changelog and the file read refuse by name, never as nothing to do", () => {
  const tags = checkReleaseChanges(
    facts({ tagsRead: { ok: false, error: "fatal: not a git repository" } }),
  );
  expect(tags.ok).toBe(false);
  if (!tags.ok) expect(tags.problem).toContain("could not list release tags");

  const onlyOwnTag = checkReleaseChanges(
    facts({ tagsRead: { ok: true, tags: ["v1.1.0"] } }),
  );
  expect(onlyOwnTag.ok).toBe(false);
  if (!onlyOwnTag.ok)
    expect(onlyOwnTag.problem).toContain("other than the release's own tag");

  const commits = checkReleaseChanges(
    facts({ commitsRead: { ok: false, error: "fatal: bad revision" } }),
  );
  expect(commits.ok).toBe(false);
  if (!commits.ok)
    expect(commits.problem).toContain("could not list the commits");

  const changelog = checkReleaseChanges(
    facts({ changelogRead: { ok: false, error: "fatal: bad object" } }),
  );
  expect(changelog.ok).toBe(false);
  if (!changelog.ok)
    expect(changelog.problem).toContain("CHANGELOG.md could not be read");
});

test("readReleaseChangesFile asks git ls-tree then git show, and classifies a missing path", async () => {
  const calls: string[][] = [];
  const present = await readReleaseChangesFile(VERSION, COMMIT, {
    cwd: "/repo",
    execFile: async (_file, args) => {
      calls.push([...args]);
      if (args[0] === "show")
        return { stdout: '{"version":"1.1.0","changes":[]}\n' };
      return { stdout: `changes/${VERSION}.json\n` };
    },
  });
  expect(present).toEqual({
    ok: true,
    text: '{"version":"1.1.0","changes":[]}\n',
  });
  expect(calls).toEqual([
    ["ls-tree", "--name-only", COMMIT, "--", `changes/${VERSION}.json`],
    ["show", `${COMMIT}:changes/${VERSION}.json`],
  ]);

  // Presence is asked of the tree listing, never of an error message's
  // wording: empty output means the file is missing, even when git would
  // name the working tree in its message (OTSK-770 review, point 1).
  const absent = await readReleaseChangesFile(VERSION, COMMIT, {
    execFile: async () => ({ stdout: "" }),
  });
  expect(absent).toEqual({ ok: false, missing: true });

  const broken = await readReleaseChangesFile(VERSION, COMMIT, {
    execFile: async () => {
      throw Object.assign(new Error("broken"), {
        stderr: "fatal: bad object\nmore",
      });
    },
  });
  expect(broken).toEqual({ ok: false, error: "fatal: bad object" });
});

test("readReleaseCommits parses hash and subject per line and fails closed", async () => {
  const read = await readReleaseCommits("v1.0.0", COMMIT, {
    cwd: "/repo",
    execFile: async () => ({
      stdout:
        `${"b".repeat(40)}\tfix(OTSK-760): fix the thing\n` +
        `${"c".repeat(40)}\ttidy up\n`,
    }),
  });
  expect(read).toEqual({
    ok: true,
    commits: [
      { hash: "b".repeat(40), subject: "fix(OTSK-760): fix the thing" },
      { hash: "c".repeat(40), subject: "tidy up" },
    ],
  });

  const failed = await readReleaseCommits("v1.0.0", COMMIT, {
    execFile: async () => {
      throw Object.assign(new Error("x"), {
        stderr: "fatal: bad revision\nmore",
      });
    },
  });
  expect(failed).toEqual({ ok: false, error: "fatal: bad revision" });
});

test("requireReleaseChanges skips the commit read when no earlier tag exists and refuses by name", async () => {
  const cwd = await realRepoCwd();
  try {
    let commitsRead = false;
    const verdict = await requireReleaseChanges({
      version: VERSION,
      commit: COMMIT,
      cwd,
      readTags: async () => ({ ok: true, tags: ["v1.1.0"] }),
      readChanges: async () => ({ ok: false, missing: true }),
      readChangelog: async () => ({ ok: true, text: "" }),
      readCommits: async () => {
        commitsRead = true;
        return { ok: true, commits: [] };
      },
    });
    expect(commitsRead).toBe(false);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok)
      expect(verdict.problem).toContain("other than the release's own tag");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

function git(cwd: string, args: readonly string[]): string {
  const result = runCommand(["git", ...args], { cwd });
  if (result.exitCode !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function initRepo(dir: string): Promise<void> {
  git(dir, ["init", "--quiet"]);
  git(dir, ["config", "user.email", "otsk770@example.invalid"]);
  git(dir, ["config", "user.name", "OTSK-770"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
}

/** A real git directory, for the shallow-clone read that refuses otherwise. */
async function realRepoCwd(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "otsk770-cwd-"));
  await initRepo(dir);
  return dir;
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

const manifest = (version: string) =>
  JSON.stringify({
    name: "t",
    version,
    files: ["src", "bin/opum-tasks.cjs", "README.md", "LICENSE"],
  });
const npmManifest = JSON.stringify({
  name: "@t/tasks-linux-x64",
  version: "1.0.0",
  files: ["bin/opum-tasks"],
});
const CHANGELOG_RELEASE = [
  "# Changelog",
  "",
  "## 1.1.0 - 2026-12-29",
  "",
  "- The thing is fixed now.",
  "",
  "## 1.0.0",
  "",
  "Old.",
].join("\n");
const changesFile = (
  changes: unknown[],
  commits?: unknown[],
  version = VERSION,
) =>
  JSON.stringify({
    version,
    changes,
    ...(commits ? { commits } : {}),
  });

const runGate = (rootDir: string) =>
  runCommand([process.execPath, GATE_SCRIPT, "--require", "--root", rootDir], {
    cwd: repo,
  });

test("real git: a good release passes the whole gate script end to end", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-good-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.0"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.0\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.0"]);
    const head = await commitFiles(work, "fix(OTSK-760): fix the thing", {
      "package.json": manifest("1.1.0"),
      "CHANGELOG.md":
        "# Changelog\n\n## Unreleased\n\n_Nothing yet._\n\n## 1.1.0 - 2026-12-29\n\n- The thing is fixed now.\n\n## 1.0.0\n\nOld.\n",
      "src/a.ts": "export const a = 2;\n",
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-760", line: "The thing is fixed" },
      ]),
    });
    const verdict = await requireReleaseChanges({
      version: "1.1.0",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.previous?.tag).toBe("v1.0.0");
    expect(verdict.message).toContain("changes/1.1.0.json");

    const cli = runGate(work);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain("changes/1.1.0.json");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("real git: missing file, missing task and a line outside the changelog each refuse, then the repaired release passes", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-refusals-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.0"),
      "CHANGELOG.md": CHANGELOG_RELEASE,
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.0"]);
    const first = await commitFiles(work, "fix(OTSK-760): fix the thing", {
      "src/a.ts": "export const a = 2;\n",
    });
    const missing = await requireReleaseChanges({
      version: VERSION,
      commit: first,
      cwd: work,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.problem).toContain("these tasks are missing");
      expect(missing.problem).toContain('{"task":"OTSK-760","line":""}');
      expect(missing.problem).toContain("v1.0.0");
    }

    const second = await commitFiles(work, "list only OTSK-999", {
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-999", line: "The thing is fixed" },
      ]),
    });
    const absent = await requireReleaseChanges({
      version: VERSION,
      commit: second,
      cwd: work,
    });
    expect(absent.ok).toBe(false);
    if (!absent.ok) {
      expect(absent.problem).toContain('{"task":"OTSK-760","line":""}');
      expect(absent.problem).toContain("fix(OTSK-760): fix the thing");
      expect(absent.problem).toContain("these tasks are missing");
    }

    const third = await commitFiles(
      work,
      "list a line that is not in the changelog",
      {
        "changes/1.1.0.json": changesFile([
          { task: "OTSK-760", line: "words that never stand in the changelog" },
        ]),
      },
    );
    const notStanding = await requireReleaseChanges({
      version: VERSION,
      commit: third,
      cwd: work,
    });
    expect(notStanding.ok).toBe(false);
    if (!notStanding.ok) {
      expect(notStanding.problem).toContain("must stand");
      expect(notStanding.problem).toContain("OTSK-760");
    }

    const fixed = await commitFiles(work, "list the real line", {
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-760", line: "The thing is fixed" },
      ]),
    });
    const accepted = await requireReleaseChanges({
      version: VERSION,
      commit: fixed,
      cwd: work,
    });
    expect(accepted.ok).toBe(true);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("real git: a commit that names no task is refused with its short hash and subject, and both ways out repair it", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-noid-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.0"),
      "CHANGELOG.md": CHANGELOG_RELEASE,
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.0"]);
    const head = await commitFiles(work, "tidy up the internals", {
      "src/a.ts": "export const a = 2;\n",
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-760", line: "The thing is fixed" },
      ]),
    });
    const refused = await requireReleaseChanges({
      version: VERSION,
      commit: head,
      cwd: work,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.problem).toContain(head.slice(0, 7));
      expect(refused.problem).toContain("tidy up the internals");
      expect(refused.problem).toContain('"commits"');
    }

    // Way out one: the commit is not for users.
    const excused = await commitFiles(work, "excuse the commit", {
      "changes/1.1.0.json": changesFile(
        [],
        [{ commit: head.slice(0, 8), notForUsers: "internal refactor" }],
      ),
    });
    const one = await requireReleaseChanges({
      version: VERSION,
      commit: excused,
      cwd: work,
    });
    expect(one.ok).toBe(true);

    // Way out two: the commit is assigned a task the list covers.
    const assigned = await commitFiles(work, "assign the commit a task", {
      "changes/1.1.0.json": changesFile(
        [{ task: "OTSK-761", line: "The thing is fixed" }],
        [{ commit: head.slice(0, 7), task: "OTSK-761" }],
      ),
    });
    const two = await requireReleaseChanges({
      version: VERSION,
      commit: assigned,
      cwd: work,
    });
    expect(two.ok).toBe(true);
    if (two.ok) expect(two.message).toContain("changes/1.1.0.json");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("real git: at the release's own tag the range still runs from the previous tag", async () => {
  const missing = await mkdtemp(join(tmpdir(), "otsk770-owntag-missing-"));
  try {
    await initRepo(missing);
    await commitFiles(missing, "baseline", {
      "package.json": manifest("1.0.0"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.0\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(missing, ["tag", "v1.0.0"]);
    const head = await commitFiles(missing, "fix(OTSK-760): fix the thing", {
      "src/a.ts": "export const a = 2;\n",
    });
    git(missing, ["tag", "v1.1.0"]);
    const verdict = await requireReleaseChanges({
      version: VERSION,
      commit: head,
      cwd: missing,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.problem).toContain("these tasks are missing");
      expect(verdict.previous?.tag).toBe("v1.0.0");
    }
  } finally {
    await rm(missing, { recursive: true, force: true });
  }

  const listed = await mkdtemp(join(tmpdir(), "otsk770-owntag-listed-"));
  try {
    await initRepo(listed);
    await commitFiles(listed, "baseline", {
      "package.json": manifest("1.0.0"),
      "CHANGELOG.md": CHANGELOG_RELEASE,
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(listed, ["tag", "v1.0.0"]);
    const head = await commitFiles(listed, "fix(OTSK-760): fix the thing", {
      "src/a.ts": "export const a = 2;\n",
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-760", line: "The thing is fixed" },
      ]),
    });
    git(listed, ["tag", "v1.1.0"]);
    const verdict = await requireReleaseChanges({
      version: VERSION,
      commit: head,
      cwd: listed,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.previous?.tag).toBe("v1.0.0");
  } finally {
    await rm(listed, { recursive: true, force: true });
  }
});

test("real git: a commit that does not touch src/ is not required, and a merge commit is judged by its first parent", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-merge-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.0"),
      "CHANGELOG.md": CHANGELOG_RELEASE,
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.0"]);
    git(work, ["branch", "mainline"]);
    git(work, ["checkout", "--quiet", "mainline"]);
    await commitFiles(work, "fix(OTSK-760): fix the thing", {
      "src/a.ts": "export const a = 2;\n",
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-760", line: "The thing is fixed" },
      ]),
    });

    // A docs commit names OTSK-999 but does not touch src/: not required.
    const docsCommit = await commitFiles(
      work,
      "docs(OTSK-999): explain the CLI",
      {
        "docs/guide.md": "# guide\n",
      },
    );
    let verdict = await requireReleaseChanges({
      version: VERSION,
      commit: docsCommit,
      cwd: work,
    });
    expect(verdict.ok).toBe(true);

    // Listing OTSK-999 anyway is only a warning on stderr shape.
    const extra = await commitFiles(work, "list OTSK-999 too", {
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-760", line: "The thing is fixed" },
        { task: "OTSK-999", notForUsers: "docs only" },
      ]),
    });
    verdict = await requireReleaseChanges({
      version: VERSION,
      commit: extra,
      cwd: work,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.warnings.join(" ")).toContain("OTSK-999");

    await commitFiles(work, "drop OTSK-999", {
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-760", line: "The thing is fixed" },
      ]),
    });

    // A branch from the tag changes src, then merges. The merge commit is on
    // the first-parent chain and names no task id, and its second-parent
    // side -- the OTSK-762 commit -- is asked for too (O1): a merge must not
    // hide the tasks of the branch it brings in.
    git(work, ["checkout", "--quiet", "-b", "feature", "v1.0.0"]);
    await commitFiles(work, "feat(OTSK-762): add the feature", {
      "src/feature.ts": "export const f = 1;\n",
    });
    git(work, ["checkout", "--quiet", "mainline"]);
    git(work, [
      "merge",
      "--quiet",
      "--no-ff",
      "feature",
      "-m",
      "Merge branch 'feature'",
    ]);
    const merged = git(work, ["rev-parse", "HEAD"]);
    verdict = await requireReleaseChanges({
      version: VERSION,
      commit: merged,
      cwd: work,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.problem).toContain('{"task":"OTSK-762","line":""}');
      expect(verdict.problem).toContain("feat(OTSK-762): add the feature");
      expect(verdict.problem).toContain("these tasks are missing");
    }

    // The way out: excuse the merge commit, and list the task the branch
    // brought in.
    const excused = await commitFiles(work, "excuse the merge", {
      "changes/1.1.0.json": changesFile(
        [
          { task: "OTSK-760", line: "The thing is fixed" },
          { task: "OTSK-762", notForUsers: "merged in via 'feature'" },
        ],
        [{ commit: merged.slice(0, 8), notForUsers: "merge commit" }],
      ),
    });
    verdict = await requireReleaseChanges({
      version: VERSION,
      commit: excused,
      cwd: work,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.warnings).toEqual([]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("real git: Windows line ends in the changes file and in CHANGELOG.md are read like LF", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-crlf-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.0"),
      "CHANGELOG.md": "# Changelog\r\n\r\n## 1.0.0\r\n\r\nOld.\r\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.0"]);
    const head = await commitFiles(work, "fix(OTSK-760): fix the thing", {
      "package.json": manifest("1.1.0"),
      "CHANGELOG.md":
        "# Changelog\r\n\r\n## Unreleased\r\n\r\n_Nothing yet._\r\n\r\n## 1.1.0 - 2026-12-29\r\n\r\n- The thing is fixed now.\r\n\r\n## 1.0.0\r\n\r\nOld.\r\n",
      "src/a.ts": "export const a = 2;\r\n",
      "changes/1.1.0.json":
        '{\r\n  "version": "1.1.0",\r\n  "changes": [\r\n    { "task": "OTSK-760", "line": "The thing is fixed" }\r\n  ]\r\n}\r\n',
    });
    const verdict = await requireReleaseChanges({
      version: VERSION,
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(true);

    const cli = runGate(work);
    expect(cli.exitCode).toBe(0);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("empty notes: a section holding only rules has no notes, and a TBD stays notes", () => {
  for (const body of ["---", "---\n***\n___", "____", "****"]) {
    expect(hasNotes(body), body).toBe(false);
  }
  expect(hasNotes("TBD")).toBe(true);
  expect(hasNotes("- a note")).toBe(true);
  expect(hasNotes("-")).toBe(false);
  // A bullet with nothing but a hidden comment shows nothing.
  expect(hasNotes("- <!-- todo -->")).toBe(false);
  expect(hasNotes("- <!-- todo\n  later\n  -->")).toBe(false);
  expect(hasNotes("- The marker `<!--` is now kept.")).toBe(true);
  const verdict = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(
      "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n---\n***\n___\n",
    ),
  });
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) expect(verdict.problem).toContain("with no notes");
});

test("empty notes: a version heading inside an HTML comment is not a section", () => {
  const commented = [
    "# Changelog",
    "",
    "<!--",
    "## 1.1.0 - old",
    "- hidden",
    "-->",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "- real note",
  ].join("\n");
  const result = breakingBumpProblems(commented, VERSION);
  expect(result.problems).toEqual([]);
  expect(result.versionSectionsRead).toBe(1);
  expect(result.source).toBe("## 1.1.0 - 2026-12-29");

  const onlyComment = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "- real note",
    "",
    "<!--",
    "## 1.1.0 - old",
    "- hidden",
    "-->",
  ].join("\n");
  const fallback = breakingBumpProblems(onlyComment, VERSION);
  expect(fallback.problems).toEqual([]);
  expect(fallback.versionSectionsRead).toBe(0);
  expect(fallback.source).toBe("## Unreleased");
});

// --- OTSK-770 repairs after the review ---

const COMMENT_HIDDEN = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "<!--",
  "## 1.1.0 - 2026-12-29",
  "",
  "- A hidden note stands here.",
  "-->",
  "",
  "## 1.0.2",
  "",
  "Old.",
].join("\n");

test("repair 1: a section inside a comment is not release notes -- the heading check, the list check and the gate all refuse", async () => {
  const heading = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(COMMENT_HIDDEN),
  });
  expect(heading.ok).toBe(false);
  if (!heading.ok)
    expect(heading.problem).toContain('has no "## 1.1.0" section');

  const list = checkReleaseChanges(
    facts({ changelogRead: readOf(COMMENT_HIDDEN) }),
  );
  expect(list.ok).toBe(false);
  if (!list.ok)
    expect(list.problem).toContain('no non-empty "## 1.1.0" section');

  const work = await mkdtemp(join(tmpdir(), "otsk770-comment-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.2"]);
    await commitFiles(work, "fix(OTSK-760): hidden notes", {
      "package.json": manifest(VERSION),
      "CHANGELOG.md": COMMENT_HIDDEN,
      "src/a.ts": "export const a = 2;\n",
    });
    const cli = runGate(work);
    expect(cli.exitCode).toBe(1);
    expect(cli.stderr).toContain("neither a non-empty");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("repair 1: a commented draft heading above the real one is not a second heading -- the gate passes end to end", async () => {
  const draftChangelog = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "_Nothing yet._",
    "",
    "<!--",
    "## 1.1.0 - draft",
    "",
    "- draft notes",
    "-->",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "- The thing is fixed now.",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  expect(changelogVersionHeadings(draftChangelog, VERSION)).toEqual([
    "## 1.1.0 - 2026-12-29",
  ]);

  const work = await mkdtemp(join(tmpdir(), "otsk770-draft-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.2"]);
    await commitFiles(work, "fix(OTSK-760): fix the thing", {
      "package.json": manifest(VERSION),
      "CHANGELOG.md": draftChangelog,
      "src/a.ts": "export const a = 2;\n",
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-760", line: "The thing is fixed" },
      ]),
    });
    const cli = runGate(work);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain("changes/1.1.0.json");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("repair 2: a `<!--` in inline code or in a fence is text, not a comment", () => {
  // B: the breaking-heading reader still sees the next version heading.
  const text = [
    "# Changelog",
    "",
    "## 1.1.0",
    "",
    "### Changed (breaking)",
    "",
    "- The marker `<!--` is now kept.",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const result = breakingBumpProblems(text, "1.1.0");
  expect(result.previous).toBe("1.0.2");
  expect(result.breaking).toBe(true);
  expect(result.problems).toEqual([]);

  // R: the release list check still finds the line.
  const changelog = [
    "# Changelog",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "- The marker `<!--` in a document is now kept as it is.",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const verdict = checkReleaseChanges(
    facts({
      changelogRead: readOf(changelog),
      changesRead: fileOf({
        version: VERSION,
        changes: [
          {
            task: "OTSK-760",
            line: "The marker `<!--` in a document is now kept as it is.",
          },
        ],
      }),
    }),
  );
  expect(verdict.ok).toBe(true);

  // A line-start `<!--` inside a code block is content, not a comment start.
  const fenced = [
    "# Changelog",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "```html",
    "<!-- a comment in a code block -->",
    "```",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  expect(changelogSection(fenced, VERSION)?.body).toContain(
    "<!-- a comment in a code block -->",
  );
});

test("repair 3: a commented-out part no longer counts for the section above it", () => {
  const first = [
    "# Changelog",
    "",
    "## 1.0.3",
    "",
    "- fix",
    "",
    "<!--",
    "## 1.1.0",
    "### Changed (breaking)",
    "-->",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const a = breakingBumpProblems(first, "1.0.3");
  expect(a.problems).toEqual([]);
  expect(a.previous).toBe("1.0.2");

  const second = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "- a note",
    "",
    "<!--",
    "## 1.1.0",
    "### Changed (breaking)",
    "-->",
  ].join("\n");
  const b = breakingBumpProblems(second, "1.1.0");
  expect(b.source).toBe("## Unreleased");
  expect(b.problems).toEqual([]);
});

test("repair 4: a tag whose commit was refused does not start the range; the walk passes it over and names both tags", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-refusedtag-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.2"]);
    await commitFiles(work, "feat(OTSK-20): add twenty", {
      "src/twenty.ts": "export const t = 20;\n",
    });
    await commitFiles(work, "feat(OTSK-21): add twenty-one", {
      "src/twentyone.ts": "export const t = 21;\n",
    });
    const tagged = await commitFiles(work, "release 1.1.0 without a list", {
      "package.json": manifest("1.1.0"),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n- Some notes.\n\n## 1.0.2\n\nOld.\n",
    });
    git(work, ["tag", "v1.1.0"]);
    const refused = await requireReleaseChanges({
      version: "1.1.0",
      commit: tagged,
      cwd: work,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok)
      expect(refused.problem).toContain("these tasks are missing");

    // Only the version raised: before the repair this passed with "no commit
    // touches src/ between v1.1.0 and ..."; now the range starts at v1.0.2
    // and both tasks are required, with the passed-over tag named and its
    // short reason (OTSK-770 review O4).
    const head = await commitFiles(work, "raise the version to 1.1.1", {
      "package.json": manifest("1.1.1"),
    });
    const verdict = await requireReleaseChanges({
      version: "1.1.1",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.previous?.tag).toBe("v1.0.2");
      expect(verdict.problem).toContain('{"task":"OTSK-20","line":""}');
      expect(verdict.problem).toContain('{"task":"OTSK-21","line":""}');
      expect(verdict.problem).toContain("since v1.0.2");
      expect(verdict.problem).toContain("passed over");
      expect(verdict.problem).toContain("v1.1.0 (no list)");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("repair 4: a newer tag with a good list starts the range", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-goodtag-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.2"]);
    await commitFiles(work, "feat(OTSK-20): add twenty", {
      "src/twenty.ts": "export const t = 20;\n",
    });
    await commitFiles(work, "feat(OTSK-21): add twenty-one", {
      "src/twentyone.ts": "export const t = 21;\n",
    });
    const tagged = await commitFiles(work, "release 1.1.0 with a list", {
      "package.json": manifest("1.1.0"),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n- Some notes.\n\n## 1.0.2\n\nOld.\n",
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-20", notForUsers: "internal" },
        { task: "OTSK-21", notForUsers: "internal" },
      ]),
    });
    git(work, ["tag", "v1.1.0"]);
    const head = await commitFiles(work, "raise the version to 1.1.1", {
      "package.json": manifest("1.1.1"),
    });
    const verdict = await requireReleaseChanges({
      version: "1.1.1",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.previous?.tag).toBe("v1.1.0");
      expect(verdict.message).toContain("v1.1.0");
      expect(verdict.message).not.toContain("passing over");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("repair 4: a read error on the way to a tag's commit refuses, it does not pass the tag over", async () => {
  const cwd = await realRepoCwd();
  try {
    const verdict = await requireReleaseChanges({
      version: "1.1.1",
      commit: COMMIT,
      cwd,
      readTags: async () => ({ ok: true, tags: ["v1.1.0", "v1.0.2"] }),
      readTagCommit: async () => ({ ok: false, error: "fatal: bad object" }),
      readChanges: async () => {
        throw new Error("must not be read");
      },
      readChangelog: async () => {
        throw new Error("must not be read");
      },
      readCommits: async () => {
        throw new Error("must not be read");
      },
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.problem).toContain("v1.1.0");
      expect(verdict.problem).toContain("could not read the commit");
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("repair 5: a missing file names every task in one message", () => {
  const verdict = checkReleaseChanges(
    facts({
      changesRead: { ok: false, missing: true },
      commitsRead: commitsOf([
        ["b".repeat(40), "fix(OTSK-760): fix the thing"],
        ["c".repeat(40), "fix(OTSK-769): fix another thing"],
      ]),
    }),
  );
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.problem).toContain("these tasks are missing");
    expect(verdict.problem).toContain('{"task":"OTSK-760","line":""}');
    expect(verdict.problem).toContain('{"task":"OTSK-769","line":""}');
    expect(verdict.problem).toContain("fix(OTSK-760): fix the thing");
    expect(verdict.problem).toContain("fix(OTSK-769): fix another thing");
  }
});

test("O1: a merge commit does not hide the tasks of the branch it brings in", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-mergetasks-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.2"]);
    git(work, ["branch", "dev"]);
    git(work, ["checkout", "--quiet", "dev"]);
    await commitFiles(work, "feat(OTSK-20): add twenty", {
      "src/twenty.ts": "export const t = 20;\n",
    });
    await commitFiles(work, "feat(OTSK-21): add twenty-one", {
      "src/twentyone.ts": "export const t = 21;\n",
    });
    git(work, ["checkout", "--quiet", "-b", "fix/OTSK-10-x", "v1.0.2"]);
    await commitFiles(work, "fix(OTSK-10): fix the main line", {
      "src/main.ts": "export const m = 1;\n",
    });
    git(work, [
      "merge",
      "--quiet",
      "--no-ff",
      "dev",
      "-m",
      "Merge dev into fix/OTSK-10-x",
    ]);
    await commitFiles(work, "list only OTSK-10", {
      "CHANGELOG.md": CHANGELOG_RELEASE,
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-10", line: "The thing is fixed" },
      ]),
    });
    const head = git(work, ["rev-parse", "HEAD"]);
    const hidden = await requireReleaseChanges({
      version: VERSION,
      commit: head,
      cwd: work,
    });
    expect(hidden.ok).toBe(false);
    if (!hidden.ok) {
      expect(hidden.problem).toContain("OTSK-20");
      expect(hidden.problem).toContain("OTSK-21");
      expect(hidden.problem).toContain("these tasks are missing");
    }

    const repaired = await commitFiles(work, "list the brought-in tasks", {
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-10", line: "The thing is fixed" },
        { task: "OTSK-20", notForUsers: "merged via dev" },
        { task: "OTSK-21", notForUsers: "merged via dev" },
      ]),
    });
    const done = await requireReleaseChanges({
      version: VERSION,
      commit: repaired,
      cwd: work,
    });
    expect(done.ok).toBe(true);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("O2: a shallow clone refuses before anything is read", async () => {
  const origin = await mkdtemp(join(tmpdir(), "otsk770-shallow-origin-"));
  const clone = await mkdtemp(join(tmpdir(), "otsk770-shallow-clone-"));
  try {
    await initRepo(origin);
    await commitFiles(origin, "fix(OTSK-760): fix the thing", {
      "package.json": manifest(VERSION),
      "CHANGELOG.md": CHANGELOG_RELEASE,
      "src/a.ts": "export const a = 2;\n",
    });
    git(clone, ["clone", "--quiet", "--depth=1", `file://${origin}`, clone]);
    const head = git(clone, ["rev-parse", "HEAD"]);
    const verdict = await requireReleaseChanges({
      version: VERSION,
      commit: head,
      cwd: clone,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.problem).toContain("shallow clone");
  } finally {
    await rm(origin, { recursive: true, force: true });
    await rm(clone, { recursive: true, force: true });
  }
});

test("O3: a wrapped changelog entry is joined across its line breaks before comparing", () => {
  const changelog = [
    "# Changelog",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "- The thing is fixed now. It also",
    "  handles the wrapped part.",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const whole = checkReleaseChanges(
    facts({
      changelogRead: readOf(changelog),
      changesRead: fileOf({
        version: VERSION,
        changes: [
          {
            task: "OTSK-760",
            line: "The thing is fixed now. It also handles the wrapped part.",
          },
        ],
      }),
    }),
  );
  expect(whole.ok).toBe(true);
  const part = checkReleaseChanges(
    facts({
      changelogRead: readOf(changelog),
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "handles the wrapped part" }],
      }),
    }),
  );
  expect(part.ok).toBe(true);
});

test("O4: a subheading is not a note -- a line that only matches a heading does not stand", () => {
  const changelog = [
    "# Changelog",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "### Changed (breaking)",
    "",
    "- The thing is fixed now.",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const verdict = checkReleaseChanges(
    facts({
      changelogRead: readOf(changelog),
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "Changed (breaking)" }],
      }),
    }),
  );
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) expect(verdict.problem).toContain("Changed (breaking)");
});

test("O6: two commits entries for one commit refuse, the second is not silently dropped", () => {
  const verdict = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "The thing is fixed" }],
        commits: [
          { commit: "abcdef1234", task: "OTSK-760" },
          { commit: "abcdef1234", notForUsers: "dup" },
        ],
      }),
    }),
  );
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) expect(verdict.problem).toContain("repeats commit");
});

test("O6: two commits entries whose values are prefixes of each other refuse, naming both", () => {
  for (const commits of [
    [
      { commit: "abcdef1234", task: "OTSK-760" },
      { commit: "abcdef1", notForUsers: "prefix" },
    ],
    [
      { commit: "abcdef1", task: "OTSK-760" },
      { commit: "abcdef1234", notForUsers: "prefix" },
    ],
  ]) {
    const verdict = checkReleaseChanges(
      facts({
        changesRead: fileOf({
          version: VERSION,
          changes: [{ task: "OTSK-760", line: "The thing is fixed" }],
          commits,
        }),
      }),
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.problem).toContain('"abcdef1234"');
      expect(verdict.problem).toContain('"abcdef1"');
    }
  }
});

test("O6: two commits entries with different beginnings both pass", () => {
  const verdict = checkReleaseChanges(
    facts({
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "The thing is fixed" }],
        commits: [
          { commit: "abcdef1234", task: "OTSK-760" },
          { commit: "abcdef2234", notForUsers: "no user change" },
        ],
      }),
    }),
  );
  expect(verdict.ok).toBe(true);
});

// --- OTSK-770 review, second round ---

test("point 1: a list committed after the refused tag no longer blocks every later release", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-aftertag-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.2"]);
    await commitFiles(work, "feat(OTSK-20): add twenty", {
      "src/twenty.ts": "export const t = 20;\n",
    });
    const tagged = await commitFiles(work, "release 1.1.0 without a list", {
      "package.json": manifest("1.1.0"),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n- Some notes.\n\n## 1.0.2\n\nOld.\n",
    });
    git(work, ["tag", "v1.1.0"]);
    // Someone follows the refusal's message and commits the list for 1.1.0
    // -- at a commit AFTER the tag, so the tag's own commit still has no
    // list and the file exists only on disk for the tag's commit.
    await commitFiles(work, "add the 1.1.0 list after the tag", {
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-20", notForUsers: "internal" },
      ]),
    });
    const head = await commitFiles(work, "release 1.1.1", {
      "package.json": manifest("1.1.1"),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.1.1 - 2026-12-29\n\n- A later note.\n\n## 1.1.0 - 2026-12-29\n\n- Some notes.\n\n## 1.0.2\n\nOld.\n",
      "changes/1.1.1.json": changesFile(
        [{ task: "OTSK-20", notForUsers: "internal" }],
        undefined,
        "1.1.1",
      ),
    });
    // v1.1.0's own commit has no list, so the walk passes it over ("no
    // list") and the range starts at v1.0.2; the 1.1.1 list covers the
    // tasks since then. Before the repair the presence check read the
    // error message and refused for ever.
    const verdict = await requireReleaseChanges({
      version: "1.1.1",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.previous?.tag).toBe("v1.0.2");

    const cli = runGate(work);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain("changes/1.1.1.json");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("point 2: a tag whose notes still stand under Unreleased is passed over, and the task is asked for again", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-wrongstart-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.2"]);
    await commitFiles(work, "feat(OTSK-20): add twenty", {
      "src/twenty.ts": "export const t = 20;\n",
    });
    // 1.1.0 with a good list, but its notes stand under ## Unreleased: the
    // heading check refuses its own commit (the 0.14.1 fault), so the tag
    // must not start the range.
    const tagged = await commitFiles(work, "release 1.1.0", {
      "package.json": manifest("1.1.0"),
      "CHANGELOG.md":
        "# Changelog\n\n## Unreleased\n\n- Some notes.\n\n## 1.0.2\n\nOld.\n",
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-20", notForUsers: "internal" },
      ]),
    });
    git(work, ["tag", "v1.1.0"]);
    const head = await commitFiles(work, "release 1.1.1 without a list", {
      "package.json": manifest("1.1.1"),
    });
    const verdict = await requireReleaseChanges({
      version: "1.1.1",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.previous?.tag).toBe("v1.0.2");
      expect(verdict.problem).toContain('{"task":"OTSK-20","line":""}');
      expect(verdict.problem).toContain("v1.1.0 (no heading)");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("point 2: a failed read of an earlier tag's commits, list or changelog refuses and names the tag", async () => {
  const cwd = await realRepoCwd();
  try {
    const reads = {
      version: "1.1.2",
      commit: COMMIT,
      cwd,
      readTags: async () => ({
        ok: true as const,
        tags: ["v1.1.1", "v1.1.0", "v1.0.2"],
      }),
      readTagCommit: async () => ({
        ok: true as const,
        commit: "b".repeat(40),
      }),
      readChanges: async (version: string) => ({
        ok: true as const,
        text: changesFile(
          [{ task: "OTSK-20", notForUsers: "internal" }],
          undefined,
          version,
        ),
      }),
      readChangelog: async () => ({
        ok: true as const,
        text: CHANGELOG_RELEASE,
      }),
      readCommits: async () => ({ ok: true as const, commits: [] }),
    };
    const commitsFail = await requireReleaseChanges({
      ...reads,
      readCommits: async () => ({ ok: false, error: "fatal: bad revision" }),
    });
    expect(commitsFail.ok).toBe(false);
    if (!commitsFail.ok) {
      expect(commitsFail.problem).toContain("v1.1.0");
      expect(commitsFail.problem).toContain("could not list the commits");
    }

    const listFail = await requireReleaseChanges({
      ...reads,
      readChanges: async () => ({ ok: false, error: "fatal: bad object" }),
    });
    expect(listFail.ok).toBe(false);
    if (!listFail.ok) {
      expect(listFail.problem).toContain("v1.1.0");
      expect(listFail.problem).toContain("changes list");
    }

    const changelogFail = await requireReleaseChanges({
      ...reads,
      readChangelog: async () => ({ ok: false, error: "fatal: bad object" }),
    });
    expect(changelogFail.ok).toBe(false);
    if (!changelogFail.ok) {
      expect(changelogFail.problem).toContain("v1.1.0");
      expect(changelogFail.problem).toContain("CHANGELOG.md");
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("point 2: the walk reads each tag once -- eight refused tags cost six times one tag more than two", async () => {
  const cwd = await realRepoCwd();
  try {
    const run = async (count: number) => {
      let calls = 0;
      const tags = [
        "v1.0.2",
        ...Array.from({ length: count }, (_, i) => `v1.0.${i + 3}`),
      ];
      await requireReleaseChanges({
        version: `1.0.${count + 3}`,
        commit: COMMIT,
        cwd,
        readTags: async () => {
          calls += 1;
          return { ok: true as const, tags };
        },
        readTagCommit: async () => {
          calls += 1;
          return { ok: true as const, commit: "a".repeat(40) };
        },
        readCommits: async () => {
          calls += 1;
          return { ok: true as const, commits: [] };
        },
        readChanges: async (version: string) => {
          calls += 1;
          return {
            ok: true as const,
            text: changesFile([], undefined, version),
          };
        },
        readChangelog: async () => {
          calls += 1;
          return { ok: true as const, text: CHANGELOG_RELEASE };
        },
      });
      return calls;
    };
    const two = await run(2);
    const eight = await run(8);
    // Four reads per walked tag (commit, commits, list, changelog), plus
    // the same four for the release's own commit and one for the tags:
    // the growth is a fixed number of calls per tag, never a doubling.
    expect(eight - two).toBe(6 * 4);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("point 3: a merge does not ask for the tasks of the start tag, and the merge is listed once", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-mergestart-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.2"]);
    git(work, ["branch", "dev"]);
    // dev does its own src work while the side branches off.
    git(work, ["checkout", "--quiet", "dev"]);
    await commitFiles(work, "feat(OTSK-30): dev work", {
      "src/dev.ts": "export const d = 30;\n",
    });
    // v1.0.3 is tagged on the side branch, naming OTSK-50 in its commit;
    // the side moves on after the tag.
    git(work, ["checkout", "--quiet", "-b", "side", "v1.0.2"]);
    await commitFiles(work, "feat(OTSK-50): add fifty", {
      "src/fifty.ts": "export const f = 50;\n",
      "package.json": manifest("1.0.3"),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.0.3 - 2026-12-29\n\n- Fifty.\n\n## 1.0.2\n\nOld.\n",
      "changes/1.0.3.json": changesFile(
        [{ task: "OTSK-50", notForUsers: "internal" }],
        undefined,
        "1.0.3",
      ),
    });
    git(work, ["tag", "v1.0.3"]);
    await commitFiles(work, "feat(OTSK-51): add fifty-one", {
      "src/fiftyone.ts": "export const f = 51;\n",
    });
    git(work, ["checkout", "--quiet", "dev"]);
    git(work, ["merge", "--quiet", "--no-ff", "side", "-m", "Merge side"]);
    const merged = git(work, ["rev-parse", "HEAD"]);
    // The inner range of the merge must leave out the start tag -- whose
    // task OTSK-50 was released already -- and the merge itself; before the
    // repair the merge was listed twice and OTSK-50 was demanded.
    const head = await commitFiles(work, "release 1.1.0", {
      "package.json": manifest("1.1.0"),
      "CHANGELOG.md":
        "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n- A later note.\n\n## 1.0.3 - 2026-12-29\n\n- Fifty.\n\n## 1.0.2\n\nOld.\n",
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-30", notForUsers: "internal" },
        { task: "OTSK-51", notForUsers: "merged via side" },
      ]),
    });
    const read = await readReleaseCommits("v1.0.3", head, { cwd: work });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.commits.filter((row) => row.hash === merged).length).toBe(1);
      expect(read.commits.map((row) => row.subject)).not.toContain(
        "feat(OTSK-50): add fifty",
      );
      expect(read.commits.map((row) => row.subject)).toContain(
        "feat(OTSK-51): add fifty-one",
      );
    }
    const verdict = await requireReleaseChanges({
      version: "1.1.0",
      commit: head,
      cwd: work,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.warnings).toEqual([]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("point 4: a fence mark inside a comment opens no fence -- a commented heading stays hidden", () => {
  const changelog = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "<!--",
    "```",
    "-->",
    "",
    "<!--",
    "## 1.1.0 - 2026-12-29",
    "",
    "- A hidden note stands here.",
    "-->",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  expect(changelogSection(changelog, VERSION)).toBeNull();
  expect(changelogVersionHeadings(changelog, VERSION)).toEqual([]);
  const heading = checkChangelogHeading({
    version: VERSION,
    commit: COMMIT,
    changelogRead: readOf(changelog),
  });
  expect(heading.ok).toBe(false);
  const verdict = checkReleaseChanges(
    facts({ changelogRead: readOf(changelog) }),
  );
  expect(verdict.ok).toBe(false);
  if (!verdict.ok)
    expect(verdict.problem).toContain('no non-empty "## 1.1.0" section');
});

test("point 4: a line that stands only in a comment behind text does not stand", () => {
  const changelog = [
    "# Changelog",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "- Else. <!-- The hidden text stands here -->",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const verdict = checkReleaseChanges(
    facts({
      changelogRead: readOf(changelog),
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-760", line: "The hidden text stands here" }],
      }),
    }),
  );
  expect(verdict.ok).toBe(false);
  if (!verdict.ok)
    expect(verdict.problem).toContain("The hidden text stands here");
});

test("point 5: text behind the closing --> stays in the section, and cannot become a heading", () => {
  const changelog = [
    "# Changelog",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "<!-- x --> The real text stands here.",
    "",
    "- The thing is fixed now.",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const section = changelogSection(changelog, VERSION);
  expect(section?.body).toContain("The real text stands here.");
  const verdict = checkReleaseChanges(
    facts({
      changelogRead: readOf(changelog),
      changesRead: fileOf({
        version: VERSION,
        changes: [
          { task: "OTSK-760", line: "The real text stands here." },
          { task: "OTSK-760", line: "The thing is fixed" },
        ],
      }),
    }),
  );
  expect(verdict.ok).toBe(true);

  // A heading behind a comment is kept as text, with a space in front, so
  // it never reads as a section boundary.
  expect(
    changelogVersionHeadings(
      "# Changelog\n\n<!-- x --> ## 1.1.0 - hijack\n\n## 1.0.2\n\nOld.\n",
      VERSION,
    ),
  ).toEqual([]);
});

test("O1: a tab in a subject keeps the whole subject, and an empty subject does not shift the parents", async () => {
  const read = await readReleaseCommits("v1.0.0", COMMIT, {
    cwd: "/repo",
    execFile: async () => ({
      stdout:
        `${"b".repeat(40)}\t${"c".repeat(40)}\tfeat(OTSK-20): one\tand OTSK-21\n` +
        `${"d".repeat(40)}\t${"e".repeat(40)}\t\n`,
    }),
  });
  expect(read.ok).toBe(true);
  if (read.ok) {
    expect(read.commits[0]?.subject).toBe("feat(OTSK-20): one\tand OTSK-21");
    expect(read.commits[1]?.subject).toBe("");
  }
  // The whole subject is read, so both tasks are asked for.
  const verdict = checkReleaseChanges(
    facts({
      commitsRead: commitsOf([
        ["b".repeat(40), "feat(OTSK-20): one\tand OTSK-21"],
      ]),
      changesRead: fileOf({
        version: VERSION,
        changes: [{ task: "OTSK-20", notForUsers: "internal" }],
      }),
    }),
  );
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.problem).toContain("OTSK-21");
    expect(verdict.problem).toContain("OTSK-20");
  }
});

test("O2: a checkout whose shallowness cannot be read refuses before anything else", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otsk770-norepo-"));
  try {
    let tagsRead = false;
    const verdict = await requireReleaseChanges({
      version: VERSION,
      commit: COMMIT,
      cwd: dir,
      readTags: async () => {
        tagsRead = true;
        return { ok: true as const, tags: ["v1.0.0"] };
      },
    });
    expect(tagsRead).toBe(false);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok)
      expect(verdict.problem).toContain("could not check whether the checkout");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("O3: a merge whose subject names no task needs a commits entry only when nothing it brings in names a task", async () => {
  const work = await mkdtemp(join(tmpdir(), "otsk770-mergecovered-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
      "npm/tasks-linux-x64/package.json": npmManifest,
    });
    git(work, ["tag", "v1.0.2"]);
    git(work, ["branch", "dev"]);
    git(work, ["checkout", "--quiet", "dev"]);
    await commitFiles(work, "feat(OTSK-20): add twenty", {
      "src/twenty.ts": "export const t = 20;\n",
    });
    git(work, ["checkout", "--quiet", "-b", "release", "v1.0.2"]);
    await commitFiles(work, "prepare the release", {
      "CHANGELOG.md": CHANGELOG_RELEASE,
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-20", notForUsers: "merged" },
      ]),
    });
    git(work, ["merge", "--quiet", "--no-ff", "dev", "-m", "Merge dev"]);
    const merged = git(work, ["rev-parse", "HEAD"]);
    // The merge's own subject names no task, but the commit it brings in
    // names OTSK-20, so the merge itself needs no commits entry.
    const verdict = await requireReleaseChanges({
      version: VERSION,
      commit: merged,
      cwd: work,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.warnings).toEqual([]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

// --- comparison against a slow, simple reference ---

/** A small deterministic generator of changelog pieces. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  "# Changelog",
  "## 1.1.0 - 2026-12-29",
  "## 1.0.2",
  "## Unreleased",
  "- A note stands here.",
  "- Another note.",
  "<!--",
  "-->",
  "<!-- x --> text behind",
  "```",
  "```html",
  "~~~",
  "### Changed (breaking)",
  "",
  "  ",
];

/**
 * The slow, simple reference for one line, written independently of the
 * one-pass machine: every query re-walks the whole document from the top,
 * so it cannot share a state bug with the implementation. Returns what of
 * the line is visible, and whether it sits inside a fence.
 */
function referenceRow(
  lines: string[],
  target: number,
): { text: string; fenced: boolean } {
  let state = "text";
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i <= target; i++) {
    const line = lines[i];
    if (state === "fence") {
      if (i === target) return { text: line, fenced: true };
      if (new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`).test(line))
        state = "text";
      continue;
    }
    if (state === "comment") {
      const end = line.indexOf("-->");
      if (end === -1) {
        if (i === target) return { text: "", fenced: false };
        continue;
      }
      const after = line.slice(end + 3);
      if (/^ {0,3}<!--/.test(after)) {
        if (i === target) return { text: "", fenced: false };
        continue;
      }
      if (i === target)
        return { text: after === "" ? "" : ` ${after}`, fenced: false };
      state = "text";
      continue;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      if (i === target) return { text: line, fenced: true };
      state = "fence";
      fenceChar = fence[1][0];
      fenceLen = fence[1].length;
      continue;
    }
    if (/^ {0,3}<!--/.test(line)) {
      const end = line.indexOf("-->");
      if (end === -1) {
        if (i === target) return { text: "", fenced: false };
        state = "comment";
        continue;
      }
      const after = line.slice(end + 3);
      if (/^ {0,3}<!--/.test(after)) {
        if (i === target) return { text: "", fenced: false };
        state = "comment";
        continue;
      }
      if (i === target)
        return { text: after === "" ? "" : ` ${after}`, fenced: false };
      state = "text";
      continue;
    }
    if (i === target) return { text: line, fenced: false };
  }
  return { text: lines[target] ?? "", fenced: false };
}

const referenceHeading = (version: string) =>
  new RegExp(
    `^## \\[?${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]?(?:\\s.*)?$`,
  );

function referenceSection(
  changelog: string,
  version: string,
): { heading: string; body: string } | null {
  const lines = changelog.replace(/\r\n/g, "\n").split("\n");
  const rows = lines.map((_, i) => referenceRow(lines, i));
  const heading = referenceHeading(version);
  const start = rows.findIndex((row) => !row.fenced && heading.test(row.text));
  if (start === -1) return null;
  let end = rows.length;
  for (let i = start + 1; i < rows.length; i++)
    if (!rows[i].fenced && rows[i].text.startsWith("## ")) {
      end = i;
      break;
    }
  const body = rows
    .slice(start + 1, end)
    .map((row) => row.text)
    .join("\n")
    .trim();
  return body === "" ? null : { heading: rows[start].text, body };
}

function referenceHeadings(changelog: string, version: string): string[] {
  const lines = changelog.replace(/\r\n/g, "\n").split("\n");
  const heading = referenceHeading(version);
  return lines
    .map((_, i) => referenceRow(lines, i))
    .filter((row) => !row.fenced && heading.test(row.text))
    .map((row) => row.text.trim());
}

function referenceHasNotes(body: string): boolean {
  return body
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .split("\n")
    .some((line) => {
      const text = line.trim();
      if (text === "" || /^#{2,6}\s/.test(text)) return false;
      if (/^[-*+]$/.test(text)) return false;
      if (/^([-*_])\1{2,}$/.test(text)) return false;
      if (text === "_Nothing yet._") return false;
      return true;
    });
}

test("comparison: 2,000 generated changelogs read no heading or note inside a comment or a code block", () => {
  const random = mulberry32(0x0770);
  for (let n = 0; n < 2000; n++) {
    const count = 3 + Math.floor(random() * 6);
    const parts: string[] = [];
    for (let i = 0; i < count; i++)
      parts.push(PIECES[Math.floor(random() * PIECES.length)]);
    const changelog = parts.join("\n");
    for (const version of ["1.1.0", "1.0.2", "Unreleased"]) {
      const reference = referenceSection(changelog, version);
      const read = changelogSection(changelog, version);
      expect(read?.heading ?? null, `#${n} ${version}`).toBe(
        reference?.heading ?? null,
      );
      expect(read?.body ?? null, `#${n} ${version}`).toBe(
        reference?.body ?? null,
      );
    }
    const reference = referenceSection(changelog, "1.1.0");
    expect(changelogVersionHeadings(changelog, "1.1.0"), `#${n}`).toEqual(
      referenceHeadings(changelog, "1.1.0"),
    );
    const body = reference?.body ?? "";
    expect(hasNotes(body), `#${n}`).toBe(referenceHasNotes(body));
  }
});

test("nothing else changes: this repository's CHANGELOG reads the same with and without the comment helper", () => {
  const real = readFileSync(join(repo, "CHANGELOG.md"), "utf8");
  const versions = [...real.matchAll(/^## (\d+\.\d+\.\d+)/gm)].map((m) => m[1]);
  // The file carries 19 version headings today plus "## Unreleased": 20
  // sections read in all, and the bound fails the test if the control ever
  // runs on a handful of sections instead of the whole changelog.
  const sectionsRead = [...versions, "Unreleased"];
  expect(sectionsRead.length).toBeGreaterThanOrEqual(20);

  // The helper itself blanks nothing in the real file: it holds no comment
  // block, so every reading with the helper is the reading without it.
  const lines = real.replace(/\r\n/g, "\n").split("\n");
  expect(blankCommentLines(lines)).toEqual(lines);

  const escapeRegExp = (text: string) =>
    text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The pre-repair readers, kept here as the control: no comment blanking.
  const legacySection = (changelog: string, version: string) => {
    const heading = new RegExp(
      `^## \\[?${escapeRegExp(version)}\\]?(?:\\s.*)?$`,
    );
    const legacyLines = changelog.replace(/\r\n/g, "\n").split("\n");
    const start = legacyLines.findIndex((line) => heading.test(line));
    if (start === -1) return null;
    let end = legacyLines.length;
    for (let i = start + 1; i < legacyLines.length; i++)
      if (legacyLines[i].startsWith("## ")) {
        end = i;
        break;
      }
    const body = legacyLines
      .slice(start + 1, end)
      .join("\n")
      .trim();
    return body === "" ? null : { heading: legacyLines[start], body };
  };
  const legacyHasNotes = (body: string) =>
    body
      .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
      .split("\n")
      .some((line) => {
        const text = line.trim();
        if (text === "" || /^#{2,6}\s/.test(text)) return false;
        if (/^[-*+]$/.test(text)) return false;
        if (/^([-*_])\1{2,}$/.test(text)) return false;
        if (text === "_Nothing yet._") return false;
        return true;
      });

  for (const version of sectionsRead) {
    const section = changelogSection(real, version);
    const legacy = legacySection(real, version);
    expect(section).not.toBeNull();
    expect(section?.heading ?? null).toBe(legacy?.heading ?? null);
    expect(section?.body ?? null).toBe(legacy?.body ?? null);
    expect(changelogVersionHeadings(real, version)).toEqual([
      section?.heading ?? "",
    ]);
    expect(hasNotes(section?.body ?? "")).toBe(
      legacyHasNotes(legacy?.body ?? ""),
    );
  }
});

const source = await readFile(
  join(repo, "scripts", "publish-release.mjs"),
  "utf8",
);
const gateSource = await readFile(
  join(repo, "scripts", "qualification", "release-changelog-baseline.mjs"),
  "utf8",
);

test("source order: publish-release.mjs runs the changes check after the two changelog checks and before receipt, qualification and credentials", () => {
  const changes = source.indexOf("await requireReleaseChanges({");
  expect(changes).toBeGreaterThan(-1);
  const mainStart = source.indexOf("async function main(");
  expect(changes).toBeGreaterThan(mainStart);
  expect(changes).toBeGreaterThan(
    source.indexOf("await requireReleaseChangelogBaseline("),
  );
  expect(changes).toBeGreaterThan(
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
    expect(changes).toBeLessThan(source.indexOf(later));
  const refusal = source.indexOf("if (!changes.ok)");
  expect(refusal).toBeGreaterThan(changes);
  expect(source.slice(refusal, refusal + 160)).toContain("process.exit(1)");
});

test("source order: the gate script runs the changes check after the two changelog checks", () => {
  const changes = gateSource.indexOf("await requireReleaseChanges({");
  expect(changes).toBeGreaterThan(-1);
  expect(changes).toBeGreaterThan(
    gateSource.indexOf("await requireReleaseChangelogBaseline({"),
  );
  expect(changes).toBeGreaterThan(
    gateSource.indexOf("const heading = await requireChangelogHeading({"),
  );
  const refusal = gateSource.indexOf("if (!changes.ok)");
  expect(refusal).toBeGreaterThan(changes);
  expect(gateSource.slice(refusal, refusal + 140)).toContain("process.exit(1)");
});

const releaseSource = await readFile(
  join(repo, "scripts", "release-changes.mjs"),
  "utf8",
);
const bumpSource = await readFile(
  join(repo, "scripts", "check-breaking-bump.mjs"),
  "utf8",
);

async function importMutant(mutatedSource: string, name: string) {
  const file = join(
    repo,
    "scripts",
    `.otsk770-mutant-${process.pid}-${name}.mjs`,
  );
  await writeFile(file, mutatedSource);
  try {
    return (await import(
      pathToFileURL(file).href
    )) as typeof import("../scripts/release-changes.mjs");
  } finally {
    await rm(file, { force: true });
  }
}

test("mutant: taking the ls-tree presence check out reads a missing file as a read failure again", async () => {
  const needle =
    'if (listing.stdout.trim() === "") return { ok: false, missing: true };';
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(
    needle,
    "if (false) return { ok: false, missing: true };",
  );
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "lstree");
  const work = await mkdtemp(join(tmpdir(), "otsk770-mutant-lstree-"));
  try {
    await initRepo(work);
    await commitFiles(work, "fix(OTSK-760): fix the thing", {
      "package.json": manifest(VERSION),
      "CHANGELOG.md": CHANGELOG_RELEASE,
      "src/a.ts": "export const a = 2;\n",
      "changes/1.1.0.json": changesFile([
        { task: "OTSK-760", line: "The thing is fixed" },
      ]),
    });
    const head = git(work, ["rev-parse", "HEAD"]);
    const original = await readReleaseChangesFile("1.0.9", head, {
      cwd: work,
    });
    expect(original).toEqual({ ok: false, missing: true });
    const broken = await mutant.readReleaseChangesFile("1.0.9", head, {
      cwd: work,
    });
    expect(broken.ok).toBe(false);
    expect("missing" in broken).toBe(false);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("mutant: taking the missing-task refusal out makes the missing-task row flip to accepted", async () => {
  const needle = "  if (missingByTask.size > 0) {";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "  if (false) {");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "tasks");
  const row = facts({
    commitsRead: commitsOf([["b".repeat(40), "fix(OTSK-760): fix the thing"]]),
    changesRead: fileOf({
      version: VERSION,
      changes: [{ task: "OTSK-999", line: "The thing is fixed" }],
    }),
  });
  expect(checkReleaseChanges(row).ok).toBe(false);
  expect(mutant.checkReleaseChanges(row).ok).toBe(true);
});

test("mutant: taking the no-task-id refusal out makes the unnamed commit row flip to accepted", async () => {
  const needle = "  if (unresolved.length > 0) {";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "  if (false) {");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "noid");
  const row = facts({
    commitsRead: commitsOf([["b".repeat(40), "tidy up the internals"]]),
  });
  expect(checkReleaseChanges(row).ok).toBe(false);
  expect(mutant.checkReleaseChanges(row).ok).toBe(true);
});

test("mutant: taking the line-standing check out makes the misplaced line row flip to accepted", async () => {
  const needle = "if (!standing.some((candidate) => candidate.includes(text)))";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "if (false)");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "line");
  const row = facts({
    changesRead: fileOf({
      version: VERSION,
      changes: [{ task: "OTSK-760", line: "words that never stand anywhere" }],
    }),
  });
  expect(checkReleaseChanges(row).ok).toBe(false);
  expect(mutant.checkReleaseChanges(row).ok).toBe(true);
});

test("mutant: taking the task-id-in-section refusal out makes the numbered changelog row flip to accepted", async () => {
  const needle = "  if (idsInSection.length > 0)";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "  if (false)");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "idsection");
  const row = facts({
    changelogRead: readOf(
      "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n- The thing is fixed (OTSK-760).\n",
    ),
    changesRead: fileOf({
      version: VERSION,
      changes: [{ task: "OTSK-760", notForUsers: "internal" }],
    }),
  });
  expect(checkReleaseChanges(row).ok).toBe(false);
  expect(mutant.checkReleaseChanges(row).ok).toBe(true);
});

test("mutant: taking the minimum line length out makes the short line row flip to accepted", async () => {
  const needle = "    if (text.length < MIN_LINE_LENGTH) {";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "    if (false) {");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "short");
  const row = facts({
    changelogRead: readOf(
      "# Changelog\n\n## 1.1.0 - 2026-12-29\n\n- a short note here.\n",
    ),
    changesRead: fileOf({
      version: VERSION,
      changes: [{ task: "OTSK-760", line: "short" }],
    }),
  });
  expect(checkReleaseChanges(row).ok).toBe(false);
  expect(mutant.checkReleaseChanges(row).ok).toBe(true);
});

test("mutant: taking the rule-line rule out of hasNotes makes the rules-only row count as notes", async () => {
  const needle = "    if (/^([-*_])\\1{2,}$/.test(text)) return false;";
  expect(bumpSource.split(needle).length - 1).toBe(1);
  const mutatedSource = bumpSource.replace(
    needle,
    "    if (false) return false;",
  );
  expect(mutatedSource).not.toBe(bumpSource);
  const file = join(repo, "scripts", `.otsk770-mutant-${process.pid}-bump.mjs`);
  await writeFile(file, mutatedSource);
  try {
    const mutant = (await import(pathToFileURL(file).href)) as {
      hasNotes: typeof hasNotes;
    };
    expect(hasNotes("---")).toBe(false);
    expect(mutant.hasNotes("---")).toBe(true);
  } finally {
    await rm(file, { force: true });
  }
});

async function importBumpMutant(mutatedSource: string, name: string) {
  const file = join(
    repo,
    "scripts",
    `.otsk770-mutant-${process.pid}-${name}.mjs`,
  );
  await writeFile(file, mutatedSource);
  try {
    return (await import(pathToFileURL(file).href)) as {
      breakingBumpProblems: typeof breakingBumpProblems;
      hasNotes: typeof hasNotes;
    };
  } finally {
    await rm(file, { force: true });
  }
}

test("mutant: taking the comment blanking out of sections makes the commented heading hijack the version again", async () => {
  const needle = 'const lines = blankCommentLines(text.split("\\n"));';
  expect(bumpSource.split(needle).length - 1).toBe(1);
  const mutatedSource = bumpSource.replace(
    needle,
    'const lines = text.split("\\n");',
  );
  expect(mutatedSource).not.toBe(bumpSource);
  const mutant = await importBumpMutant(mutatedSource, "sections");
  const commented = [
    "# Changelog",
    "",
    "<!--",
    "## 1.1.0 - old",
    "- hidden",
    "-->",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "- real note",
  ].join("\n");
  expect(breakingBumpProblems(commented, VERSION).source).toBe(
    "## 1.1.0 - 2026-12-29",
  );
  expect(mutant.breakingBumpProblems(commented, VERSION).source).toBe(
    "## 1.1.0 - old",
  );
});

test("mutant: keeping raw bodies in sections makes a commented breaking heading count for the section above it", async () => {
  const needle = 'body: lines.slice(start, end).join("\\n"),';
  expect(bumpSource.split(needle).length - 1).toBe(1);
  const mutatedSource = bumpSource.replace(
    needle,
    'body: text.split("\\n").slice(start, end).join("\\n"),',
  );
  expect(mutatedSource).not.toBe(bumpSource);
  const mutant = await importBumpMutant(mutatedSource, "sections3");
  const changelog = [
    "# Changelog",
    "",
    "## 1.0.3",
    "",
    "- fix",
    "",
    "<!--",
    "## 1.1.0",
    "### Changed (breaking)",
    "-->",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  expect(breakingBumpProblems(changelog, "1.0.3")).toMatchObject({
    problems: [],
    previous: "1.0.2",
    versionSectionsRead: 2,
    breaking: false,
  });
  const mutantVerdict = mutant.breakingBumpProblems(changelog, "1.0.3");
  expect(mutantVerdict).toMatchObject({
    previous: "1.0.2",
    versionSectionsRead: 2,
    breaking: true,
  });
  expect(mutantVerdict.problems.join(" ")).toContain("patch bump");
});

const ghSource = await readFile(
  join(repo, "scripts", "github-release.mjs"),
  "utf8",
);
const commentsSource = await readFile(
  join(repo, "scripts", "changelog-comments.mjs"),
  "utf8",
);

async function importGhMutant(mutatedSource: string, name: string) {
  const file = join(
    repo,
    "scripts",
    `.otsk770-mutant-${process.pid}-gh-${name}.mjs`,
  );
  await writeFile(file, mutatedSource);
  try {
    return (await import(pathToFileURL(file).href)) as {
      changelogSection: typeof changelogSection;
      changelogVersionHeadings: typeof changelogVersionHeadings;
    };
  } finally {
    await rm(file, { force: true });
  }
}

test("mutant: taking the comment blanking out of the github-release readers makes the commented section pass as release notes again", async () => {
  const needle =
    'const { fenced, blanked } = commentAwareLines(\n    changelog.replace(/\\r\\n/g, "\\n").split("\\n"),\n  );';
  expect(ghSource.split(needle).length - 1).toBe(2);
  const mutatedSource = ghSource
    .split(needle)
    .join(
      'const { fenced, blanked } = {\n    fenced: [],\n    blanked: changelog.replace(/\\r\\n/g, "\\n").split("\\n"),\n  };',
    );
  expect(mutatedSource).not.toBe(ghSource);
  const mutant = await importGhMutant(mutatedSource, "comments");
  expect(changelogSection(COMMENT_HIDDEN, VERSION)).toBeNull();
  expect(mutant.changelogSection(COMMENT_HIDDEN, VERSION)?.body).toContain(
    "A hidden note stands here.",
  );
  expect(changelogVersionHeadings(COMMENT_HIDDEN, VERSION)).toEqual([]);
  expect(mutant.changelogVersionHeadings(COMMENT_HIDDEN, VERSION)).toEqual([
    "## 1.1.0 - 2026-12-29",
  ]);
});

test("mutant: without the line-start rule, a `<!--` in inline code hides the rest of the section again", async () => {
  const needle = "/^ {0,3}<!--/";
  expect(commentsSource.split(needle).length - 1).toBe(1);
  const mutatedSource = commentsSource.replace(needle, "/<!--/");
  expect(mutatedSource).not.toBe(commentsSource);
  const file = join(
    repo,
    "scripts",
    `.otsk770-mutant-${process.pid}-comments.mjs`,
  );
  await writeFile(file, mutatedSource);
  try {
    const mutant = (await import(pathToFileURL(file).href)) as {
      blankCommentLines: typeof blankCommentLines;
    };
    const lines = ["- The marker `<!--` is now kept."];
    expect(blankCommentLines(lines)).toEqual(lines);
    // The mutant's rule hides everything from the marker to the end, which
    // is what emptied the release section the review found.
    expect(mutant.blankCommentLines(lines)).toEqual([""]);
  } finally {
    await rm(file, { force: true });
  }
});

test("mutant: taking the baseline walk out makes the refused tag start the range again", async () => {
  const needle =
    "if (compareReleaseVersions(earlier[i].version, PRE_LIST_VERSION) <= 0) {";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "if (true) {");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "walk");
  const cwd = await realRepoCwd();
  try {
    const reads: Parameters<typeof requireReleaseChanges>[0] = {
      version: "1.1.1",
      commit: COMMIT,
      cwd,
      readTags: async () => ({ ok: true, tags: ["v1.1.0", "v1.0.2"] }),
      readTagCommit: async () => ({
        ok: false,
        error: "fatal: bad object",
      }),
      readChanges: async () => ({ ok: false, missing: true }),
      readChangelog: async () => ({ ok: true, text: "" }),
      readCommits: async () => ({ ok: true, commits: [] }),
    };
    const original = await requireReleaseChanges(reads);
    expect(original.ok).toBe(false);
    const walkedOut = await mutant.requireReleaseChanges(reads);
    expect(walkedOut.ok).toBe(true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("mutant: dropping the pasteable rows from the missing-task message makes it nameless again", async () => {
  const needle = 'rows.push(`  {"task":"${task}","line":""}  <- ${subject}`);';
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, 'rows.push("");');
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "nameless");
  const row = facts({
    changesRead: { ok: false, missing: true },
    commitsRead: commitsOf([["b".repeat(40), "fix(OTSK-760): fix the thing"]]),
  });
  const original = checkReleaseChanges(row);
  expect(original.ok).toBe(false);
  if (!original.ok)
    expect(original.problem).toContain('{"task":"OTSK-760","line":""}');
  const nameless = mutant.checkReleaseChanges(row);
  expect(nameless.ok).toBe(false);
  if (!nameless.ok)
    expect(nameless.problem).not.toContain('{"task":"OTSK-760","line":""}');
});

test("mutant: without the merge expansion the branch's tasks are hidden again", async () => {
  const needle = "if (row.parents.length < 2) {";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "if (true) {");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "mergexpand");
  const work = await mkdtemp(join(tmpdir(), "otsk770-mutant-merge-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
    });
    git(work, ["tag", "v1.0.2"]);
    git(work, ["branch", "dev"]);
    git(work, ["checkout", "--quiet", "dev"]);
    await commitFiles(work, "feat(OTSK-20): add twenty", {
      "src/twenty.ts": "export const t = 20;\n",
    });
    git(work, ["checkout", "--quiet", "-b", "fix/OTSK-10-x", "v1.0.2"]);
    await commitFiles(work, "fix(OTSK-10): fix the main line", {
      "src/main.ts": "export const m = 1;\n",
    });
    git(work, [
      "merge",
      "--quiet",
      "--no-ff",
      "dev",
      "-m",
      "Merge dev into fix/OTSK-10-x",
    ]);
    const head = git(work, ["rev-parse", "HEAD"]);
    const real = await readReleaseCommits("v1.0.2", head, { cwd: work });
    expect(real.ok).toBe(true);
    if (real.ok)
      expect(real.commits.map((row) => row.subject)).toContain(
        "feat(OTSK-20): add twenty",
      );
    const hidden = await mutant.readReleaseCommits("v1.0.2", head, {
      cwd: work,
    });
    expect(hidden.ok).toBe(true);
    if (hidden.ok)
      expect(hidden.commits.map((row) => row.subject)).not.toContain(
        "feat(OTSK-20): add twenty",
      );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("mutant: taking the shallow refusal out lets a shallow clone through", async () => {
  const needle = "if (shallow.shallow)";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "if (false)");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "shallow");
  const origin = await mkdtemp(join(tmpdir(), "otsk770-mutant-origin-"));
  const clone = await mkdtemp(join(tmpdir(), "otsk770-mutant-clone-"));
  try {
    await initRepo(origin);
    await commitFiles(origin, "fix(OTSK-760): fix the thing", {
      "package.json": manifest(VERSION),
      "CHANGELOG.md": CHANGELOG_RELEASE,
      "src/a.ts": "export const a = 2;\n",
    });
    git(clone, ["clone", "--quiet", "--depth=1", `file://${origin}`, clone]);
    const head = git(clone, ["rev-parse", "HEAD"]);
    const original = await requireReleaseChanges({
      version: VERSION,
      commit: head,
      cwd: clone,
    });
    expect(original.ok).toBe(false);
    if (!original.ok) expect(original.problem).toContain("shallow clone");
    const unguarded = await mutant.requireReleaseChanges({
      version: VERSION,
      commit: head,
      cwd: clone,
    });
    expect(unguarded.ok).toBe(false);
    if (!unguarded.ok) expect(unguarded.problem).not.toContain("shallow clone");
  } finally {
    await rm(origin, { recursive: true, force: true });
    await rm(clone, { recursive: true, force: true });
  }
});

async function importCommentsMutant(mutatedSource: string, name: string) {
  const file = join(
    repo,
    "scripts",
    `.otsk770-mutant-${process.pid}-comments-${name}.mjs`,
  );
  await writeFile(file, mutatedSource);
  try {
    return (await import(pathToFileURL(file).href)) as {
      blankCommentLines: typeof blankCommentLines;
    };
  } finally {
    await rm(file, { force: true });
  }
}

test("mutant: fence marks detected inside comments again make the hidden heading hijack the release", async () => {
  const needle =
    'if (state === "comment") {\n      const remainder = commentRemainder(line);';
  expect(commentsSource.split(needle).length - 1).toBe(1);
  const mutatedSource = commentsSource.replace(
    needle,
    'if (state === "comment") {\n      const openingInComment = FENCE_OPEN.exec(line);\n      if (openingInComment) {\n        state = "fence";\n        fenceChar = openingInComment[1][0];\n        fenceLength = openingInComment[1].length;\n        i += 1;\n        continue;\n      }\n      const remainder = commentRemainder(line);',
  );
  expect(mutatedSource).not.toBe(commentsSource);
  const mutant = await importCommentsMutant(mutatedSource, "fenceincomment");
  const lines = [
    "<!--",
    "```",
    "-->",
    "<!--",
    "## 1.1.0 - 2026-12-29",
    "- A hidden note stands here.",
    "-->",
  ];
  expect(blankCommentLines(lines)).toEqual(["", "", "", "", "", "", ""]);
  expect(mutant.blankCommentLines(lines)[4]).toBe("## 1.1.0 - 2026-12-29");
});

test("mutant: blanking the text behind --> again drops the public text from the section", async () => {
  const needle = 'blanked[i] = remainder === "" ? "" : ` ${remainder}`;';
  expect(commentsSource.split(needle).length - 1).toBe(1);
  const mutatedSource = commentsSource.replace(needle, 'blanked[i] = "";');
  expect(mutatedSource).not.toBe(commentsSource);
  const mutant = await importCommentsMutant(mutatedSource, "textbehind");
  const line = ["<!-- x --> The real text stands here."];
  expect(blankCommentLines(line)[0]).toContain("The real text stands here.");
  expect(mutant.blankCommentLines(line)[0]).toBe("");
});

test("mutant: keeping closed comments in the comparison makes the hidden line stand again", async () => {
  const needle = "return withoutInlineComments(text)";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "return text");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "inlinecomment");
  const changelog = [
    "# Changelog",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "- Else. <!-- The hidden text stands here -->",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const row = facts({
    changelogRead: readOf(changelog),
    changesRead: fileOf({
      version: VERSION,
      changes: [{ task: "OTSK-760", line: "The hidden text stands here" }],
    }),
  });
  expect(checkReleaseChanges(row).ok).toBe(false);
  expect(mutant.checkReleaseChanges(row).ok).toBe(true);
});

test("mutant: dropping the heading check from the walk lets a tag whose notes stand under Unreleased start the range", async () => {
  const needle = "if (verdict.ok && heading.ok) start = candidate;";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(
    needle,
    "if (verdict.ok) start = candidate;",
  );
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "walkheading");
  const cwd = await realRepoCwd();
  try {
    const reads: Parameters<typeof requireReleaseChanges>[0] = {
      version: "1.1.1",
      commit: COMMIT,
      cwd,
      readTags: async () => ({ ok: true as const, tags: ["v1.1.0", "v1.0.2"] }),
      readTagCommit: async () => ({
        ok: true as const,
        commit: "b".repeat(40),
      }),
      readChanges: async (version: string) =>
        version === "1.1.1"
          ? ({ ok: false, missing: true } as const)
          : ({
              ok: true as const,
              text: changesFile(
                [{ task: "OTSK-20", notForUsers: "internal" }],
                undefined,
                version,
              ),
            } as const),
      readChangelog: async () => ({
        ok: true as const,
        text: "# Changelog\n\n## Unreleased\n\n- Some notes.\n\n## 1.0.2\n\nOld.\n",
      }),
      readCommits: async (startTag: string | null) => ({
        ok: true as const,
        commits:
          startTag === "v1.1.0"
            ? []
            : [{ hash: "c".repeat(40), subject: "feat(OTSK-20): add twenty" }],
      }),
    };
    const original = await requireReleaseChanges(reads);
    expect(original.ok).toBe(false);
    if (!original.ok) expect(original.problem).toContain("OTSK-20");
    const unguarded = await mutant.requireReleaseChanges(reads);
    expect(unguarded.ok).toBe(true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("mutant: leaving the start tag out of the merge's inner range demands its tasks again", async () => {
  const needle = "`^${previousTag}`,\n";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "mergestart");
  const work = await mkdtemp(join(tmpdir(), "otsk770-mutant-mergestart-"));
  try {
    await initRepo(work);
    await commitFiles(work, "baseline", {
      "package.json": manifest("1.0.2"),
      "CHANGELOG.md": "# Changelog\n\n## 1.0.2\n\nOld.\n",
    });
    git(work, ["tag", "v1.0.2"]);
    git(work, ["branch", "dev"]);
    git(work, ["checkout", "--quiet", "dev"]);
    await commitFiles(work, "feat(OTSK-30): dev work", {
      "src/dev.ts": "export const d = 30;\n",
    });
    git(work, ["checkout", "--quiet", "-b", "side", "v1.0.2"]);
    await commitFiles(work, "feat(OTSK-50): add fifty", {
      "src/fifty.ts": "export const f = 50;\n",
    });
    git(work, ["tag", "v1.0.3"]);
    await commitFiles(work, "feat(OTSK-51): add fifty-one", {
      "src/fiftyone.ts": "export const f = 51;\n",
    });
    git(work, ["checkout", "--quiet", "dev"]);
    git(work, ["merge", "--quiet", "--no-ff", "side", "-m", "Merge side"]);
    const head = await commitFiles(work, "release 1.1.0", {
      "package.json": manifest("1.1.0"),
    });
    const original = await readReleaseCommits("v1.0.3", head, { cwd: work });
    expect(original.ok).toBe(true);
    if (original.ok)
      expect(original.commits.map((row) => row.subject)).not.toContain(
        "feat(OTSK-50): add fifty",
      );
    const unguarded = await mutant.readReleaseCommits("v1.0.3", head, {
      cwd: work,
    });
    expect(unguarded.ok).toBe(true);
    if (unguarded.ok)
      expect(unguarded.commits.map((row) => row.subject)).toContain(
        "feat(OTSK-50): add fifty",
      );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("mutant: cutting the subject at the second separator drops the tasks behind a tab again", async () => {
  const needle =
    'parts.length > 2 ? parts.slice(2).join("\\t") : (parts[1] ?? ""),';
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(
    needle,
    'parts.length > 2 ? parts[2] : (parts[1] ?? ""),',
  );
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "tabsubject");
  const run = (read: typeof readReleaseCommits) =>
    read("v1.0.0", COMMIT, {
      cwd: "/repo",
      execFile: async () => ({
        stdout: `${"b".repeat(40)}\t${"c".repeat(40)}\tfeat(OTSK-20): one\tand OTSK-21\n`,
      }),
    });
  const original = await run(readReleaseCommits);
  expect(original.ok && original.commits[0]?.subject).toBe(
    "feat(OTSK-20): one\tand OTSK-21",
  );
  const cut = await run(mutant.readReleaseCommits);
  expect(cut.ok && cut.commits[0]?.subject).toBe("feat(OTSK-20): one");
});

test("mutant: ignoring the shallow-read failure goes on to read the tags", async () => {
  const needle = "if (!shallow.ok)";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "if (false)");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "shallowread");
  const dir = await mkdtemp(join(tmpdir(), "otsk770-mutant-norepo-"));
  try {
    let tagsRead = false;
    const reads = {
      version: VERSION,
      commit: COMMIT,
      cwd: dir,
      readTags: async () => {
        tagsRead = true;
        return { ok: true as const, tags: ["v1.0.0"] };
      },
    };
    const original = await requireReleaseChanges(reads);
    expect(tagsRead).toBe(false);
    expect(original.ok).toBe(false);
    if (!original.ok)
      expect(original.problem).toContain(
        "could not check whether the checkout",
      );
    const unguarded = await mutant.requireReleaseChanges(reads);
    expect(tagsRead).toBe(true);
    expect(unguarded.ok).toBe(false);
    if (!unguarded.ok)
      expect(unguarded.problem).not.toContain("could not check whether");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mutant: asking a covered merge for a commits entry again refuses the merge whose branch names its tasks", async () => {
  const needle = "if (commitRow.mergeCovered) continue;";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "if (false) continue;");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "mergecovered");
  const row = facts({
    commitsRead: {
      ok: true as const,
      commits: [
        { hash: "b".repeat(40), subject: "Merge dev", mergeCovered: true },
        { hash: "c".repeat(40), subject: "fix(OTSK-760): fix the thing" },
      ],
    },
  });
  expect(checkReleaseChanges(row).ok).toBe(true);
  const unguarded = mutant.checkReleaseChanges(row);
  expect(unguarded.ok).toBe(false);
  if (!unguarded.ok) expect(unguarded.problem).toContain("Merge dev");
});

test("mutant: reading the section body line by line again makes the wrapped entry unfindable", async () => {
  const needle =
    "const standing = section === null ? [] : comparableEntries(section.body);";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(
    needle,
    'const standing =\n      section === null\n        ? []\n        : section.body\n            .split("\\n")\n            .map((line) => comparable(line))\n            .filter((line) => line !== "");',
  );
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "wrapped");
  const changelog = [
    "# Changelog",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "- The thing is fixed now. It also",
    "  handles the wrapped part.",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const row = facts({
    changelogRead: readOf(changelog),
    changesRead: fileOf({
      version: VERSION,
      changes: [
        {
          task: "OTSK-760",
          line: "The thing is fixed now. It also handles the wrapped part.",
        },
      ],
    }),
  });
  expect(checkReleaseChanges(row).ok).toBe(true);
  expect(mutant.checkReleaseChanges(row).ok).toBe(false);
});

test("mutant: leaving subheadings in the comparison makes a heading-only line stand", async () => {
  const needle = 'if (trimmed === "" || /^#{2,6}\\s/.test(trimmed)) {';
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, 'if (trimmed === "") {');
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "subheading");
  const changelog = [
    "# Changelog",
    "",
    "## 1.1.0 - 2026-12-29",
    "",
    "### Changed (breaking)",
    "",
    "- The thing is fixed now.",
    "",
    "## 1.0.2",
    "",
    "Old.",
  ].join("\n");
  const row = facts({
    changelogRead: readOf(changelog),
    changesRead: fileOf({
      version: VERSION,
      changes: [{ task: "OTSK-760", line: "Changed (breaking)" }],
    }),
  });
  expect(checkReleaseChanges(row).ok).toBe(false);
  expect(mutant.checkReleaseChanges(row).ok).toBe(true);
});

test("mutant: without the duplicate-commits refusal the second entry is dropped silently again", async () => {
  const needle = "if (seenCommitValues.has(entry.commit.toLowerCase()))";
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(needle, "if (false)");
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "dupcommit");
  const row = facts({
    changesRead: fileOf({
      version: VERSION,
      changes: [{ task: "OTSK-760", line: "The thing is fixed" }],
      commits: [
        { commit: "abcdef1234", task: "OTSK-760" },
        { commit: "abcdef1234", notForUsers: "dup" },
      ],
    }),
  });
  expect(checkReleaseChanges(row).ok).toBe(false);
  expect(mutant.checkReleaseChanges(row).ok).toBe(true);
});

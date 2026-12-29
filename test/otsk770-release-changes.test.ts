import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  breakingBumpProblems,
  hasNotes,
} from "../scripts/check-breaking-bump.mjs";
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

test("refusals: a missing file with src commits, and the unreadable reads", () => {
  const missing = checkReleaseChanges(
    facts({ changesRead: { ok: false, missing: true } }),
  );
  expect(missing.ok).toBe(false);
  if (!missing.ok) {
    expect(missing.problem).toContain("changes/1.1.0.json is missing");
    expect(missing.problem).toContain("v1.0.0");
    expect(missing.problem).toContain("1 commit(s)");
  }

  // No commit touches src/: no file is needed.
  const none = checkReleaseChanges(
    facts({
      changesRead: { ok: false, missing: true },
      commitsRead: commitsOf([]),
    }),
  );
  expect(none.ok).toBe(true);
  if (!none.ok) return;
  expect(none.message).toContain("no commit touches src/");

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

test("readReleaseChangesFile asks git cat-file -e then git show, and classifies a missing path", async () => {
  const calls: string[][] = [];
  const present = await readReleaseChangesFile(VERSION, COMMIT, {
    cwd: "/repo",
    execFile: async (_file, args) => {
      calls.push([...args]);
      if (args[0] === "show")
        return { stdout: '{"version":"1.1.0","changes":[]}\n' };
      return { stdout: "" };
    },
  });
  expect(present).toEqual({
    ok: true,
    text: '{"version":"1.1.0","changes":[]}\n',
  });
  expect(calls).toEqual([
    ["cat-file", "-e", `${COMMIT}:changes/${VERSION}.json`],
    ["show", `${COMMIT}:changes/${VERSION}.json`],
  ]);

  const absent = await readReleaseChangesFile(VERSION, COMMIT, {
    execFile: async () => {
      throw Object.assign(new Error("missing"), {
        stderr:
          "fatal: path 'changes/1.1.0.json' does not exist in 'aaaa'\nmore",
      });
    },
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
  let commitsRead = false;
  const verdict = await requireReleaseChanges({
    version: VERSION,
    commit: COMMIT,
    cwd: "/repo",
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
const changesFile = (changes: unknown[], commits?: unknown[]) =>
  JSON.stringify({
    version: VERSION,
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
      expect(missing.problem).toContain("changes/1.1.0.json is missing");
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
      expect(verdict.problem).toContain("changes/1.1.0.json is missing");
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

    // A branch from the tag changes src, then merges: only the merge commit
    // is on the first-parent chain, and it names no task id.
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
      expect(verdict.problem).toContain("Merge branch 'feature'");
      expect(verdict.problem).toContain(merged.slice(0, 7));
    }

    // The way out covers the merge; OTSK-762 stays unrequired (first parent).
    const excused = await commitFiles(work, "excuse the merge", {
      "changes/1.1.0.json": changesFile(
        [{ task: "OTSK-760", line: "The thing is fixed" }],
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

test("mutant: taking the missing-file refusal out makes the missing-file row flip to accepted", async () => {
  const needle = `    return refused(
      \`\${file} is missing at \${commit} while \${commits.length} commit(s) touch(es) src/ since \${previous.tag}; add it with an entry for every task these commits name\`,
      previous,
    );`;
  expect(releaseSource.split(needle).length - 1).toBe(1);
  const mutatedSource = releaseSource.replace(
    needle,
    '    return { ok: true, problem: null, message: "missing-file check removed", previous, warnings: [] };',
  );
  expect(mutatedSource).not.toBe(releaseSource);
  const mutant = await importMutant(mutatedSource, "missing");
  const original = checkReleaseChanges(
    facts({ changesRead: { ok: false, missing: true } }),
  );
  expect(original.ok).toBe(false);
  expect(
    mutant.checkReleaseChanges(
      facts({ changesRead: { ok: false, missing: true } }),
    ).ok,
  ).toBe(true);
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
  const needle = "  if (noIdCommits.length > 0) {";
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

test("mutant: taking the commented-heading rule out of sections makes the commented heading hijack the version again", async () => {
  const needle = '    if (commented || !line.startsWith("## ")) continue;';
  expect(bumpSource.split(needle).length - 1).toBe(1);
  const mutatedSource = bumpSource.replace(
    needle,
    '    if (!line.startsWith("## ")) continue;',
  );
  expect(mutatedSource).not.toBe(bumpSource);
  const file = join(
    repo,
    "scripts",
    `.otsk770-mutant-${process.pid}-sections.mjs`,
  );
  await writeFile(file, mutatedSource);
  try {
    const mutant = (await import(pathToFileURL(file).href)) as {
      breakingBumpProblems: typeof breakingBumpProblems;
    };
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
  } finally {
    await rm(file, { force: true });
  }
});

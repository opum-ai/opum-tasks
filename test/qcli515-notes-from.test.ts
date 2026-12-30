import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type ExecFile,
  ensureGitHubRelease,
  notesCommitFrom,
} from "../scripts/github-release.mjs";
import {
  repairHint,
  writeNotesBesideRecord,
} from "../scripts/promote-release.mjs";

/**
 * QCLI-515 (opum-doc DEC-204 (3)): `promote-release.mjs --notes-from <sha>`
 * moves only where the release notes are read, and only to a descendant of the
 * tag's commit whose net range is CHANGELOG.md plus .quest/ (DEC-204 (3a)). Each
 * refusal is proved by name, and so is the accepting case, so a gate that refuses everything cannot pass.
 */

const TAG = "053d8595f2caa34b04abc451d711e62fff5314b4";
const GOOD = "ce33f6d50cd193d2673ceede40fc4e89d5549c99";

// Two reads are made: the tag...sha range, and dev...sha for reachability. The
// mock answers each by its URL, and fails on any other, so a changed address
// cannot slip through as an accepted case.
const compareReturning =
  (answer: unknown, onDev: unknown = { status: "identical" }): ExecFile =>
  async (_file, args) => {
    const url = String(args.at(-1));
    if (url === `repos/opum-ai/opum-tasks/compare/${TAG}...${GOOD}`)
      return { stdout: JSON.stringify(answer) };
    if (url === `repos/opum-ai/opum-tasks/compare/dev...${GOOD}`)
      return { stdout: JSON.stringify(onDev) };
    throw new Error(`unexpected read: ${url}`);
  };

const changed = (filename: string, extra: object = {}) => ({
  filename,
  status: "modified",
  ...extra,
});

test("accepted: a descendant whose net diff is CHANGELOG.md alone", async () => {
  const outcome = await notesCommitFrom(GOOD, TAG, {
    execFile: compareReturning({
      status: "ahead",
      files: [changed("CHANGELOG.md")],
    }),
  });
  expect(outcome).toEqual({ ok: true, commit: GOOD, tagCommit: TAG });
});

test("refused: a descendant that also touches another file names that file", async () => {
  const outcome = await notesCommitFrom(GOOD, TAG, {
    execFile: compareReturning({
      status: "ahead",
      files: [
        changed("CHANGELOG.md"),
        changed("src/application/tasks/tasks.ts"),
      ],
    }),
  });
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.detail).toContain("src/application/tasks/tasks.ts");
    expect(outcome.detail).not.toContain("CHANGELOG.md,");
  }
});

test("refused: a sha that does not descend from the tag commit, by status", async () => {
  for (const status of ["diverged", "behind", "identical"]) {
    const outcome = await notesCommitFrom(GOOD, TAG, {
      execFile: compareReturning({ status, files: [changed("CHANGELOG.md")] }),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.detail).toContain("does not descend");
      expect(outcome.detail).toContain(JSON.stringify(status));
    }
  }
});

test("accepted: a sha behind dev's tip is still part of dev's history", async () => {
  const outcome = await notesCommitFrom(GOOD, TAG, {
    execFile: compareReturning(
      { status: "ahead", files: [changed("CHANGELOG.md")] },
      { status: "behind" },
    ),
  });
  expect(outcome.ok).toBe(true);
});

test("refused: a sha that is not part of dev's history (a fork-only commit)", async () => {
  for (const status of ["ahead", "diverged"]) {
    const outcome = await notesCommitFrom(GOOD, TAG, {
      execFile: compareReturning(
        { status: "ahead", files: [changed("CHANGELOG.md")] },
        { status },
      ),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok)
      expect(outcome.detail).toContain("not part of dev's history");
  }
});

test("refused: a dev comparison that cannot be read does not default to accepted", async () => {
  const outcome = await notesCommitFrom(GOOD, TAG, {
    execFile: async (_file, args) => {
      if (String(args.at(-1)).includes("/compare/dev..."))
        throw Object.assign(new Error("boom"), {
          stderr: "gh: Not Found (HTTP 404)\n",
        });
      return {
        stdout: JSON.stringify({
          status: "ahead",
          files: [changed("CHANGELOG.md")],
        }),
      };
    },
  });
  expect(outcome.ok).toBe(false);
  if (!outcome.ok)
    expect(outcome.detail).toContain("could not be compared with dev");
});

test("refused: a rename onto CHANGELOG.md, and a CHANGELOG.md that was added", async () => {
  for (const file of [
    changed("CHANGELOG.md", { status: "renamed", previous_filename: "OLD.md" }),
    changed("CHANGELOG.md", { status: "added" }),
  ]) {
    const outcome = await notesCommitFrom(GOOD, TAG, {
      execFile: compareReturning({ status: "ahead", files: [file] }),
    });
    expect(outcome.ok).toBe(false);
  }
});

test("refused: an empty, missing or truncated file list is not trusted", async () => {
  const truncated = Array.from({ length: 300 }, () => changed("CHANGELOG.md"));
  for (const files of [[], undefined, truncated]) {
    const outcome = await notesCommitFrom(GOOD, TAG, {
      execFile: compareReturning({ status: "ahead", files }),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.detail).toContain("changed-file list");
  }
});

test("refused: anything but a full 40-hex commit, and the tag's own commit", async () => {
  const neverCalled: ExecFile = async () => {
    throw new Error("the compare must not run");
  };
  for (const sha of ["dev", "v0.14.1", "ce33f6d", GOOD.toUpperCase(), ""]) {
    const outcome = await notesCommitFrom(sha, TAG, { execFile: neverCalled });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.detail).toContain("40-hex");
  }
  const own = await notesCommitFrom(TAG, TAG, { execFile: neverCalled });
  expect(own.ok).toBe(false);
  if (!own.ok) expect(own.detail).toContain("the tag's own commit");
});

test("refused: a compare that cannot be read says so and does not default", async () => {
  const outcome = await notesCommitFrom(GOOD, TAG, {
    execFile: async () => {
      throw Object.assign(new Error("boom"), {
        stderr: "gh: Not Found (HTTP 404)\n",
      });
    },
  });
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.detail).toContain("Not Found (HTTP 404)");
});

test("wiring: only the notes read moves; the bundle gate stays on the tag peel", () => {
  const source = readFileSync(
    new URL("../scripts/promote-release.mjs", import.meta.url),
    "utf8",
  );
  expect(source).toContain("releaseNotesFor(version, { commit: notesCommit })");
  expect(source).toContain("notesCommitFrom(notesFrom, peeled.commit)");
  // The qualified-bundle gate is still keyed to the tag peel.
  expect(source).toMatch(/commit: peeled\.commit,/);
  // The flag defaults to the tag peel when it is absent.
  expect(source).toContain("let notesCommit = peeled.commit;");
  // An empty --notes-from (an unset shell variable) is refused, not ignored.
  expect(source).toContain("if (notesFrom !== undefined) {");
});

// ---------------------------------------------------------------------------
// OTSK-771: the repair hint names the command for the step that failed. Each
// action's hint is asserted by words that action's branch alone prints, so
// taking the branch out turns that test red instead of passing on a fallback
// that happens to look similar. No test here starts the real gh or npm: the
// hints are strings, and the notes-file writer touches only the filesystem.

const REPO = "github.com/opum-ai/opum-tasks";

const hint = (action: string) => repairHint("0.14.1", action);

test("hint: marking failed names the edit command, not the create command", () => {
  const text = hint("mark-failed");
  expect(text).toContain("only the mark-latest step failed");
  expect(text).toContain(`gh release edit v0.14.1 -R ${REPO} --latest`);
  expect(text).not.toContain("github-release.mjs");
});

test("hint: creating failed names the create command", () => {
  expect(hint("create-failed")).toBe(
    `Repair with: node scripts/github-release.mjs --version 0.14.1 --create`,
  );
});

test("hint: reading failed names the create command too", () => {
  expect(hint("read-failed")).toBe(
    `Repair with: node scripts/github-release.mjs --version 0.14.1 --create`,
  );
});

test("hint: stored notes that differ get the show command and no overwriting command", () => {
  const text = hint("notes-differ");
  expect(text).toContain("exists with other notes");
  expect(text).toContain("a person decides which notes are right");
  expect(text).toContain(`gh release view v0.14.1 -R ${REPO}`);
  expect(text).not.toContain("--create");
  expect(text).not.toContain("release edit");
});

test("hint: any other action gets the create command's dry run, which changes nothing", () => {
  for (const action of ["not-published", "future-step"]) {
    const text = hint(action);
    expect(text).toContain("changes nothing and names the trouble");
    expect(text).toContain(`node scripts/github-release.mjs --version 0.14.1`);
    expect(text).not.toContain("--create");
  }
});

test("hint with --notes-from: the hand cut uses the saved file and the release step's title", () => {
  const notesFile = "/tmp/otsk/release notes.md";
  const text = repairHint("1.2.3", "create-failed", {
    notesFrom: GOOD,
    notesFile,
    title: "Opum Tasks 1.2.3",
    heading: "## 1.2.3 - 2026-12-29",
  });
  expect(text).toContain("Do NOT use github-release.mjs --create");
  expect(text).toContain(GOOD);
  expect(text).toContain(
    `The notes this promotion used are saved at ${notesFile}.`,
  );
  // The title is the one the release step uses, passed through, not a text of
  // the hint's own. The path with a space is single-quoted, so the command
  // runs in a POSIX shell and in PowerShell.
  expect(text).toContain(
    `gh release create v1.2.3 -R ${REPO} --verify-tag --title 'Opum Tasks 1.2.3' --notes-file '${notesFile}' --latest`,
  );
});

test("hint with --notes-from: stored notes that differ still get the show command and no overwriting command", () => {
  const text = repairHint("0.14.1", "notes-differ", {
    notesFrom: GOOD,
    notesFile: "record.notes.md",
    title: "Quest CLI 0.14.1",
    heading: "## 0.14.1",
  });
  expect(text).toContain("exists with other notes");
  expect(text).toContain("a person decides which notes are right");
  expect(text).toContain(`gh release view v0.14.1 -R ${REPO}`);
  expect(text).toContain("saved at record.notes.md");
  expect(text).not.toContain("--create");
  expect(text).not.toContain("release edit");
});

test("hint with --notes-from: marking failed keeps the edit command and names the file", () => {
  const text = repairHint("0.14.1", "mark-failed", {
    notesFrom: GOOD,
    notesFile: "record.notes.md",
    title: "Quest CLI 0.14.1",
    heading: "## 0.14.1",
  });
  expect(text).toContain(`gh release edit v0.14.1 -R ${REPO} --latest`);
  expect(text).toContain("saved at record.notes.md");
});

test("hint with --notes-from: when the save failed there is no command, only the commit and heading", () => {
  const text = repairHint("0.14.1", "create-failed", {
    notesFrom: GOOD,
    notesWriteError: "EACCES: permission denied",
    title: "Quest CLI 0.14.1",
    heading: "## 0.14.1 - 2026-09-30",
  });
  expect(text).toContain(
    "could not be saved to a file (EACCES: permission denied)",
  );
  expect(text).toContain(
    `Take them from the "## 0.14.1 - 2026-09-30" section at commit ${GOOD}.`,
  );
  expect(text).toContain("without its ## heading");
  expect(text).not.toContain("gh release create");
  expect(text).not.toContain("--notes-file");
  expect(text).not.toContain("node scripts");
});

test("hint: a path with a single quote gets no command, only words", () => {
  const text = repairHint("0.14.1", "create-failed", {
    notesFrom: GOOD,
    notesFile: "it's notes.md",
    title: "Quest CLI 0.14.1",
    heading: "## 0.14.1",
  });
  expect(text).toContain("Cut the release by hand.");
  expect(text).not.toContain("gh release create");
  expect(text).not.toContain("--notes-file 'it");
});

test("every command in every hint carries no < or > placeholder", () => {
  const options = [
    {},
    {
      notesFrom: GOOD,
      notesFile: "/tmp/otsk/release notes.md",
      title: "Quest CLI 0.14.1",
      heading: "## 0.14.1",
    },
    {
      notesFrom: GOOD,
      notesWriteError: "EACCES",
      title: "Quest CLI 0.14.1",
      heading: "## 0.14.1",
    },
  ];
  for (const action of [
    "mark-failed",
    "create-failed",
    "read-failed",
    "notes-differ",
    "not-published",
  ])
    for (const option of options) {
      const text = repairHint("0.14.1", action, option);
      expect(text).not.toContain("<");
      expect(text).not.toContain(">");
    }
});

// OTSK-771 repair: with --notes-from every printed command stands last or on
// a line of its own, a draft/prerelease gets the view command, and a failed
// create or read also names the edit command.
const savedOptions = {
  notesFrom: GOOD,
  notesFile: "/tmp/otsk/release notes.md",
  title: "Quest CLI 0.14.1",
  heading: "## 0.14.1",
};
const editCommand = `gh release edit v0.14.1 -R ${REPO} --latest`;
const viewCommand = `gh release view v0.14.1 -R ${REPO}`;
const createCommand = `gh release create v0.14.1 -R ${REPO} --verify-tag --title 'Quest CLI 0.14.1' --notes-file '/tmp/otsk/release notes.md' --latest`;

test("with --notes-from every command stands last or on its own line and the last line is a command", () => {
  const expectedLast: Record<string, string> = {
    "mark-failed": editCommand,
    "create-failed": editCommand,
    "read-failed": editCommand,
    "notes-differ": viewCommand,
    "not-published": viewCommand,
    "future-step": viewCommand,
  };
  const commands = [editCommand, viewCommand, createCommand];
  for (const [action, last] of Object.entries(expectedLast)) {
    const text = repairHint("0.14.1", action, savedOptions);
    expect(text).not.toContain("<");
    expect(text).not.toContain(">");
    const lines = text.trim().split("\n");
    expect({ action, last: lines.at(-1) }).toEqual({ action, last });
    for (const line of lines) {
      if (
        line.includes("gh release ") ||
        line.startsWith("node scripts/github-release.mjs")
      )
        expect({ action, line, allowed: commands.includes(line) }).toEqual({
          action,
          line,
          allowed: true,
        });
    }
  }
});

test("with --notes-from a failed create or read names the edit command last, after the exists sentence", () => {
  const sentence =
    "If it says the release already exists, compare its notes with the saved file, then run:";
  for (const action of ["create-failed", "read-failed"]) {
    const text = repairHint("0.14.1", action, savedOptions);
    const createAt = text.indexOf(createCommand);
    const sentenceAt = text.indexOf(sentence);
    const editAt = text.indexOf(editCommand);
    expect(createAt).toBeGreaterThan(-1);
    expect(sentenceAt).toBeGreaterThan(createAt);
    expect(editAt).toBeGreaterThan(sentenceAt);
    expect(text.trimEnd().split("\n").at(-1)).toBe(editCommand);
  }
});

test("with --notes-from a draft, prerelease or unknown action gets the view command, not the dry run", () => {
  for (const action of ["not-published", "future-step"]) {
    const text = repairHint("0.14.1", action, savedOptions);
    expect(text).toContain(viewCommand);
    expect(text).not.toContain("github-release.mjs");
  }
});

const releaseState = {
  tagName: "v1.2.3",
  body: "Notes.",
  isDraft: false,
  isPrerelease: false,
};

test("ensureGitHubRelease: an edit failure reports mark-failed", async () => {
  const execFile: ExecFile = async (_file, args) => {
    if (args[1] === "view") return { stdout: JSON.stringify(releaseState) };
    throw Object.assign(new Error("boom"), { stderr: "gh: edit refused\n" });
  };
  const out = await ensureGitHubRelease({
    version: "1.2.3",
    notes: "Notes.",
    execFile,
  });
  expect(out).toMatchObject({ ok: false, action: "mark-failed" });
});

test("ensureGitHubRelease: a create failure reports create-failed", async () => {
  const execFile: ExecFile = async (_file, args) => {
    if (args[1] === "view")
      throw Object.assign(new Error("boom"), {
        stderr: "gh: release not found\n",
      });
    throw Object.assign(new Error("boom"), { stderr: "gh: create refused\n" });
  };
  const out = await ensureGitHubRelease({
    version: "1.2.3",
    notes: "Notes.",
    execFile,
  });
  expect(out).toMatchObject({ ok: false, action: "create-failed" });
});

test("ensureGitHubRelease: a view that fails to run reports read-failed", async () => {
  const execFile: ExecFile = async () => {
    throw Object.assign(new Error("boom"), { stderr: "gh: HTTP 500\n" });
  };
  const out = await ensureGitHubRelease({
    version: "1.2.3",
    notes: "Notes.",
    execFile,
  });
  expect(out).toMatchObject({ ok: false, action: "read-failed" });
});

test("ensureGitHubRelease: a view with an unusable state reports read-failed", async () => {
  const execFile: ExecFile = async () => ({ stdout: "not json" });
  const out = await ensureGitHubRelease({
    version: "1.2.3",
    notes: "Notes.",
    execFile,
  });
  expect(out).toMatchObject({ ok: false, action: "read-failed" });
});

test("wiring: the failed cut's action reaches the hint, and the notes are saved beside the record first", () => {
  const source = readFileSync(
    new URL("../scripts/promote-release.mjs", import.meta.url),
    "utf8",
  );
  expect(source).toContain(
    "repairHint(record.version, cut.action, hintOptions)",
  );
  expect(source).toContain("writeNotesBesideRecord(recordPath, release.notes)");
  // The hint's title and heading are the release step's, not texts of the
  // hint's own, and the save runs only on the failed cut.
  expect(source).toContain("hintOptions.title = release.title;");
  expect(source).toContain("hintOptions.heading = release.heading;");
});

// OTSK-771: the notes file beside the record, on the failed-cut path.
const withDir = async (fn: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(join(tmpdir(), "otsk771-notes-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test("notes file: written beside the record, with one newline like the create tool writes", async () => {
  await withDir(async (dir) => {
    const record = join(dir, "record.json");
    const out = await writeNotesBesideRecord(record, "The notes.");
    if (!out.ok) throw new Error("expected the write to succeed");
    expect(out.path).toBe(`${record}.notes.md`);
    expect(await readFile(out.path, "utf8")).toBe("The notes.\n");
  });
});

test("notes file: an existing file with other content gets a free name and stays untouched", async () => {
  await withDir(async (dir) => {
    const record = join(dir, "record.json");
    await writeFile(`${record}.notes.md`, "Other.\n");
    const out = await writeNotesBesideRecord(record, "The notes.");
    if (!out.ok) throw new Error("expected a free name");
    expect(out.path).toBe(`${record}.notes-2.md`);
    expect(await readFile(out.path, "utf8")).toBe("The notes.\n");
    expect(await readFile(`${record}.notes.md`, "utf8")).toBe("Other.\n");
  });
});

test("notes file: a file that already holds exactly these notes is reused as is", async () => {
  await withDir(async (dir) => {
    const record = join(dir, "record.json");
    await writeFile(`${record}.notes.md`, "The notes.\n");
    const out = await writeNotesBesideRecord(record, "The notes.");
    if (!out.ok) throw new Error("expected the same file back");
    expect(out.path).toBe(`${record}.notes.md`);
    expect(await readFile(out.path, "utf8")).toBe("The notes.\n");
  });
});

test("notes file: a folder that cannot be written to is a returned failure, never thrown", async () => {
  await withDir(async (dir) => {
    const locked = join(dir, "locked");
    await mkdir(locked);
    await chmod(locked, 0o555);
    try {
      const out = await writeNotesBesideRecord(
        join(locked, "record.json"),
        "The notes.",
      );
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.error).toContain("EACCES");
    } finally {
      await chmod(locked, 0o755);
    }
  });
});

test("notes file: a record path with a space lands beside the record and quotes in the hint", async () => {
  await withDir(async (dir) => {
    const record = join(dir, "my record.json");
    const out = await writeNotesBesideRecord(record, "The notes.");
    if (!out.ok) throw new Error("expected the write to succeed");
    expect(out.path).toBe(`${record}.notes.md`);
    const text = repairHint("0.14.1", "create-failed", {
      notesFrom: GOOD,
      notesFile: out.path,
      title: "Quest CLI 0.14.1",
      heading: "## 0.14.1",
    });
    expect(text).toContain(`--notes-file '${out.path}'`);
  });
});

// DEC-204 (3a): the net range may be CHANGELOG.md plus tracker records under
// .quest/ and nothing else. Tracker writes land on dev between the tag and a
// changelog fix, so a CHANGELOG-only range refuses the commit this flag is for.
const accepts = (files: object[]) =>
  notesCommitFrom(GOOD, TAG, {
    execFile: compareReturning({ status: "ahead", files }),
  });

test("accepted: CHANGELOG.md plus tracker records under .quest/", async () => {
  const outcome = await accepts([
    changed(".quest/tasks/QCLI-499.json"),
    changed("CHANGELOG.md"),
    { filename: ".quest/tasks/QCLI-515.json", status: "added" },
    {
      filename: ".quest/old.json",
      status: "renamed",
      previous_filename: ".quest/new.json",
    },
  ]);
  expect(outcome.ok).toBe(true);
});

test("refused: a path that only looks like the tracker, by name", async () => {
  for (const filename of [
    ".questions/x.json",
    "quest/x.json",
    "x/.quest/a.json",
    ".quest",
  ]) {
    const outcome = await accepts([changed("CHANGELOG.md"), changed(filename)]);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.detail).toContain(filename);
  }
});

test("refused: a tracker file renamed in from outside .quest/", async () => {
  const outcome = await accepts([
    changed("CHANGELOG.md"),
    {
      filename: ".quest/tasks/A.json",
      status: "renamed",
      previous_filename: "src/a.ts",
    },
  ]);
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.detail).toContain(".quest/tasks/A.json");
});

test("refused: CHANGELOG.md absent, added, removed or renamed in the net range", async () => {
  for (const files of [
    [changed(".quest/tasks/QCLI-499.json")],
    [{ filename: "CHANGELOG.md", status: "added" }],
    [{ filename: "CHANGELOG.md", status: "removed" }],
    [
      {
        filename: "CHANGELOG.md",
        status: "renamed",
        previous_filename: "OLD.md",
      },
    ],
  ]) {
    const outcome = await accepts(files);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.detail).toContain("must be modified");
  }
});

// The REAL ranges, read from the GitHub API on 2026-10-20 and recorded as
// fixtures (test/fixtures/qcli515), projected from the API rather than raw
// output (they carry fields the API does not return): the unit tests above
// mock `files` and could not see that the real 0.14.1 range carries a tracker
// record beside CHANGELOG.md. They cover the file list only; dev reachability
// is mocked as "behind" for both shas.
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`./fixtures/qcli515/${name}`, import.meta.url)),
      "utf8",
    ),
  );

const realRange = (name: string, sha: string): ExecFile => {
  const range = fixture(name);
  return async (_file, args) => {
    const url = String(args.at(-1));
    if (url === `repos/opum-ai/opum-tasks/compare/${TAG}...${sha}`)
      return { stdout: JSON.stringify(range) };
    if (url === `repos/opum-ai/opum-tasks/compare/dev...${sha}`)
      return { stdout: JSON.stringify({ status: "behind" }) };
    throw new Error(`unexpected read: ${url}`);
  };
};

test("real range 053d8595...ce33f6d5 (the #632 commit) is accepted", async () => {
  const range = fixture("compare-053d8595-ce33f6d5.json");
  // The shape this exists for: a tracker record beside the changelog fix.
  expect(
    range.files.map((f: { filename: string }) => f.filename).sort(),
  ).toEqual([".quest/tasks/QCLI-499.json", "CHANGELOG.md"]);
  const outcome = await notesCommitFrom(GOOD, TAG, {
    execFile: realRange("compare-053d8595-ce33f6d5.json", GOOD),
  });
  expect(outcome).toEqual({ ok: true, commit: GOOD, tagCommit: TAG });
});

test("real range 053d8595...b1f173c0 (a branch that changes code) is refused, naming the code", async () => {
  const head = "b1f173c0af35ea4da095aba3d8c0c1e5858adc1a";
  const outcome = await notesCommitFrom(head, TAG, {
    execFile: realRange("compare-053d8595-b1f173c0-refusal.json", head),
  });
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.detail).toContain("scripts/promote-release.mjs");
    expect(outcome.detail).toContain("test/qcli515-notes-from.test.ts");
    expect(outcome.detail).not.toContain(".quest/tasks/QCLI-499.json");
  }
});

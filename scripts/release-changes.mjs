// OTSK-770: a release is refused unless changes/<version>.json lists every
// task whose change touches src/ since the previous release, each with its
// changelog line or a reason why it is not for users, and each line stands
// in the release's CHANGELOG section. DEC-343 (6) is the ruling that made
// the release checklist read task by task.
//
// The list, one file per release, is read at the release commit through git,
// never from the working tree:
//
//   {"version":"1.1.0",
//    "changes":[{"task":"OTSK-760","line":"<text>"},
//               {"task":"OTSK-769","notForUsers":"<reason>"}],
//    "commits":[{"commit":"<at least 7 hex digits>","task":"OTSK-760"}]}
//
// Every changes entry has exactly one of "line" and "notForUsers", not
// empty. A task may have several entries with "line", but not both kinds.
// The check reads the subjects of the commits in <previous release
// tag>..<commit> that touch src/, following the first parent only -- and,
// because a merge on that chain hides the branch it brings in, the src/
// commits a merge brings in are asked for too. The task ids in them are
// OTSK-<n> and QCLI-<n>; other words with a number, such as DEC-343, UTF-8
// or SHA-256, are not task ids. It refuses when the file is missing though
// at least one commit touches src/ (the one message names every task these
// commits name, each with a line to paste into the file, and every commit
// that names no task id), when a task of such a commit is not in the list
// (one message names every missing task, each with a line to paste into the
// file and the commit's subject), when a commit names no task (the way out
// is the file's "commits" list, because a landed subject cannot be changed),
// when two "commits" entries name the same commit, when a "line" does not
// stand in the section of this version of CHANGELOG.md at that commit, or in
// "## Unreleased" while that section does not exist yet, and when a task id
// stands in that changelog section itself, so the public changelog stays
// without task numbers. A wrapped changelog entry is joined across its line
// breaks before a "line" is looked for in it, and subheadings are not
// compared (they are not notes). A read that fails (git, tags) is refused,
// never taken for "nothing to do". An entry whose task no commit names is a
// warning on stderr, not a refusal.
//
// The baseline tag is NOT always the newest earlier release tag. A tag that
// was refused -- tagged but never released, so its own commit does not pass
// this same check -- must not start the range, or every task between it and
// the next release slips through unlisted. v1.0.2 and every earlier release
// predates changes/<version>.json and always counts; a newer tag counts only
// when its own commit passes this check, otherwise the walk passes it over
// and takes the tag before it. The message names the tag it starts from and
// every tag passed over. A read error on the way refuses. A shallow clone
// also refuses: its cut-off history can hide the same tasks a refused tag
// hides.
//
// Both call sites run the same function: the release gate
// (qualification/release-changelog-baseline.mjs --require) and
// scripts/publish-release.mjs main(). Full explanation: the
// package-and-release runbook, step 5.

import { execFile as execFileCallback } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { changelogSection } from "./github-release.mjs";
import {
  compareReleaseVersions,
  previousReleaseTag,
  readChangelogAt,
  readReachableReleaseTags,
  releaseTagVersion,
} from "./publish-release.mjs";

const execFile = promisify(execFileCallback);
const root = fileURLToPath(new URL("..", import.meta.url));

/** The keys a release changes file may carry at the top level. */
const FILE_KEYS = new Set(["version", "changes", "commits"]);
/** The keys one changes entry may carry. */
const ENTRY_KEYS = new Set(["task", "line", "notForUsers"]);
/** The keys one commits entry may carry. */
const COMMIT_KEYS = new Set(["commit", "task", "notForUsers"]);
/** A line must be at least this long, so a part of an entry can be checked. */
const MIN_LINE_LENGTH = 15;
/** The task id words a commit subject may carry: OTSK-<n> and QCLI-<n>. */
const TASK_ID = /\b(?:OTSK|QCLI)-\d+\b/g;
/**
 * The newest release that predates changes/<version>.json: v1.0.2 and every
 * earlier tag always counts as a range start; a newer tag counts only when
 * its own commit passes this same check.
 */
const PRE_LIST_VERSION = "1.0.2";

/**
 * The task ids a commit subject carries, once each. Only OTSK-<n> and
 * QCLI-<n> are task ids; other words with a number, such as DEC-343, UTF-8
 * or SHA-256, are not.
 */
export function taskIds(subject) {
  return [...new Set(subject.match(TASK_ID) ?? [])];
}

/**
 * Text prepared for comparison (OTSK-770 AC2): leading markdown list marks
 * are gone and every run of white space is one space. Applied to both sides,
 * so a file line may be a part of one changelog entry.
 */
function comparable(text) {
  return text
    .replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The comparable text of every entry of a section body, one string per
 * bullet. A wrapped entry runs over several lines and those lines are
 * joined to their entry before comparing (OTSK-770 repair O3), so a "line"
 * that runs over a line break of its entry is still found. Subheadings
 * (`### ...` and the like) are left out entirely (repair O4): a subheading
 * is not a note, so it must not stand in for one.
 */
function comparableEntries(body) {
  const entries = [];
  let afterEntry = false;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || /^#{2,6}\s/.test(trimmed)) {
      afterEntry = false;
      continue;
    }
    if (/^(?:[-*+]|\d+[.)])\s+/.test(trimmed)) {
      entries.push(comparable(line));
      afterEntry = true;
      continue;
    }
    // A continuation of the entry above; a stray line without an entry
    // above it stands as its own.
    const text = comparable(line);
    if (afterEntry)
      entries[entries.length - 1] = `${entries[entries.length - 1]} ${text}`;
    else {
      entries.push(text);
      afterEntry = true;
    }
  }
  return entries;
}

/**
 * The section a "line" must stand in: the section of this version, or
 * "## Unreleased" while that section does not exist yet (OTSK-770 AC2).
 * HTML comments are removed by changelogSection itself (the one shared
 * blankCommentLines rule), so a section that stands inside a comment is not
 * found, and the fenced-heading rule of changelogSection still applies.
 * Null when neither section exists.
 */
function releaseSection(changelog, version) {
  return (
    changelogSection(changelog, version) ??
    changelogSection(changelog, "Unreleased")
  );
}

/** The first commits entry whose commit is a prefix of `hash`, or null. */
function commitEntryFor(entries, hash) {
  const lower = hash.toLowerCase();
  for (const [index, entry] of entries.entries())
    if (lower.startsWith(entry.commit.toLowerCase())) return { entry, index };
  return null;
}

/**
 * The pure verdict for OTSK-770. `tagsRead`, `changesRead`, `commitsRead`
 * and `changelogRead` are the same read shapes the neighbouring checks take;
 * a missing changes file is `{ ok: false, missing: true }`. Refusals name
 * the file, the commit and the remedy, and the missing-task refusal names
 * every missing task in one message. `previous` is the range start; when it
 * is not given it is derived as the newest earlier tag (the unit-test
 * shape). `skippedTags` names the newer tags whose own commit does not pass
 * this same check and which the baseline walk passed over; the messages
 * name them.
 */
export function checkReleaseChanges({
  version,
  commit,
  tagsRead,
  changesRead,
  commitsRead,
  changelogRead,
  previous: previousGiven,
  skippedTags = [],
}) {
  const file = `changes/${version}.json`;
  if (tagsRead?.ok !== true || !Array.isArray(tagsRead.tags))
    return {
      ok: false,
      problem: `could not list release tags reachable from ${commit} (${tagsRead?.error ?? "the read returned no tags"}); refusing rather than assuming a baseline`,
      message: null,
      previous: null,
      warnings: [],
    };
  const previous =
    previousGiven === undefined
      ? previousReleaseTag(tagsRead.tags, version)
      : previousGiven;
  // The one note appended to every message, so the message always names the
  // tag the range starts from and every tag the walk passed over.
  const skipNote =
    skippedTags.length === 0
      ? ""
      : `\nStarted from ${previous?.tag ?? "no tag"}; ${skippedTags.length} newer tag(s) passed over, because their own commit does not pass the same check: ${skippedTags
          .map(
            (skipped) =>
              `${skipped.tag} (${String(skipped.reason).split("\n")[0]})`,
          )
          .join(", ")}.`;
  const refused = (problem, previousForVerdict = null) => ({
    ok: false,
    problem: problem + skipNote,
    message: null,
    previous: previousForVerdict,
    warnings: [],
  });
  if (previous === null)
    return refused(
      skippedTags.length > 0
        ? `no earlier release tag counts as the baseline for v${version} at ${commit}: every newer tag's own commit does not pass the same changes check, and no older tag exists; refusing rather than comparing against nothing`
        : `no release tag reachable from ${commit} other than the release's own tag v${version}; the commit list compares against the newest earlier tag, and none exists, so refusing rather than comparing against nothing`,
    );
  if (commitsRead?.ok !== true || !Array.isArray(commitsRead.commits))
    return refused(
      `could not list the commits that touch src/ between ${previous.tag} and ${commit} (${commitsRead?.error ?? "the read returned no commits"}); refusing rather than assuming none exist`,
      previous,
    );
  const commits = commitsRead.commits;

  // The tasks every commit names, and the commits that name none, are read
  // before the changes file, so the missing-file message can carry the same
  // pasteable rows the missing-task message carries (one run shows
  // everything).
  const required = [];
  const noIdCommits = [];
  for (const commitRow of commits) {
    const ids = taskIds(commitRow.subject);
    if (ids.length > 0) {
      for (const id of ids)
        required.push({
          task: id,
          subject: commitRow.subject,
          hash: commitRow.hash,
        });
    } else {
      noIdCommits.push(commitRow);
    }
  }

  if (changesRead && changesRead.ok !== true && changesRead.missing === true) {
    if (commits.length === 0)
      return {
        ok: true,
        problem: null,
        message:
          `no commit touches src/ between ${previous.tag} and ${commit.slice(0, 7)}, so no ${file} is needed.` +
          skipNote,
        previous,
        warnings: [],
      };
    const rows = [];
    for (const row of required)
      rows.push(`  {"task":"${row.task}","line":""}  <- ${row.subject}`);
    const idless = noIdCommits.map(
      (row) => `  ${row.hash.slice(0, 7)} ${row.subject}`,
    );
    const remedy = [
      `${file} is missing at ${commit} while ${commits.length} commit(s) touch(es) src/ since ${previous.tag}; add it with an entry for every task these commits name:`,
    ];
    if (rows.length) remedy.push(rows.join("\n"));
    if (idless.length)
      remedy.push(
        `${idless.length} commit(s) name no task id in their subject; list each in the "commits" field of ${file} (a landed subject cannot be changed):\n${idless.join("\n")}`,
      );
    return refused(remedy.join("\n"), previous);
  }
  if (changesRead?.ok !== true || typeof changesRead.text !== "string")
    return refused(
      `${file} at ${commit} could not be read (${changesRead?.error ?? "the read returned no text"}); refusing rather than assuming it lists the tasks`,
      previous,
    );
  let parsed;
  try {
    parsed = JSON.parse(changesRead.text);
  } catch (error) {
    return refused(
      `${file} at ${commit} is not valid JSON (${error instanceof Error ? error.message : String(error)}); repair it and commit the repair`,
      previous,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return refused(`${file} at ${commit} is not a JSON object`, previous);
  for (const key of Object.keys(parsed))
    if (!FILE_KEYS.has(key))
      return refused(
        `${file} at ${commit} has an unknown top-level field ${JSON.stringify(key)}; a release changes file has version, changes and commits`,
        previous,
      );
  if (parsed.version !== version)
    return refused(
      `${file} at ${commit} carries version ${JSON.stringify(parsed.version)}, not ${JSON.stringify(version)}`,
      previous,
    );
  if (!Array.isArray(parsed.changes))
    return refused(
      `${file} at ${commit} has a "changes" field that is not a list`,
      previous,
    );
  if (parsed.commits !== undefined && !Array.isArray(parsed.commits))
    return refused(
      `${file} at ${commit} has a "commits" field that is not a list`,
      previous,
    );

  const changesByTask = new Map();
  const rejectEntry = (index, why) =>
    refused(`${file} at ${commit}: changes[${index}] ${why}`, previous);
  for (const [index, entry] of parsed.changes.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return rejectEntry(index, "is not an object");
    for (const key of Object.keys(entry))
      if (!ENTRY_KEYS.has(key))
        return rejectEntry(
          index,
          `has an unknown field ${JSON.stringify(key)}; an entry has task, line and notForUsers`,
        );
    if (
      typeof entry.task !== "string" ||
      !/^(?:OTSK|QCLI)-\d+$/.test(entry.task)
    )
      return rejectEntry(
        index,
        `has task ${JSON.stringify(entry.task)}, not a task id (OTSK-<n> or QCLI-<n>)`,
      );
    const hasLine = entry.line !== undefined;
    const hasReason = entry.notForUsers !== undefined;
    if (hasLine === hasReason)
      return rejectEntry(
        index,
        hasLine
          ? 'has both "line" and "notForUsers"; an entry has exactly one'
          : 'has neither a "line" nor a "notForUsers"; an entry has exactly one, not empty',
      );
    if (hasLine && (typeof entry.line !== "string" || entry.line.trim() === ""))
      return rejectEntry(index, 'has an empty "line"');
    if (
      hasReason &&
      (typeof entry.notForUsers !== "string" || entry.notForUsers.trim() === "")
    )
      return rejectEntry(index, 'has an empty "notForUsers"');
    const kinds = changesByTask.get(entry.task) ?? { lines: [], reasons: [] };
    if (hasLine) kinds.lines.push(entry.line);
    else kinds.reasons.push(entry.notForUsers);
    if (kinds.lines.length && kinds.reasons.length)
      return refused(
        `${file} at ${commit}: ${entry.task} has entries of both kinds; a task has "line" entries or a "notForUsers" entry, not both`,
        previous,
      );
    changesByTask.set(entry.task, kinds);
  }

  const commitEntries = parsed.commits ?? [];
  const rejectCommit = (index, why) =>
    refused(`${file} at ${commit}: commits[${index}] ${why}`, previous);
  const seenCommitValues = new Set();
  for (const [index, entry] of commitEntries.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return rejectCommit(index, "is not an object");
    for (const key of Object.keys(entry))
      if (!COMMIT_KEYS.has(key))
        return rejectCommit(
          index,
          `has an unknown field ${JSON.stringify(key)}; a commits entry has commit, task and notForUsers`,
        );
    if (
      typeof entry.commit !== "string" ||
      !/^[0-9a-f]{7,}$/i.test(entry.commit)
    )
      return rejectCommit(
        index,
        `has commit ${JSON.stringify(entry.commit)}, not at least 7 hex digits`,
      );
    if (seenCommitValues.has(entry.commit.toLowerCase()))
      return rejectCommit(
        index,
        `repeats commit ${JSON.stringify(entry.commit)}; one entry per commit, or the second is silently dropped`,
      );
    seenCommitValues.add(entry.commit.toLowerCase());
    const hasTask = entry.task !== undefined;
    const hasReason = entry.notForUsers !== undefined;
    if (hasTask === hasReason)
      return rejectCommit(
        index,
        hasTask
          ? 'has both "task" and "notForUsers"; a commits entry has exactly one'
          : 'has neither a "task" nor a "notForUsers"; a commits entry has exactly one, not empty',
      );
    if (
      hasTask &&
      (typeof entry.task !== "string" ||
        !/^(?:OTSK|QCLI)-\d+$/.test(entry.task))
    )
      return rejectCommit(
        index,
        `has task ${JSON.stringify(entry.task)}, not a task id (OTSK-<n> or QCLI-<n>)`,
      );
    if (
      hasReason &&
      (typeof entry.notForUsers !== "string" || entry.notForUsers.trim() === "")
    )
      return rejectCommit(index, 'has an empty "notForUsers"');
  }

  if (changelogRead?.ok !== true || typeof changelogRead.text !== "string")
    return refused(
      `CHANGELOG.md could not be read at commit ${commit} (${changelogRead?.error ?? "the read returned no text"}); refusing rather than assuming the lines stand there`,
      previous,
    );

  // A "commits" entry resolves the commits that name no task id: it either
  // assigns them a task or excuses them entirely.
  const unresolved = [];
  for (const commitRow of noIdCommits) {
    const found = commitEntryFor(commitEntries, commitRow.hash);
    if (found === null) {
      unresolved.push(commitRow);
      continue;
    }
    if (found.entry.task)
      required.push({
        task: found.entry.task,
        subject: commitRow.subject,
        hash: commitRow.hash,
      });
    // A commits entry with "notForUsers" excuses the commit entirely.
  }
  const missingByTask = new Map();
  for (const row of required) {
    if (changesByTask.has(row.task)) continue;
    const seen = missingByTask.get(row.task) ?? new Set();
    const key = `${row.hash}\u0000${row.subject}`;
    if (!seen.has(key)) seen.add(key);
    missingByTask.set(row.task, seen);
  }
  if (missingByTask.size > 0) {
    const rows = [];
    for (const [task, seen] of missingByTask)
      for (const key of seen) {
        const subject = key.slice(key.indexOf("\u0000") + 1);
        rows.push(`  {"task":"${task}","line":""}  <- ${subject}`);
      }
    return refused(
      `every task named by a commit that touches src/ since ${previous.tag} must be in ${file}; these tasks are missing:\n${rows.join("\n")}`,
      previous,
    );
  }
  if (unresolved.length > 0) {
    const rows = unresolved.map(
      (row) => `  ${row.hash.slice(0, 7)} ${row.subject}`,
    );
    return refused(
      `${unresolved.length} commit(s) touch(es) src/ since ${previous.tag} and name no task id in their subject; list each in the "commits" field of ${file} (a landed subject cannot be changed):\n${rows.join("\n")}`,
      previous,
    );
  }

  const section = releaseSection(changelogRead.text, version);
  const sectionBody = section?.body ?? "";
  const idsInSection = sectionBody.match(TASK_ID) ?? [];
  if (idsInSection.length > 0)
    return refused(
      `the "${section.heading}" section of CHANGELOG.md at ${commit} carries task id(s) ${[...new Set(idsInSection)].join(", ")}; the public changelog stays without task numbers, so remove them from CHANGELOG.md`,
      previous,
    );

  const lines = parsed.changes.filter((entry) => entry.line !== undefined);
  const standing = section === null ? [] : comparableEntries(section.body);
  const badLines = [];
  for (const entry of lines) {
    const text = comparable(entry.line);
    if (text.length < MIN_LINE_LENGTH) {
      badLines.push(
        `${entry.task}: the line is ${text.length} characters long; a line needs at least ${MIN_LINE_LENGTH} characters so that a part of an entry can be checked`,
      );
      continue;
    }
    if (!standing.some((candidate) => candidate.includes(text)))
      badLines.push(`${entry.task}: ${JSON.stringify(entry.line)}`);
  }
  if (badLines.length > 0)
    return refused(
      section === null
        ? `${file} carries "line" entries, but CHANGELOG.md at ${commit} has no non-empty "## ${version}" section and no non-empty "## Unreleased" section for them to stand in`
        : `every "line" in ${file} must stand in the "${section.heading}" section of CHANGELOG.md at ${commit}; these do not:\n${badLines.map((line) => `  ${line}`).join("\n")}`,
      previous,
    );

  const warnings = [];
  for (const task of changesByTask.keys())
    if (!required.some((row) => row.task === task))
      warnings.push(
        `${file} lists ${task}, which no commit that touches src/ since ${previous.tag} names; the entry may be stale`,
      );
  for (const entry of commitEntries) {
    const matches = commits.some((row) =>
      row.hash.toLowerCase().startsWith(entry.commit.toLowerCase()),
    );
    if (!matches)
      warnings.push(
        `the commits entry ${JSON.stringify(entry.commit)} in ${file} names no commit that touches src/ since ${previous.tag}`,
      );
  }
  return {
    ok: true,
    problem: null,
    message:
      (lines.length === 0
        ? `${file} at ${commit.slice(0, 7)} lists every task of the ${commits.length} commit(s) that touch src/ since ${previous.tag}, and no changelog lines to check.`
        : `${file} at ${commit.slice(0, 7)} lists every task of the ${commits.length} commit(s) that touch src/ since ${previous.tag}, and every line stands in the "${section.heading}" section of CHANGELOG.md.`) +
      skipNote,
    previous,
    warnings,
  };
}

/**
 * Reads changes/<version>.json at `commit` through git, never from the
 * working tree. A file that does not exist at the commit comes back as
 * `{ ok: false, missing: true }` (git cat-file -e decides presence); any
 * other failed read comes back as `{ ok: false, error }` with its first
 * stderr line.
 */
export async function readReleaseChangesFile(
  version,
  commit,
  { execFile: execFileFn = execFile, cwd = root } = {},
) {
  const path = `changes/${version}.json`;
  const firstLine = (error) =>
    String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
  try {
    await execFileFn("git", ["cat-file", "-e", `${commit}:${path}`], { cwd });
  } catch (error) {
    const detail = firstLine(error);
    if (/does not exist in/.test(detail)) return { ok: false, missing: true };
    return { ok: false, error: detail || "git cat-file failed" };
  }
  try {
    const { stdout } = await execFileFn("git", ["show", `${commit}:${path}`], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, text: stdout };
  } catch (error) {
    return { ok: false, error: firstLine(error) || "git show failed" };
  }
}

/**
 * The commits in <previousTag>..<commit> that touch src/, following the
 * first parent only, as { hash, subject } in git order. A merge commit on
 * that chain hides the branch it brings in, so its second-parent side is
 * asked for too (OTSK-770 repair O1): right after each first-parent merge,
 * the src/ commits in `<merge>^1..<merge>` are added, so the tasks of the
 * branch land in the same required list instead of slipping through. A git
 * failure comes back as `{ ok: false, error }`, never thrown and never read
 * as "no commits".
 */
export async function readReleaseCommits(
  previousTag,
  commit,
  { execFile: execFileFn = execFile, cwd = root } = {},
) {
  try {
    const { stdout } = await execFileFn(
      "git",
      [
        "log",
        "--first-parent",
        "--format=%H%x09%P%x09%s",
        `${previousTag}..${commit}`,
        "--",
        "src",
      ],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    const rows = (text) =>
      text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .map((line) => {
          const parts = line.split("\t");
          return {
            hash: parts[0],
            // `%H%x09%P%x09%s`: three fields for every commit. A two-field
            // line (a stubbed or hand-made log) has its subject in the
            // second field and no parents.
            subject: parts.length > 2 ? parts[2] : (parts[1] ?? ""),
          };
        });
    const commits = [];
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      const parts = trimmed.split("\t");
      commits.push({
        hash: parts[0],
        subject: parts.length > 2 ? parts[2] : (parts[1] ?? ""),
      });
      const parents = parts.length > 2 ? (parts[1] ?? "").trim() : "";
      if (parents.split(/\s+/).length > 1) {
        const brought = await execFileFn(
          "git",
          [
            "log",
            "--format=%H%x09%s",
            `${parts[0]}^1..${parts[0]}`,
            "--",
            "src",
          ],
          { cwd, maxBuffer: 16 * 1024 * 1024 },
        );
        commits.push(...rows(brought.stdout));
      }
    }
    return { ok: true, commits };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return { ok: false, error: detail || "git log failed" };
  }
}

/**
 * The commit a tag points to (peeled), through git. A failure comes back as
 * `{ ok: false, error }`, never thrown.
 */
async function readTagCommitAt(
  tag,
  { execFile: execFileFn = execFile, cwd = root } = {},
) {
  try {
    const { stdout } = await execFileFn("git", ["rev-parse", `${tag}^{}`], {
      cwd,
    });
    const commit = stdout.trim();
    return /^[0-9a-f]{40}$/.test(commit)
      ? { ok: true, commit }
      : {
          ok: false,
          error: `git rev-parse ${tag}^{} did not return a commit`,
        };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return { ok: false, error: detail || "git rev-parse failed" };
  }
}

/**
 * Whether the checkout is a shallow clone (OTSK-770 repair O2). A shallow
 * clone can cut off the first-parent commit chain and hide the same tasks a
 * refused tag hides; the release workflow fetches everything
 * (fetch-depth: 0), so a local shallow checkout refuses rather than
 * trusting a range that may be missing commits.
 */
async function readShallowRepository({
  execFile: execFileFn = execFile,
  cwd = root,
} = {}) {
  try {
    const { stdout } = await execFileFn(
      "git",
      ["rev-parse", "--is-shallow-repository"],
      { cwd },
    );
    return { ok: true, shallow: stdout.trim() === "true" };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return { ok: false, error: detail || "git rev-parse failed" };
  }
}

/**
 * The full verdict for one version at one commit, given the tags already
 * read. `readFailed` is true when a git read failed on the way, which is a
 * refusal of the OUTER check, not a reason to pass the tag over: a tag is
 * passed over only when its own commit's check ran and refused.
 */
async function assessRelease({
  version,
  commit,
  tags,
  readTagCommit,
  readChangesAt,
  readChangelogAtCommit,
  readCommitsFrom,
}) {
  const walked = await baselineForVersion({
    version,
    tags,
    readTagCommit,
    readChangesAt,
    readChangelogAtCommit,
    readCommitsFrom,
  });
  if (walked.error)
    return {
      verdict: {
        ok: false,
        problem: walked.error,
        message: null,
        previous: null,
        warnings: [],
      },
      readFailed: true,
    };
  if (walked.baseline === null)
    return {
      verdict: checkReleaseChanges({
        version,
        commit,
        tagsRead: { ok: true, tags },
        changesRead: null,
        commitsRead: null,
        changelogRead: null,
        previous: null,
        skippedTags: walked.skipped,
      }),
      readFailed: false,
    };
  const commitsRead = await readCommitsFrom(walked.baseline.tag, commit);
  const changesRead = await readChangesAt(version, commit);
  const changelogRead = await readChangelogAtCommit(commit);
  return {
    verdict: checkReleaseChanges({
      version,
      commit,
      tagsRead: { ok: true, tags },
      changesRead,
      commitsRead,
      changelogRead,
      previous: walked.baseline,
      skippedTags: walked.skipped,
    }),
    readFailed:
      commitsRead?.ok !== true ||
      (changesRead &&
        changesRead.ok !== true &&
        changesRead.missing !== true) ||
      changelogRead?.ok !== true,
  };
}

/**
 * The tag the range starts from for `version`: the newest reachable earlier
 * tag that counts. v1.0.2 and every earlier tag always counts (it predates
 * changes/<version>.json); a newer tag counts only when its own commit
 * passes the same check, otherwise it is passed over -- a refused tag was
 * never released, and starting the range at it would hide every task
 * between it and the next release. A git read error on the way is an
 * `error`, never a pass-over. Returns `{ baseline, skipped }` or
 * `{ error }`; `skipped` names each tag passed over with the reason its own
 * check refused.
 */
async function baselineForVersion({
  version,
  tags,
  readTagCommit,
  readChangesAt,
  readChangelogAtCommit,
  readCommitsFrom,
}) {
  const candidates = tags
    .map((tag) => ({ tag, version: releaseTagVersion(tag) }))
    .filter(
      (one) =>
        one.version !== null &&
        compareReleaseVersions(one.version, version) < 0,
    )
    .sort((left, right) => compareReleaseVersions(right.version, left.version));
  const skipped = [];
  for (const candidate of candidates) {
    if (compareReleaseVersions(candidate.version, PRE_LIST_VERSION) <= 0)
      return { baseline: candidate, skipped };
    const peeled = await readTagCommit(candidate.tag);
    if (!peeled.ok)
      return {
        error: `could not read the commit that ${candidate.tag} points to (${peeled.error}); refusing rather than guessing whether it counts as the baseline`,
      };
    const assessed = await assessRelease({
      version: candidate.version,
      commit: peeled.commit,
      tags,
      readTagCommit,
      readChangesAt,
      readChangelogAtCommit,
      readCommitsFrom,
    });
    if (assessed.readFailed)
      return {
        error: `could not check whether ${candidate.tag}'s own commit passes (${assessed.verdict.problem}); refusing rather than passing it over on a read error`,
      };
    if (assessed.verdict.ok) return { baseline: candidate, skipped };
    skipped.push({ tag: candidate.tag, reason: assessed.verdict.problem });
  }
  return { baseline: null, skipped };
}

/**
 * Reads the tags, walks to the baseline tag, then reads the src-touching
 * commits, changes/<version>.json and CHANGELOG.md at `commit` and returns
 * the OTSK-770 verdict. Every read is injectable and defaults to the real
 * git one, like requireReleaseChangelogBaseline; the baseline walk reads
 * other commits than the release's own, so it takes its own readers
 * (`readTagCommit`, `readChangesAt`, `readChangelogAtCommit`,
 * `readCommitsFrom`), which a test can stub. A shallow clone refuses before
 * anything else is read.
 */
export async function requireReleaseChanges({
  version,
  commit,
  cwd = root,
  readTags = () => readReachableReleaseTags(commit, { cwd }),
  readChangelog = () => readChangelogAt(commit, { cwd }),
  readChanges = () => readReleaseChangesFile(version, commit, { cwd }),
  readCommits = (previous) => readReleaseCommits(previous.tag, commit, { cwd }),
  readTagCommit = (tag) => readTagCommitAt(tag, { cwd }),
  readChangesAt = (atVersion, atCommit) =>
    readReleaseChangesFile(atVersion, atCommit, { cwd }),
  readChangelogAtCommit = (atCommit) => readChangelogAt(atCommit, { cwd }),
  readCommitsFrom = (previousTag, atCommit) =>
    readReleaseCommits(previousTag, atCommit, { cwd }),
} = {}) {
  const shallow = await readShallowRepository({ cwd });
  if (shallow.ok && shallow.shallow)
    return {
      ok: false,
      problem: `the checkout at ${cwd} is a shallow clone, so the commit range may be cut off and tasks may be missing from it; refuse a shallow clone rather than trusting a partial history (the release workflow fetches everything: fetch-depth: 0)`,
      message: null,
      previous: null,
      warnings: [],
    };
  const tagsRead = await readTags();
  if (tagsRead?.ok !== true || !Array.isArray(tagsRead.tags))
    return checkReleaseChanges({
      version,
      commit,
      tagsRead,
      changesRead: null,
      commitsRead: null,
      changelogRead: null,
    });
  const walked = await baselineForVersion({
    version,
    tags: tagsRead.tags,
    readTagCommit,
    readChangesAt,
    readChangelogAtCommit,
    readCommitsFrom,
  });
  if (walked.error)
    return {
      ok: false,
      problem: walked.error,
      message: null,
      previous: null,
      warnings: [],
    };
  const previous = walked.baseline;
  const commitsRead = previous === null ? null : await readCommits(previous);
  const changesRead = await readChanges();
  const changelogRead = await readChangelog();
  return checkReleaseChanges({
    version,
    commit,
    tagsRead,
    changesRead,
    commitsRead,
    changelogRead,
    previous,
    skippedTags: walked.skipped,
  });
}

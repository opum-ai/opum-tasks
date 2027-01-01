// OTSK-770 (DEC-343 (6)): a release is refused unless changes/<version>.json
// lists every task whose change touches src/ since the previous release,
// each with its changelog line or a reason it is not for users, and each
// line stands in the release's CHANGELOG section. One file per release,
// read at the release commit through git -- never from the working tree;
// presence is asked of the commit's tree (git ls-tree), never of an error
// message's wording:
//
//   {"version":"1.1.0",
//    "changes":[{"task":"OTSK-760","line":"<text>"},
//               {"task":"OTSK-769","notForUsers":"<reason>"}],
//    "commits":[{"commit":"<at least 7 hex digits>","task":"OTSK-760"}]}
//
// Every changes entry has exactly one of "line" and "notForUsers", not
// empty. The check reads the subjects of the commits in <previous release
// tag>..<commit> that touch src/, following the first parent only -- and,
// because a merge on that chain hides the branch it brings in, the src/
// commits a merge brings in are asked for too, minus the merge itself and
// everything up to the start tag, whose tasks were released already. Task
// ids are OTSK-<n> and QCLI-<n> only. A missing file reads as an empty
// list, so the missing-task message names every task to add, each with a
// line to paste into the file. It refuses when a task of a commit is not in
// the list, when a commit names no task (the way out is the file's
// "commits" list, because a landed subject cannot be changed; a merge needs
// an entry only when nothing it brings in names a task), when two "commits"
// entries name the same commit, when a "line" does not stand in the section
// of this version of CHANGELOG.md at that commit, or in "## Unreleased"
// while that section does not exist yet, and when a task id stands in that
// section itself -- the public changelog stays without task numbers. Lines
// are compared with closed `<!-- ... -->` parts taken out (not inside
// inline code), and wrapped entries are joined before comparing. A read
// that fails is refused, never taken for "nothing to do".
//
// The range starts from the newest earlier tag whose own commit passes the
// list check and the heading check (a tag whose notes still stand under
// "## Unreleased" was never released, the 0.14.1 fault). The walk goes
// UPWARDS, without recursion: the newest tag up to v1.0.2 -- which predates
// changes/<version>.json -- is the first start, and every newer earlier tag
// in rising order is read once (its commit, the commits since the current
// start, its list, its changelog); both checks pass, it becomes the start,
// otherwise it is passed over with a short reason (no list, tasks missing,
// no heading), and a read failure refuses and names the tag. A shallow
// clone refuses: its cut-off history can hide the same tasks. Both call
// sites run the same function: the release gate
// (qualification/release-changelog-baseline.mjs --require) and
// scripts/publish-release.mjs main(); the runbook explains it all.

import { execFile as execFileCallback } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { withoutInlineComments } from "./changelog-comments.mjs";
import { changelogSection } from "./github-release.mjs";
import {
  checkChangelogHeading,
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
 * earlier tag always counts as a range start.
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
 * Text prepared for comparison (OTSK-770 AC2): closed `<!-- ... -->` parts
 * are gone (a `<!--` inside inline code stays), leading list marks are gone
 * and every run of white space is one space. Applied to both sides, so a
 * file line may be a part of one changelog entry, but never a part that
 * stands only inside a comment.
 */
function comparable(text) {
  return withoutInlineComments(text)
    .replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The comparable text of every entry of a section body, one string per
 * bullet. Wrapped entries are joined across their line breaks first, and
 * subheadings are left out entirely: a subheading is not a note, so it
 * must not stand in for one.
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
 * The pure verdict for OTSK-770, with the same read shapes the neighbouring
 * checks take; a missing changes file is `{ ok: false, missing: true }`,
 * which the check reads as an empty list, so the missing-task message names
 * everything to add. `previous` is the range start; when it is not given it
 * is derived as the newest earlier tag (the unit-test shape). `skippedTags`
 * names the newer tags the walk passed over, each with its short reason.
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
  // tag the range starts from and every tag the walk passed over, with its
  // short reason.
  const skipNote =
    skippedTags.length === 0
      ? ""
      : `\nStarted from ${previous?.tag ?? "no tag"}; ${skippedTags.length} newer tag(s) passed over, because their own commit does not pass the same checks: ${skippedTags
          .map((skipped) => `${skipped.tag} (${skipped.reason})`)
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
        ? `no earlier release tag counts as the baseline for v${version} at ${commit}: every newer tag's own commit does not pass the same checks, and no older tag exists; refusing rather than comparing against nothing`
        : `no release tag reachable from ${commit} other than the release's own tag v${version}; the commit list compares against the newest earlier tag, and none exists, so refusing rather than comparing against nothing`,
    );
  if (commitsRead?.ok !== true || !Array.isArray(commitsRead.commits))
    return refused(
      `could not list the commits that touch src/ between ${previous.tag} and ${commit} (${commitsRead?.error ?? "the read returned no commits"}); refusing rather than assuming none exist`,
      previous,
    );
  const commits = commitsRead.commits;

  // The tasks every commit names, and the commits that name none, are read
  // before the changes file, so the missing-task message carries pasteable
  // rows (one run shows everything).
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

  let parsed;
  if (changesRead?.missing === true) {
    // A missing file is an empty list: the messages that exist for an
    // incomplete list name every task to add (OTSK-770 review, point 1).
    parsed = { version, changes: [] };
  } else {
    if (changesRead?.ok !== true || typeof changesRead.text !== "string")
      return refused(
        `${file} at ${commit} could not be read (${changesRead?.error ?? "the read returned no text"}); refusing rather than assuming it lists the tasks`,
        previous,
      );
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
  }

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
    const lowerCommit = entry.commit.toLowerCase();
    for (const previous of commitEntries.slice(0, index)) {
      const previousCommit = previous.commit.toLowerCase();
      if (
        previousCommit !== lowerCommit &&
        (previousCommit.startsWith(lowerCommit) ||
          lowerCommit.startsWith(previousCommit))
      )
        return rejectCommit(
          index,
          `has commit ${JSON.stringify(entry.commit)}, which names the same commit as ${JSON.stringify(previous.commit)}; one entry per commit, or the second is silently dropped`,
        );
    }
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
  // assigns them a task or excuses them entirely. A merge whose brought-in
  // commits name their tasks needs no entry of its own (OTSK-770 review
  // O3).
  const unresolved = [];
  for (const commitRow of noIdCommits) {
    if (commitRow.mergeCovered) continue;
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
 * working tree. Presence is asked of the commit's tree (`git ls-tree
 * --name-only <commit> -- <path>`; empty output means missing), never of an
 * error message's wording: git uses other words when the path exists on
 * disk but not in that commit (OTSK-770 review, point 1). A missing file
 * comes back as `{ ok: false, missing: true }`; any other failed read as
 * `{ ok: false, error }` with its first stderr line.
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
  let listing;
  try {
    listing = await execFileFn(
      "git",
      ["ls-tree", "--name-only", commit, "--", path],
      {
        cwd,
      },
    );
  } catch (error) {
    return { ok: false, error: firstLine(error) || "git ls-tree failed" };
  }
  if (listing.stdout.trim() === "") return { ok: false, missing: true };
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
 * The rows of a `git log` with `%H%x09%P%x09%s`, as { hash, parents,
 * subject }. Only the line-end `\r` is stripped: an empty subject leaves
 * its separators in place, and a subject with a tab keeps everything after
 * the second separator (OTSK-770 review O1).
 */
function parseCommitRows(text) {
  const rows = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line === "") continue;
    const parts = line.split("\t");
    rows.push({
      hash: parts[0],
      parents: parts.length > 2 ? parts[1].trim().split(/\s+/) : [],
      subject: parts.length > 2 ? parts.slice(2).join("\t") : (parts[1] ?? ""),
    });
  }
  return rows;
}

/**
 * The commits in <previousTag>..<commit> that touch src/, following the
 * first parent only, as { hash, subject } in git order. A merge hides the
 * branch it brings in, so its second-parent side is asked for too: right
 * after each first-parent merge, the src/ commits in
 * `<merge> ^<merge>^1 ^<previousTag>` are added -- the merge itself and the
 * commits up to the start tag stay out, because the start tag's tasks were
 * released already (OTSK-770 review, point 3). The merge's own row carries
 * `mergeCovered: true` when one of the commits it brings in names a task,
 * which excuses its own id-less subject. A git failure comes back as
 * `{ ok: false, error }`, never read as "no commits".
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
    const commits = [];
    for (const row of parseCommitRows(stdout)) {
      if (row.parents.length < 2) {
        commits.push({ hash: row.hash, subject: row.subject });
        continue;
      }
      const brought = await execFileFn(
        "git",
        [
          "log",
          "--format=%H%x09%P%x09%s",
          row.hash,
          `^${row.hash}^1`,
          `^${previousTag}`,
          "--",
          "src",
        ],
        { cwd, maxBuffer: 16 * 1024 * 1024 },
      );
      const broughtRows = parseCommitRows(brought.stdout).filter(
        (one) => one.hash !== row.hash,
      );
      commits.push({
        hash: row.hash,
        subject: row.subject,
        mergeCovered: broughtRows.some(
          (one) => taskIds(one.subject).length > 0,
        ),
      });
      for (const one of broughtRows)
        commits.push({ hash: one.hash, subject: one.subject });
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
 * Whether the checkout is a shallow clone (OTSK-770 review O2). A shallow
 * clone can cut off the commit chain and hide tasks; the release workflow
 * fetches everything (fetch-depth: 0), so a shallow checkout refuses -- and
 * so does a checkout whose shallowness could not be read.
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
 * The short reason a tag was passed over, so the message names the tag
 * without dragging a cut-off refusal along (OTSK-770 review O4).
 */
function passedOverReason({ changesRead, verdict, heading }) {
  if (changesRead?.missing === true) return "no list";
  if (
    !verdict.ok &&
    /these tasks are missing|name no task id/.test(verdict.problem)
  )
    return "tasks missing";
  if (!heading.ok) return "no heading";
  return "does not pass";
}

/**
 * Reads the tags once, walks the baseline upwards -- each newer earlier tag
 * is read once: its commit, the commits since the current start, its list
 * and its changelog -- and returns the OTSK-770 verdict for `commit`. One
 * set of readers serves the walk and the release's own commit alike, each
 * taking the commit as an argument. A read failure refuses and names the
 * tag; a failed check passes the tag over with its short reason. A shallow
 * clone refuses before anything else is read.
 */
export async function requireReleaseChanges({
  version,
  commit,
  cwd = root,
  readTags = (atCommit) => readReachableReleaseTags(atCommit, { cwd }),
  readChanges = (atVersion, atCommit) =>
    readReleaseChangesFile(atVersion, atCommit, { cwd }),
  readChangelog = (atCommit) => readChangelogAt(atCommit, { cwd }),
  readCommits = (startTag, atCommit) =>
    readReleaseCommits(startTag, atCommit, { cwd }),
  readTagCommit = (tag) => readTagCommitAt(tag, { cwd }),
} = {}) {
  const refused = (problem) => ({
    ok: false,
    problem,
    message: null,
    previous: null,
    warnings: [],
  });
  const shallow = await readShallowRepository({ cwd });
  if (!shallow.ok)
    return refused(
      `could not check whether the checkout at ${cwd} is a shallow clone (${shallow.error}); refusing rather than trusting a history that may be cut off`,
    );
  if (shallow.shallow)
    return refused(
      `the checkout at ${cwd} is a shallow clone, so the commit range may be cut off and tasks may be missing from it; refuse a shallow clone rather than trusting a partial history (the release workflow fetches everything: fetch-depth: 0)`,
    );
  const tagsRead = await readTags(commit);
  if (tagsRead?.ok !== true || !Array.isArray(tagsRead.tags))
    return checkReleaseChanges({
      version,
      commit,
      tagsRead,
      changesRead: null,
      commitsRead: null,
      changelogRead: null,
    });

  // The walk: the newest earlier tag up to v1.0.2 is the first start; every
  // newer earlier tag, in rising order, becomes the start only when its own
  // commit passes the list check and the heading check.
  const earlier = tagsRead.tags
    .map((tag) => ({ tag, version: releaseTagVersion(tag) }))
    .filter(
      (one) =>
        one.version !== null &&
        compareReleaseVersions(one.version, version) < 0,
    )
    .sort((left, right) => compareReleaseVersions(left.version, right.version));
  let start = null;
  let first = 0;
  for (let i = 0; i < earlier.length; i++)
    if (compareReleaseVersions(earlier[i].version, PRE_LIST_VERSION) <= 0) {
      start = earlier[i];
      first = i + 1;
    }
  const skipped = [];
  for (const candidate of earlier.slice(first)) {
    const peeled = await readTagCommit(candidate.tag);
    if (!peeled.ok)
      return refused(
        `could not read the commit that ${candidate.tag} points to (${peeled.error}); refusing rather than guessing whether it counts as the baseline`,
      );
    const commitsRead =
      start === null ? null : await readCommits(start.tag, peeled.commit);
    if (
      start !== null &&
      (commitsRead?.ok !== true || !Array.isArray(commitsRead.commits))
    )
      return refused(
        `could not list the commits that touch src/ between ${start.tag} and ${candidate.tag}'s commit ${peeled.commit.slice(0, 7)} (${commitsRead?.error ?? "the read returned no commits"}); refusing rather than passing ${candidate.tag} over on a read error`,
      );
    const changesRead = await readChanges(candidate.version, peeled.commit);
    if (
      !changesRead ||
      (changesRead.ok !== true && changesRead.missing !== true)
    )
      return refused(
        `could not read ${candidate.tag}'s changes list at ${peeled.commit.slice(0, 7)} (${changesRead?.error ?? "the read returned no text"}); refusing rather than passing ${candidate.tag} over on a read error`,
      );
    const changelogRead = await readChangelog(peeled.commit);
    if (changelogRead?.ok !== true || typeof changelogRead.text !== "string")
      return refused(
        `could not read CHANGELOG.md at ${candidate.tag}'s commit ${peeled.commit.slice(0, 7)} (${changelogRead?.error ?? "the read returned no text"}); refusing rather than passing ${candidate.tag} over on a read error`,
      );
    const verdict = checkReleaseChanges({
      version: candidate.version,
      commit: peeled.commit,
      tagsRead: { ok: true, tags: tagsRead.tags },
      changesRead,
      commitsRead,
      changelogRead,
      previous: start,
    });
    const heading = checkChangelogHeading({
      version: candidate.version,
      commit: peeled.commit,
      changelogRead,
    });
    if (verdict.ok && heading.ok) start = candidate;
    else
      skipped.push({
        tag: candidate.tag,
        reason: passedOverReason({ changesRead, verdict, heading }),
      });
  }
  const previous = start;
  const commitsRead =
    previous === null ? null : await readCommits(previous.tag, commit);
  const changesRead = await readChanges(version, commit);
  const changelogRead = await readChangelog(commit);
  return checkReleaseChanges({
    version,
    commit,
    tagsRead,
    changesRead,
    commitsRead,
    changelogRead,
    previous,
    skippedTags: skipped,
  });
}

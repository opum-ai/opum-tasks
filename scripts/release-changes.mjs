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
//    "commits":[{"commit":"<7 hex digits>","task":"OTSK-760"}]}
//
// Every changes entry has exactly one of "line" and "notForUsers", not
// empty. A task may have several entries with "line", but not both kinds.
// The check reads the subjects of the commits in <previous release
// tag>..<commit> that touch src/, following the first parent only, and the
// task ids in them: OTSK-<n> and QCLI-<n>. Other words with a number, such
// as DEC-343, UTF-8 or SHA-256, are not task ids. It refuses when the file
// is missing though at least one commit touches src/, when a task of such a
// commit is not in the list (one message names every missing task, each
// with a line to paste into the file and the commit's subject), when a
// commit names no task (the way out is the file's "commits" list, because a
// landed subject cannot be changed), when a "line" does not stand in the
// section of this version of CHANGELOG.md at that commit, or in
// "## Unreleased" while that section does not exist yet, and when a task id
// stands in that changelog section itself, so the public changelog stays
// without task numbers. A read that fails (git, tags) is refused, never
// taken for "nothing to do". An entry whose task no commit names is a
// warning on stderr, not a refusal.
//
// Both call sites run the same function: the release gate
// (qualification/release-changelog-baseline.mjs --require) and
// scripts/publish-release.mjs main(). The previous tag comes from
// previousReleaseTag in publish-release.mjs, the same baseline the
// staleness comparison uses. Full explanation: the package-and-release
// runbook, step 5.

import { execFile as execFileCallback } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { changelogSection } from "./github-release.mjs";
import {
  previousReleaseTag,
  readChangelogAt,
  readReachableReleaseTags,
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

/** The comparable text of every non-blank line of a section body. */
function comparableLines(body) {
  return body
    .split("\n")
    .map((line) => comparable(line))
    .filter((line) => line !== "");
}

/**
 * The section a "line" must stand in: the section of this version, or
 * "## Unreleased" while that section does not exist yet (OTSK-770 AC2).
 * HTML comments are removed from the whole changelog first, so a section
 * that stands inside a comment is not found, and the fenced-heading rule of
 * changelogSection still applies. Null when neither section exists.
 */
function releaseSection(changelog, version) {
  const text = changelog.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  return (
    changelogSection(text, version) ?? changelogSection(text, "Unreleased")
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
 * every missing task in one message.
 */
export function checkReleaseChanges({
  version,
  commit,
  tagsRead,
  changesRead,
  commitsRead,
  changelogRead,
}) {
  const file = `changes/${version}.json`;
  const refused = (problem, previous = null) => ({
    ok: false,
    problem,
    message: null,
    previous,
    warnings: [],
  });
  if (tagsRead?.ok !== true || !Array.isArray(tagsRead.tags))
    return refused(
      `could not list release tags reachable from ${commit} (${tagsRead?.error ?? "the read returned no tags"}); refusing rather than assuming a baseline`,
    );
  const previous = previousReleaseTag(tagsRead.tags, version);
  if (previous === null)
    return refused(
      `no release tag reachable from ${commit} other than the release's own tag v${version}; the commit list compares against the newest earlier tag, and none exists, so refusing rather than comparing against nothing`,
    );
  if (commitsRead?.ok !== true || !Array.isArray(commitsRead.commits))
    return refused(
      `could not list the commits that touch src/ between ${previous.tag} and ${commit} (${commitsRead?.error ?? "the read returned no commits"}); refusing rather than assuming none exist`,
      previous,
    );
  const commits = commitsRead.commits;
  if (changesRead && changesRead.ok !== true && changesRead.missing === true) {
    if (commits.length === 0)
      return {
        ok: true,
        problem: null,
        message: `no commit touches src/ between ${previous.tag} and ${commit.slice(0, 7)}, so no ${file} is needed.`,
        previous,
        warnings: [],
      };
    return refused(
      `${file} is missing at ${commit} while ${commits.length} commit(s) touch(es) src/ since ${previous.tag}; add it with an entry for every task these commits name`,
      previous,
    );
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

  const required = [];
  const noIdCommits = [];
  for (const commitRow of commits) {
    const ids = taskIds(commitRow.subject);
    if (ids.length === 0) {
      const found = commitEntryFor(commitEntries, commitRow.hash);
      if (found === null) {
        noIdCommits.push(commitRow);
        continue;
      }
      if (found.entry.task) ids.push(found.entry.task);
      // A commits entry with "notForUsers" excuses the commit entirely.
      else continue;
    }
    for (const id of ids)
      required.push({
        task: id,
        subject: commitRow.subject,
        hash: commitRow.hash,
      });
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
  if (noIdCommits.length > 0) {
    const rows = noIdCommits.map(
      (row) => `  ${row.hash.slice(0, 7)} ${row.subject}`,
    );
    return refused(
      `${noIdCommits.length} commit(s) touch(es) src/ since ${previous.tag} and name no task id in their subject; list each in the "commits" field of ${file} (a landed subject cannot be changed):\n${rows.join("\n")}`,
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
  const standing = section === null ? [] : comparableLines(section.body);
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
      lines.length === 0
        ? `${file} at ${commit.slice(0, 7)} lists every task of the ${commits.length} commit(s) that touch src/ since ${previous.tag}, and no changelog lines to check.`
        : `${file} at ${commit.slice(0, 7)} lists every task of the ${commits.length} commit(s) that touch src/ since ${previous.tag}, and every line stands in the "${section.heading}" section of CHANGELOG.md.`,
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
 * first parent only, as { hash, subject } in git order. A git failure comes
 * back as `{ ok: false, error }`, never thrown and never read as "no
 * commits".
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
        "--format=%H%x09%s",
        `${previousTag}..${commit}`,
        "--",
        "src",
      ],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    return {
      ok: true,
      commits: stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .map((line) => {
          const tab = line.indexOf("\t");
          return {
            hash: tab === -1 ? line : line.slice(0, tab),
            subject: tab === -1 ? "" : line.slice(tab + 1),
          };
        }),
    };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return { ok: false, error: detail || "git log failed" };
  }
}

/**
 * Reads the tags, the src-touching commits, changes/<version>.json and
 * CHANGELOG.md at `commit` and returns the OTSK-770 verdict. Every read is
 * injectable and defaults to the real git one, like
 * requireReleaseChangelogBaseline; a previous tag is read before the commit
 * list because the range is named after it.
 */
export async function requireReleaseChanges({
  version,
  commit,
  cwd = root,
  readTags = () => readReachableReleaseTags(commit, { cwd }),
  readChangelog = () => readChangelogAt(commit, { cwd }),
  readChanges = () => readReleaseChangesFile(version, commit, { cwd }),
  readCommits = (previous) => readReleaseCommits(previous.tag, commit, { cwd }),
} = {}) {
  const tagsRead = await readTags();
  const previous =
    tagsRead?.ok === true && Array.isArray(tagsRead.tags)
      ? previousReleaseTag(tagsRead.tags, version)
      : null;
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
  });
}

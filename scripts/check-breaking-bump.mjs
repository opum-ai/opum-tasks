// A breaking CHANGELOG entry needs at least a minor version bump (QCLI-328).
//
// Motivating case: 0.6.2. Its CHANGELOG entry correctly called its
// normalized mutation envelopes a breaking change (QCLI-264/QCLI-265), and it
// shipped as a patch anyway. A consumer reading only the version number had
// no signal. The convention (a `### Changed (breaking)` heading) already
// existed. What was missing was a check of it against the chosen number. This
// is that check. It is ruled in opum-doc
// docs/adr/gate-release-prep-on-a-breaking-changelog-entry-at-a-patch-bump.md.
// Because Context and Tasks share one version (constitution Article 3 clause 1),
// a breaking entry in EITHER repository's CHANGELOG forces the pair to at
// least minor, including the side that "did not change functionally". So
// `--pair` also reads the peer's CHANGELOG (opum-ai/opum-context) by ref
// through the GitHub API and applies the same rule to its notes for the same
// version (QCLI-403). It fails closed: a CHANGELOG that cannot be read,
// offers neither a section for the version nor a NON-EMPTY Unreleased
// section, or carries an empty version section refuses rather than passing on
// nothing (OTSK-660, OTSK-686 N2). Notes-free template text -- HTML comments,
// the `_Nothing yet._` placeholder, bare list markers, rule lines (`---`,
// `***`, `___`) or headings alone -- is not notes either (OTSK-686 N3,
// OTSK-770 AC4).
// (History: the peer was opum-ai/lore-cli before the 2026-12 rebrand, and that
// frozen repository ran the mirror of this against quest-cli.)
//
// The quest-only form (no `--pair`) is the `breaking_bump` source gate and
// stays offline, because a network read in a required context makes it
// flaky. The pair form runs at release time instead: in release.yml beside
// the version-parity gate, and by hand during release prep.
//
// Which notes belong to the package.json version depends on where release
// prep has got to (see docs/runbooks/quest-cli-package-and-release.md):
//   - after step 5, `## <version>` exists and holds them;
//   - on the bump PR, before step 5, they are still under `## Unreleased`,
//     and the previous release is the first version heading in the file.
// Both states are checked, so the bump PR itself is where a patch-level
// number on a breaking section is refused.
//
//   node scripts/check-breaking-bump.mjs               # the package.json version
//   node scripts/check-breaking-bump.mjs --next 0.12.0 # release prep, before the bump
//   node scripts/check-breaking-bump.mjs --pair        # also the peer's CHANGELOG on its dev
//   node scripts/check-breaking-bump.mjs --pair --lore-ref dev --next 0.12.0
//   OPUM_CONTEXT_SHA=<40-hex> node scripts/check-breaking-bump.mjs --pair
//     # the same commit the version-parity gate read (OTSK-660 N2); --lore-ref wins
//     # if both are given

import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const root = fileURLToPath(new URL("..", import.meta.url));

/**
 * The peer whose CHANGELOG `--pair` reads: opum-ai/opum-context, the former
 * Lore renamed in the 2026-12 rebrand. `opum-ai/lore-cli` is its frozen
 * predecessor and is no longer updated, so reading it answered about a
 * repository nobody touches (OTSK-654). `dev` is the peer's default branch and
 * the branch its release line lives on; its `main` is only a seed commit with
 * no CHANGELOG.md. (History: before the rebrand the peer was lore-cli, read at
 * `main`.)
 */
export const LORE = Object.freeze({
  repository: "opum-ai/opum-context",
  ref: "dev",
});

/** The env var the release workflow passes the once-resolved peer commit in. */
export const LORE_SHA_ENV = "OPUM_CONTEXT_SHA";

/**
 * How a peer location is named: `repository@ref (sha)`, or `repository@sha`
 * when the ref IS the sha, so a once-resolved commit is never printed twice
 * (OTSK-686 N5).
 */
export function formatPeerLocation(repository, ref, sha) {
  if (!sha) return `${repository}@${ref}`;
  if (ref === sha) return `${repository}@${sha}`;
  return `${repository}@${ref} (${sha})`;
}

/**
 * The 40-hex commit the workflow resolved once and passed in LORE_SHA_ENV
 * (OTSK-660 N2), or null when it is unset. A set value that is not a 40-hex
 * commit SHA throws: a malformed pin is never silently ignored.
 */
export function loreRefFromEnvironment(environment = process.env) {
  const sha = environment[LORE_SHA_ENV];
  if (sha === undefined) return null;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha))
    throw new Error(
      `${LORE_SHA_ENV} must be a 40-hex commit SHA, got ${JSON.stringify(sha)}`,
    );
  return sha;
}

/**
 * The peer ref the pair check reads: an explicit --lore-ref wins, then the
 * once-resolved commit in the environment (OTSK-660 N2), then LORE.ref (dev).
 * A malformed environment value throws rather than falling back.
 */
export function pairLoreRef({ flagRef, environment = process.env } = {}) {
  if (flagRef !== undefined) return flagRef;
  return loreRefFromEnvironment(environment) ?? LORE.ref;
}

/** A `### ...` heading marked `(breaking)`, e.g. `### Changed (breaking)`. */
export const BREAKING_HEADING = /^###\s.*\(breaking\)/im;

// quest writes `## 1.4.0 - date` and `## Unreleased`; opum-context (formerly
// lore-cli) writes Keep a Changelog's bracketed `## [1.4.0] - date` and
// `## [Unreleased]`.
const VERSION_HEADING = /^## \[?(\d+\.\d+\.\d+)\]?(?:\s.*)?$/;
const UNRELEASED_HEADING = /^## \[?Unreleased\]?\s*$/;

function parse(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? match.slice(1, 4).map(Number) : null;
}

/** "major", "minor" or "patch" for the step from `previous` to `next`. */
export function bumpLevel(previous, next) {
  const [a, b] = [parse(previous), parse(next)];
  if (!a || !b) return null;
  if (a[0] !== b[0]) return "major";
  if (a[1] !== b[1]) return "minor";
  return "patch";
}

/**
 * The [start, end) character offsets of the HTML comment spans in `text`, an
 * unclosed comment running to the end, the same rule hasNotes strips by.
 */
function commentSpans(text) {
  const spans = [];
  let open = -1;
  for (const match of text.matchAll(/<!--|-->/g)) {
    if (match[0] === "<!--" && open === -1) open = match.index;
    else if (match[0] === "-->" && open !== -1) {
      spans.push([open, match.index + match[0].length]);
      open = -1;
    }
  }
  if (open !== -1) spans.push([open, text.length]);
  return spans;
}

/**
 * Every `## ` section, in file order, with its heading and body. Line endings
 * are normalised to LF first, so a CRLF CHANGELOG is read like an LF one --
 * without it a dated heading line ends in `\r` and matches no version. A
 * heading line that stands inside an HTML comment is not a section (OTSK-770
 * AC4): a commented-out heading must not hijack the notes of the section
 * that follows it.
 */
function sections(changelog) {
  const text = changelog.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const spans = commentSpans(text);
  const offsets = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const out = [];
  for (const [index, line] of lines.entries()) {
    const commented = spans.some(
      ([start, end]) => offsets[index] >= start && offsets[index] < end,
    );
    if (commented || !line.startsWith("## ")) continue;
    if (out.length) out[out.length - 1].end = index;
    out.push({ heading: line, start: index + 1, end: lines.length });
  }
  return out.map(({ heading, start, end }) => ({
    heading,
    version: VERSION_HEADING.exec(heading)?.[1] ?? null,
    body: lines.slice(start, end).join("\n"),
  }));
}

/**
 * True when a section body carries a line that is not blank, a heading, an
 * HTML comment (single-line or a multi-line block), a bare list marker, a
 * rule line (`---`, `***`, `___`; OTSK-770 AC4), or the `_Nothing yet._`
 * placeholder (OTSK-686 N3). Hidden comments, rule lines and empty template
 * scaffolding are not notes. A `TBD` note stays notes.
 */
export function hasNotes(body) {
  const withoutComments = body.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  return withoutComments.split("\n").some((line) => {
    const text = line.trim();
    if (text === "" || /^#{2,6}\s/.test(text)) return false;
    if (/^[-*+]$/.test(text)) return false;
    if (/^([-*_])\1{2,}$/.test(text)) return false;
    if (text === "_Nothing yet._") return false;
    return true;
  });
}

/**
 * Problems with releasing `version` given `changelog`, plus what was read,
 * so a caller can tell a clean answer from one that read nothing.
 */
export function breakingBumpProblems(
  changelog,
  version,
  { name = "CHANGELOG.md" } = {},
) {
  const all = sections(changelog);
  const versioned = all.filter((section) => section.version !== null);
  const problems = [];
  const own = versioned.findIndex((section) => section.version === version);
  let notes;
  let previous;
  let source;
  if (own !== -1) {
    notes = versioned[own];
    previous = versioned[own + 1]?.version ?? null;
    source = notes.heading;
    // OTSK-686 N2: a version heading with no notes is the same vacuous read
    // as an empty Unreleased section, on either side's CHANGELOG.
    if (!hasNotes(notes.body))
      problems.push(
        `${name} has an empty "${source}" section, so nothing was read for ${version}`,
      );
  } else {
    notes = all.find((section) => UNRELEASED_HEADING.test(section.heading));
    previous = versioned[0]?.version ?? null;
    source = notes?.heading ?? "## Unreleased";
    if (!notes)
      problems.push(
        `${name} has neither a "## ${version}" section nor a "## Unreleased" section to hold ${version}'s notes`,
      );
    // OTSK-660: an Unreleased section that holds no note is not notes. A gate
    // whose clean answer authorises a release must refuse when it read
    // nothing, and name what it looked for (OPAG-268).
    else if (!hasNotes(notes.body))
      problems.push(
        `${name} has no "## ${version}" section and its "${source}" section is empty, so nothing was read for ${version}`,
      );
  }
  const breaking = notes ? BREAKING_HEADING.test(notes.body) : false;
  const level = previous ? bumpLevel(previous, version) : null;
  if (breaking && previous === null)
    problems.push(
      `${source} carries a breaking heading, but no earlier version heading exists to compare ${version} with`,
    );
  if (breaking && level === "patch")
    problems.push(
      `${source} carries a breaking heading, but ${previous} -> ${version} is a patch bump; a breaking change needs at least a minor bump (QCLI-328; 0.6.2 shipped this way)`,
    );
  return {
    problems,
    version,
    previous,
    level,
    source,
    breaking,
    sectionsRead: all.length,
    versionSectionsRead: versioned.length,
  };
}

export async function checkBreakingBump({ directory = root, next } = {}) {
  const version =
    next ??
    JSON.parse(await readFile(join(directory, "package.json"), "utf8")).version;
  const changelog = await readFile(join(directory, "CHANGELOG.md"), "utf8");
  return breakingBumpProblems(changelog, version);
}

/**
 * The peer's (opum-ai/opum-context) CHANGELOG at `ref`, read at the commit the
 * ref resolves to, so the answer names exactly what was read even if the
 * branch moves. Every failure comes back as `text: null` with its cause, never
 * thrown and never defaulted.
 */
export async function readLoreChangelog({
  ref = LORE.ref,
  execFile: run = execFile,
} = {}) {
  let sha = null;
  try {
    const gh = async (args) =>
      (await run("gh", ["api", ...args], { maxBuffer: 16 * 1024 * 1024 }))
        .stdout;
    sha = (
      await gh([
        `repos/${LORE.repository}/commits/${encodeURIComponent(ref)}`,
        "--jq",
        ".sha",
      ])
    ).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      const answered = sha;
      sha = null;
      return {
        text: null,
        ref,
        sha,
        error: `the ref resolved to ${JSON.stringify(answered.slice(0, 80))}, not a commit`,
      };
    }
    const text = await gh([
      "-H",
      "Accept: application/vnd.github.raw",
      `repos/${LORE.repository}/contents/CHANGELOG.md?ref=${sha}`,
    ]);
    return { text, ref, sha };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
      .trim()
      .split("\n")[0];
    return { text: null, ref, sha, error: detail || "the read failed" };
  }
}

/**
 * The quest check plus the same rule over the peer's notes for the same
 * version (QCLI-403). Refuses on any problem either side reports, and on a
 * peer CHANGELOG that could not be read or holds no version section.
 */
export async function checkPairBreakingBump({
  directory = root,
  next,
  loreRef = LORE.ref,
  read = readLoreChangelog,
} = {}) {
  const quest = await checkBreakingBump({ directory, next });
  const loreRead = await read({ ref: loreRef });
  const where = formatPeerLocation(LORE.repository, loreRead.ref, loreRead.sha);
  const problems = quest.problems.map((problem) => `quest: ${problem}`);
  if (quest.sectionsRead === 0)
    problems.push(
      "quest: CHANGELOG.md has no ## sections; nothing was checked",
    );
  let lore = null;
  if (loreRead.text === null)
    problems.push(
      `lore: the CHANGELOG could not be read at ${where}: ${loreRead.error}. The pair check refuses rather than passing on nothing read`,
    );
  else {
    lore = breakingBumpProblems(loreRead.text, quest.version, {
      name: `opum-context's CHANGELOG.md at ${where}`,
    });
    if (lore.versionSectionsRead === 0)
      problems.push(
        `lore: the CHANGELOG at ${where} holds no parseable version section (${lore.sectionsRead} ## sections read), so there is nothing to compare ${quest.version} against`,
      );
    problems.push(
      ...lore.problems.map((problem) => `lore (${where}): ${problem}`),
    );
  }
  return {
    quest,
    lore,
    loreRef: loreRead.ref,
    loreSha: loreRead.sha,
    problems,
  };
}

/** One line saying what was read and what it decided. */
export function describe(result, label = "") {
  return (
    `${label}${result.version}: read ${result.sectionsRead} CHANGELOG sections; its notes are ${result.source}, ` +
    (result.breaking
      ? `which carries a breaking heading, and ${result.previous} -> ${result.version} is a ${result.level} bump.`
      : `with no breaking heading${result.level ? ` (${result.previous} -> ${result.version} is a ${result.level} bump)` : ""}.`)
  );
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const argv = process.argv.slice(2);
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at === -1 ? { given: false } : { given: true, value: argv[at + 1] };
  };
  const nextFlag = value("--next");
  const refFlag = value("--lore-ref");
  const pair = argv.includes("--pair");
  if (
    (nextFlag.given && (!nextFlag.value || !parse(nextFlag.value))) ||
    (refFlag.given &&
      (!pair || !refFlag.value || refFlag.value.startsWith("--")))
  ) {
    console.error(
      "usage: check-breaking-bump.mjs [--next <x.y.z>] [--pair [--lore-ref <ref>]]",
    );
    process.exit(2);
  }
  const next = nextFlag.value;
  if (pair) {
    let loreRef;
    try {
      loreRef = pairLoreRef({ flagRef: refFlag.value });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(2);
    }
    const result = await checkPairBreakingBump({ next, loreRef });
    if (result.problems.length) {
      console.error(
        "The pair's version bump does not match the CHANGELOGs:\n" +
          result.problems.map((problem) => `  - ${problem}`).join("\n"),
      );
      process.exit(1);
    }
    console.log(describe(result.quest, "quest "));
    console.log(
      `${describe(result.lore, "lore ")} Read at ${formatPeerLocation(LORE.repository, result.loreRef, result.loreSha)}.`,
    );
    process.exit(0);
  }
  const result = await checkBreakingBump({ next });
  if (result.sectionsRead === 0) {
    console.error("CHANGELOG.md has no ## sections; nothing was checked.");
    process.exit(1);
  }
  if (result.problems.length) {
    console.error(
      "The version bump does not match the CHANGELOG:\n" +
        result.problems.map((problem) => `  - ${problem}`).join("\n"),
    );
    process.exit(1);
  }
  console.log(describe(result));
}

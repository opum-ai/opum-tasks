// The one OTSK-770 rule for what an HTML comment is in a CHANGELOG, shared
// by every reader of sections, headings, notes, breaking headings and
// release notes (github-release.mjs, check-breaking-bump.mjs,
// release-changes.mjs through changelogSection).
//
// This lives in its own dependency-free file so check-breaking-bump.mjs can
// import it without dragging github-release.mjs's GitHub machinery along
// (its CLI test copies the script beside a fixture CHANGELOG and runs it
// with plain node).

/**
 * An opening fence, per CommonMark: up to three spaces of indent, then at
 * least three backticks or tildes, then the rest of the line. The character
 * and the run length are remembered, because a fence closes only on its own
 * character at at least that length (QCLI-407 / LCLI-639, agreed with
 * lore-cli -- both sides implement exactly this, so a change here is a
 * divergence to agree before landing).
 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Which lines of a document sit inside a fenced block, computed over the
 * WHOLE document before anything else is decided, so a fenced heading can
 * neither start nor end a section.
 *
 * Deliberate limit, agreed with lore-cli so neither side rediscovers it as an
 * omission: this implements the fence state and nothing else of CommonMark --
 * no indented-code-block interaction, no lazy continuation, no container or
 * list scoping. An unclosed fence runs to EOF.
 */
export function fencedLines(lines) {
  const fenced = new Array(lines.length).fill(false);
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    if (open === null) {
      const opening = FENCE_OPEN.exec(lines[i]);
      // A backtick fence's info string may not itself contain a backtick, so
      // "```a`b" opens nothing; tilde fences take any info string.
      if (!opening) continue;
      if (opening[1][0] === "`" && opening[2].includes("`")) continue;
      open = { char: opening[1][0], length: opening[1].length };
      fenced[i] = true;
      continue;
    }
    fenced[i] = true;
    const closing = new RegExp(`^ {0,3}${open.char}{${open.length},}[ \\t]*$`);
    if (closing.test(lines[i])) open = null;
  }
  return fenced;
}

/**
 * The one OTSK-770 comment rule itself: a comment starts on a line that
 * begins with at most three spaces and then `<!--`, OUTSIDE a fenced code
 * block, and runs to the first `-->` after it; the rest of the line holding
 * that `-->` belongs to the comment block too. Without a `-->` it runs to
 * the end of the file. `<!--` anywhere else -- inside a fence, in inline
 * code, after text -- is text, not a comment.
 *
 * Takes LF-normalised lines (every caller normalises first, as every reader
 * here already does) and returns a copy with every line inside a comment
 * block replaced by an empty string, so surviving lines keep their indices
 * and nothing outside a comment moves. A heading line inside a comment is
 * therefore not a heading, and the text of a comment never becomes notes.
 */
export function blankCommentLines(lines) {
  const fenced = fencedLines(lines);
  const blanked = lines.slice();
  let open = false;
  for (let i = 0; i < lines.length; i++) {
    if (open) {
      blanked[i] = "";
      if (lines[i].includes("-->")) open = false;
      continue;
    }
    if (!fenced[i] && /^ {0,3}<!--/.test(lines[i])) {
      open = true;
      blanked[i] = "";
      if (lines[i].includes("-->")) open = false;
    }
  }
  return blanked;
}

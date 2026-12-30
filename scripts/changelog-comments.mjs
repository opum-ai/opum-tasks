// The one OTSK-770 rule for what an HTML comment is in a CHANGELOG, shared
// by every reader of sections, headings, notes, breaking headings and
// release notes (github-release.mjs, check-breaking-bump.mjs,
// release-changes.mjs through changelogSection).
//
// ONE pass over the lines decides everything: a line is either ordinary
// text, inside a fenced code block, or inside an HTML comment -- never two
// of those at once. fencedLines and blankCommentLines come out of that same
// pass, so the two states cannot disagree: a fence mark inside a comment
// opens nothing, and a `<!--` inside a fence is text. Text behind the `-->`
// that closes a comment stays text (with a space in front, so it can never
// become a heading), because it reaches the public release.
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

/** A comment starts on a line that begins with at most three spaces. */
const COMMENT_START = /^ {0,3}<!--/;

/**
 * The text of a line after the comment it sits in closes, or null when the
 * line ends inside the comment (an unclosed comment runs to EOF). A comment
 * runs to the first `-->`; when the rest of the line again starts with
 * `<!--`, the comment goes on and the scan repeats.
 */
function commentRemainder(line) {
  let rest = line;
  while (true) {
    const end = rest.indexOf("-->");
    if (end === -1) return null;
    const after = rest.slice(end + 3);
    if (COMMENT_START.test(after)) {
      rest = after;
      continue;
    }
    return after;
  }
}

/**
 * One pass over LF-normalised lines: for every line, `fenced[i]` says
 * whether it sits inside a fenced code block and `blanked[i]` is what of it
 * is visible. A line inside a comment is blanked, except that text behind
 * the `-->` that closes the comment stays, with a space in front so it can
 * never become a heading. A line inside a fence keeps its bytes, comment
 * markers included. Both arrays come out of the SAME pass, so they can
 * never disagree about a fence mark inside a comment or a comment inside a
 * fence.
 *
 * Deliberate limit, agreed with lore-cli so neither side rediscovers it as
 * an omission: this implements the fence state and nothing else of
 * CommonMark -- no indented-code-block interaction, no lazy continuation,
 * no container or list scoping.
 */
export function commentAwareLines(lines) {
  const fenced = new Array(lines.length).fill(false);
  const blanked = lines.slice();
  let state = "text"; // "text" | "fence" | "comment"
  let fenceChar = "";
  let fenceLength = 0;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (state === "fence") {
      fenced[i] = true;
      if (new RegExp(`^ {0,3}${fenceChar}{${fenceLength},}[ \\t]*$`).test(line))
        state = "text";
      i += 1;
      continue;
    }
    if (state === "comment") {
      const remainder = commentRemainder(line);
      if (remainder === null) {
        blanked[i] = "";
      } else {
        blanked[i] = remainder === "" ? "" : ` ${remainder}`;
        state = "text";
      }
      i += 1;
      continue;
    }
    const opening = FENCE_OPEN.exec(line);
    // A backtick fence's info string may not itself contain a backtick, so
    // "```a`b" opens nothing; tilde fences take any info string.
    if (opening && !(opening[1][0] === "`" && opening[2].includes("`"))) {
      fenced[i] = true;
      fenceChar = opening[1][0];
      fenceLength = opening[1].length;
      state = "fence";
      i += 1;
      continue;
    }
    if (COMMENT_START.test(line)) {
      state = "comment";
      continue; // the same line is read again, now as the start of a comment
    }
    i += 1;
  }
  return { fenced, blanked };
}

/** Which lines sit inside a fenced code block, from the one shared pass. */
export function fencedLines(lines) {
  return commentAwareLines(lines).fenced;
}

/**
 * LF lines with every line inside a comment block blanked (text behind the
 * closing `-->` stays, with a space in front), from the one shared pass, so
 * surviving lines keep their indices and a heading line inside a comment is
 * not a heading.
 */
export function blankCommentLines(lines) {
  return commentAwareLines(lines).blanked;
}

/**
 * A line with its closed `<!-- ... -->` spans taken out, for comparison:
 * text that stands only inside a comment is not part of the line. A `<!--`
 * inside `inline code` stays, because it is code, not a comment; an
 * unclosed `<!--` drops the rest of the line.
 */
export function withoutInlineComments(line) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const backtick = line.indexOf("`", i);
    const comment = line.indexOf("<!--", i);
    if (comment === -1) {
      out += line.slice(i);
      break;
    }
    if (backtick !== -1 && backtick < comment) {
      const run = /^`+/.exec(line.slice(backtick))[0];
      const close = line.indexOf(run, backtick + run.length);
      if (close === -1) {
        out += line.slice(i);
        break;
      }
      out += line.slice(i, close + run.length);
      i = close + run.length;
      continue;
    }
    const close = line.indexOf("-->", comment + 4);
    if (close === -1) break;
    i = close + 3;
  }
  return out;
}

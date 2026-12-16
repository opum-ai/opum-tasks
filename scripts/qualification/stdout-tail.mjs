// OTSK-667 (prepublish report). A passing gate used to record only its command,
// so anything a gate printed to stdout -- the node-tar oracle's runtime line,
// for example -- was captured by execFile and discarded. The job log then had
// no evidence of what actually ran, and absence read as success. Keep a
// bounded tail of that stdout in the gate's report entry, plus how many lines
// the bound dropped, so the JSON report the job log prints carries it.

export const STDOUT_TAIL_CHARS = 4000;

function countLines(prefix) {
  if (prefix === "") return 0;
  const newlines = prefix.split("\n").length - 1;
  return prefix.endsWith("\n") ? newlines : newlines + 1;
}

/**
 * The last `limit` characters of `stdout`, starting at a line boundary so the
 * tail is whole lines, and the number of lines dropped before it. A stdout
 * that already fits comes back whole with nothing dropped.
 */
export function stdoutTail(stdout, limit = STDOUT_TAIL_CHARS) {
  const text = String(stdout ?? "");
  if (text.length <= limit) return { stdoutTail: text, stdoutLinesOmitted: 0 };
  const window = text.slice(-limit);
  const boundary = window.indexOf("\n");
  const tail = boundary === -1 ? window : window.slice(boundary + 1);
  const omitted = text.slice(0, text.length - tail.length);
  return { stdoutTail: tail, stdoutLinesOmitted: countLines(omitted) };
}

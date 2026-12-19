// Types for the bounded stdout tail recorded on a passing qualification gate.

export const STDOUT_TAIL_CHARS: number;

/**
 * The last `limit` characters of `stdout`, starting at the first line start
 * at or after `text.length - limit`; if there is none, or the only one is past
 * the end of the text, keeps the last `limit` characters, cutting mid-line,
 * and counts the partial line as omitted. Also returns the number of lines
 * dropped before the tail.
 */
export function stdoutTail(
  stdout: string | undefined | null,
  limit?: number,
): { stdoutTail: string; stdoutLinesOmitted: number };

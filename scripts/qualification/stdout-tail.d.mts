// Types for the bounded stdout tail recorded on a passing qualification gate.

export const STDOUT_TAIL_CHARS: number;

/**
 * The last `limit` characters of `stdout` (starting at a line boundary) and
 * the number of lines dropped before it.
 */
export function stdoutTail(
  stdout: string | undefined | null,
  limit?: number,
): { stdoutTail: string; stdoutLinesOmitted: number };

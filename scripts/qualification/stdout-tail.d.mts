// Types for the bounded stdout tail recorded on a passing qualification gate.

export const STDOUT_TAIL_CHARS: number;

/**
 * The last `limit` characters of `stdout` (starting at a line boundary when
 * the window contains one) and the number of lines dropped before it. When
 * no usable boundary exists the fallback cuts mid-line and counts the partial
 * line as omitted.
 */
export function stdoutTail(
  stdout: string | undefined | null,
  limit?: number,
): { stdoutTail: string; stdoutLinesOmitted: number };

/**
 * OTSK-762: when a decision was made. `decidedAt` is a full time in UTC. A
 * decision without it has an unknown date, never "not decided", and nothing
 * fills one in from elsewhere.
 */
import type { Decision } from "../../domain/planning/planning.ts";

// `main.ts` may import only application code.
export type { Decision };

/** A date, a time of day and a zone; seconds and their fraction are optional. */
const TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(?:Z|([+-])(\d{2}):(\d{2}))$/u;

export type GivenTime =
  | { readonly at: string }
  | { readonly problem: "unreadable" | "future" };

/** `--decided-at` as stored. The exact present is allowed. */
export function readDecidedAt(value: string, now: Date): GivenTime {
  const parts = TIME.exec(value);
  if (!parts) return { problem: "unreadable" };
  const [, year, month, day, hour, minute, second = "00", fraction = ""] =
    parts;
  const millisecond = fraction.slice(1, 4).padEnd(3, "0");
  const local = `${year}-${month}-${day}T${hour}:${minute}:${second}.${millisecond}Z`;
  const read = new Date(local);
  // `Date` rolls 30 February over to March; only a real time reads back.
  if (Number.isNaN(read.getTime()) || read.toISOString() !== local)
    return { problem: "unreadable" };
  const [sign, offsetHour, offsetMinute] = [parts[8], parts[9], parts[10]];
  if (Number(offsetHour) > 23 || Number(offsetMinute) > 59)
    return { problem: "unreadable" };
  const offset = sign
    ? (sign === "-" ? -1 : 1) *
      (Number(offsetHour) * 60 + Number(offsetMinute)) *
      60_000
    : 0;
  const utc = new Date(read.getTime() - offset);
  if (utc.getTime() > now.getTime()) return { problem: "future" };
  const stored = utc.toISOString();
  return stored.startsWith("-") ? { problem: "unreadable" } : { at: stored };
}

/**
 * The record a `decision create` (no `previous`) or `decision edit` stores.
 * `undefined` when a time was given and the resulting status can't have one.
 */
export function withDecidedAt(
  previous: Decision | undefined,
  next: Decision,
  given: string | undefined,
  now: Date,
): Decision | undefined {
  if (given !== undefined)
    return next.status === "accepted" || next.status === "superseded"
      ? { ...next, decidedAt: given }
      : undefined;
  // Only the step into `accepted` dates a decision. One that is already
  // accepted, or was before it was superseded, may be older than this
  // version: its date stays unknown.
  const accepts =
    next.status === "accepted" &&
    previous?.status !== "accepted" &&
    previous?.status !== "superseded";
  return accepts && next.decidedAt === undefined
    ? { ...next, decidedAt: now.toISOString() }
    : next;
}

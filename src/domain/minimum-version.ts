/**
 * OTSK-741: the lowest version that may write to a project, set by hand as
 * `[format] minimum` in `workspace.toml`.
 */
import { shownText } from "./records.ts";

/** The setting as a file holds it. */
export interface MinimumSetting {
  /** The file it was read from, as messages name it. */
  readonly file: string;
  /** Null when the setting is there but can't be read. */
  readonly minimum: string | null;
  /** Why the file as a whole can't be read, when that is the reason. */
  readonly cause?: TomlCause;
}

/** Why a file can't be read as TOML: a whole number beyond 2^53, which the
 * parser takes only in quotes, or anything else. */
export type TomlCause = "toml" | "number";

/** Why the running version may not write. `minimum` is null when the setting
 * isn't a full version; such a value is never shown. */
export type MinimumProblem = MinimumSetting;

const NUMBER = "(?:0|[1-9]\\d*)";
const IDENTIFIER = `(?:${NUMBER}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const FULL_VERSION = new RegExp(
  `^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
  "u",
);

function parts(version: string) {
  const match = FULL_VERSION.exec(version);
  if (!match) return undefined;
  return {
    core: [match[1], match[2], match[3]] as string[],
    pre: match[4]?.split(".") ?? [],
  };
}

const order = <T>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

/** Semver precedence of one identifier: numbers as numbers, below words. */
function identifierOrder(a: string, b: string): number {
  const numbers = [a, b].map((part) => /^\d+$/u.test(part));
  if (numbers[0] && numbers[1]) return order(BigInt(a), BigInt(b));
  if (numbers[0] !== numbers[1]) return numbers[0] ? -1 : 1;
  return order(a, b);
}

/** Semver order of two full versions. Build data after `+` is ignored. */
export function compareVersions(left: string, right: string): number {
  const a = parts(left);
  const b = parts(right);
  if (!a || !b) throw new Error("not a full version");
  for (let at = 0; at < 3; at += 1) {
    const found = identifierOrder(a.core[at] ?? "", b.core[at] ?? "");
    if (found !== 0) return found;
  }
  // A pre-release comes before its release.
  if (a.pre.length === 0 || b.pre.length === 0)
    return order(b.pre.length, 0) - order(a.pre.length, 0);
  for (let at = 0; at < Math.min(a.pre.length, b.pre.length); at += 1) {
    const found = identifierOrder(a.pre[at] ?? "", b.pre[at] ?? "");
    if (found !== 0) return found;
  }
  return order(a.pre.length, b.pre.length);
}

/** What stops `version` from writing, if anything does. */
export function unmetMinimum(
  setting: MinimumSetting | undefined,
  version: string,
): MinimumProblem | undefined {
  if (!setting) return undefined;
  const { file, minimum, cause } = setting;
  if (minimum === null || !parts(minimum))
    return { file, minimum: null, ...(cause ? { cause } : {}) };
  return compareVersions(version, minimum) < 0
    ? { file, minimum: shownText(minimum) }
    : undefined;
}

/** A write was refused for the project's minimum version. Nothing was
 * written. */
export class MinimumVersionError extends Error {
  constructor(readonly problem: MinimumProblem) {
    super("minimum_version");
  }
}

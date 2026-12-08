import { commandManifest } from "./command-contract.ts";
import type { DataDirectoryKind } from "../domain/data-directory.ts";
import {
  BOTH_PRESENT_READ_NOTICE,
  BOTH_PRESENT_WRITE_MESSAGE,
  LEGACY_ONLY_WRITE_MESSAGE,
} from "../domain/data-directory.ts";

/**
 * OTSK-600 / DEC-317 Q3 and (a9): a module that finds only a legacy directory,
 * or both directories, refuses to WRITE; reads are not refused ((a6) Q4 (i)).
 *
 * "Write" is the manifest's own `mutates` flag, so a new mutating command is
 * covered without touching this file. Four entries are exempt, each for a
 * stated reason:
 *   - `migrate`: it is the one command that runs ON a legacy or both-present
 *     directory, and it carries its own refusals (exit 5).
 *   - `init`, `init --reconfigure`: they have their own answer on a workspace
 *     that already has a directory ("already initialized"), and must stay
 *     reachable on one that has none.
 *   - `agents`: it writes agent instruction files, not the tracker store, and
 *     `agents --check` is read-only.
 * `cleanup` and `migration backlog apply` write only when confirmed/applied, so
 * `cleanup` without `--confirm` is a dry run and passes.
 */
/**
 * OTSK-601 activates the guard in the PR that converts the writers: every
 * writer now resolves its directory through the resolver, so a live guard
 * refuses only the states DEC-317 rules it must. DEC-317 (a9) condition 1: a
 * SOURCE constant only -- no environment variable, configuration or tracker
 * field sets it, as for the alias marker -- and condition 2: the 1.0.0
 * candidate must not be cut with it false, which
 * `test/otsk600-data-directory.test.ts` enforces by failing when it is off.
 */
export const LEGACY_WRITE_GUARD_ACTIVE = true;

const EXEMPT = new Set(["init", "init --reconfigure", "agents", "migrate"]);

/** Words of `argv` before the first flag, which is how the manifest names a
 * command ("task create", "migration backlog apply"). */
function words(argv: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const argument of argv) {
    if (argument.startsWith("-")) break;
    out.push(argument);
  }
  return out;
}

/** The manifest entry this invocation runs: the longest entry whose words are
 * a prefix of argv's, preferring a flagged entry only when its flag is given. */
export function manifestEntryFor(argv: readonly string[]) {
  const given = words(argv);
  let best: (typeof commandManifest.commands)[number] | undefined;
  let bestLength = -1;
  for (const entry of commandManifest.commands) {
    const parts = entry.name.split(" ");
    const entryWords = parts.filter((part) => !part.startsWith("-"));
    const entryFlags = parts.filter((part) => part.startsWith("-"));
    if (entryWords.some((word, index) => given[index] !== word)) continue;
    if (entryFlags.some((flag) => !argv.includes(flag))) continue;
    const length = entryWords.length * 2 + entryFlags.length;
    if (length > bestLength) {
      best = entry;
      bestLength = length;
    }
  }
  return best;
}

export function isWriteCommand(argv: readonly string[]): boolean {
  const entry = manifestEntryFor(argv);
  if (entry === undefined || !entry.mutates || EXEMPT.has(entry.name))
    return false;
  if (entry.name === "cleanup" && !argv.includes("--confirm")) return false;
  return true;
}

/** The refusal message when this invocation must not run, else null: a write on
 * a legacy-only directory (DEC-317 Q3) or with both present (DEC-317 (a9)).
 * Both are exit 6 `drift`. */
export function legacyOnlyWriteRefusal(
  argv: readonly string[],
  kind: DataDirectoryKind,
): string | null {
  if (!isWriteCommand(argv)) return null;
  if (kind === "legacy") return LEGACY_ONLY_WRITE_MESSAGE;
  if (kind === "both") return BOTH_PRESENT_WRITE_MESSAGE;
  return null;
}

/** Commands that need no workspace, so they never read a data directory. */
const NO_WORKSPACE = new Set([
  "manifest",
  "version",
  "help",
  "completion",
  "instructions",
  "instructions --list",
  "instructions <guide>",
]);

/** DEC-317 (a9): the one stderr line a READ prints when both directories exist,
 * else null. Never stdout. */
export function bothPresentReadNotice(
  argv: readonly string[],
  kind: DataDirectoryKind,
): string | null {
  const entry = manifestEntryFor(argv);
  if (kind !== "both" || entry === undefined) return null;
  // migrate carries its own both-present refusal (exit 5), which names both paths.
  if (
    isWriteCommand(argv) ||
    NO_WORKSPACE.has(entry.name) ||
    entry.name === "migrate"
  )
    return null;
  return BOTH_PRESENT_READ_NOTICE;
}

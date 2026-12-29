/**
 * OTSK-594 / DEC-317 (a2) Q8-ii: the legacy-alias marker.
 *
 * `browser` stays in the module binary but is enabled only for the
 * `@opum-ai/quest` alias, for the alias window. The alias launcher
 * (`npm/quest-alias/bin/quest.cjs`) prepends this token as the FIRST argument.
 * `runQuest` consumes it and strips it before any dispatch, so nothing after
 * that point sees it.
 *
 * Ruled by DEC-317 (a4). Condition 3 reads: "No ambient path (environment,
 * config or tracker) sets the marker; the alias launcher's reserved argv token
 * is the only supported route." The token is read from argv[0] and nowhere
 * else, and it is accepted only as the FIRST token; anywhere else it is an
 * ordinary unknown argument. A person CAN type it by hand: it gates a legacy
 * compatibility verb, not a security boundary, so a hand-typed token only
 * reproduces what the alias already offers. The token appears in neither the
 * help nor the manifest.
 *
 * The launcher is plain CommonJS and cannot import this file, so it repeats the
 * string; test/otsk594-quest-alias.test.ts asserts the two are equal.
 *
 * OTSK-592 removes this file, the gate in main.ts and the alias at the end of
 * the alias window.
 */
import { COMMAND_NAME, LEGACY_ALIAS_MARKER } from "../domain/command-name.ts";
export { COMMAND_NAME, LEGACY_ALIAS_MARKER };

/** Commands that exist only under the marker (Q8-ii conditions 1 and 2). */
export const LEGACY_ONLY_COMMANDS: readonly string[] = ["browser"];

/** Splits the marker off `input`; returns whether it was the first token. */
export function consumeLegacyMarker(input: readonly string[]): {
  readonly legacy: boolean;
  readonly argv: readonly string[];
} {
  return input[0] === LEGACY_ALIAS_MARKER
    ? { legacy: true, argv: input.slice(1) }
    : { legacy: false, argv: input };
}

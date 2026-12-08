/**
 * DEC-317 Q5: after the Quest -> Opum Tasks rebrand every environment
 * variable this module reads has an `OPUM_TASKS_*` primary. The pre-rebrand
 * `QUEST_*` name is still honoured until at least 2027-04-01 (the alias
 * window); when both are set the primary wins, and a run that reads only the
 * legacy name behaves identically but prints one deprecation line.
 *
 * The notice goes to stderr, never stdout: stdout carries the contract
 * envelope (`--json` included), so it must stay byte-identical whether the
 * caller used the primary or the legacy name.
 */

export const MODULE_ENV_PREFIX = "OPUM_TASKS_";
export const LEGACY_ENV_PREFIX = "QUEST_";

/** One notice per distinct legacy variable per process (DEC-317 Q5). */
const announced = new Set<string>();

/**
 * The value of `OPUM_TASKS_<suffix>` when set, else `QUEST_<suffix>` -- the
 * one place either name is read. A legacy-only read announces itself once on
 * stderr; a primary read, or one where neither is set, prints nothing.
 */
export function readModuleEnv(suffix: string): string | undefined {
  const primaryName = `${MODULE_ENV_PREFIX}${suffix}`;
  const primary = process.env[primaryName];
  if (primary !== undefined) return primary;
  const legacyName = `${LEGACY_ENV_PREFIX}${suffix}`;
  const legacy = process.env[legacyName];
  if (legacy === undefined) return undefined;
  announceDeprecation(legacyName, primaryName);
  return legacy;
}

function announceDeprecation(legacyName: string, primaryName: string): void {
  if (announced.has(legacyName)) return;
  announced.add(legacyName);
  process.stderr.write(
    `Warning: ${legacyName} is deprecated; use ${primaryName} instead (${legacyName} is honoured until at least 2027-04-01).\n`,
  );
}

/**
 * Test seam: forget which legacy names have been announced so a test can
 * observe the notice for more than one variable in one process. Production
 * callers never need it -- the notice is one per legacy name per process.
 * @internal
 */
export function resetModuleEnvNoticesForTest(): void {
  announced.clear();
}

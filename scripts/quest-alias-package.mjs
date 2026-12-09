// OTSK-594 / DEC-317 (a1) clause 1: what a well-formed @opum-ai/quest alias
// manifest is, at the version it claims. One function serves the source tree
// (version X), the staged tarball (X-rc.N) and the final tarball (X), so the
// version-parity refusal is the same rule everywhere.
//
// The pin must be EXACT and EQUAL to the alias's own version: the alias is
// published at the module's version, and an alias that depends on any other
// module version, a range, or a second package would install something other
// than the pair that was qualified. The substitution check in
// launcher-equivalence.mjs cannot see this alone: an rc alias pinning the
// FINAL version substitutes to the same bytes as the final alias, yet installs
// a module version that does not exist until promotion.
export const ALIAS_NAME = "@opum-ai/quest";
export const MODULE_NAME = "@opum-ai/tasks";

export function validateAliasManifest(manifest, ownVersion) {
  const problems = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    return ["the alias package.json is not an object"];
  if (manifest.name !== ALIAS_NAME)
    problems.push(
      `the alias is named ${JSON.stringify(manifest.name)}, expected ${ALIAS_NAME}`,
    );
  if (manifest.version !== ownVersion)
    problems.push(
      `the alias declares version ${JSON.stringify(manifest.version)}, expected ${ownVersion}`,
    );
  const bin = manifest.bin;
  if (
    !bin ||
    typeof bin !== "object" ||
    Array.isArray(bin) ||
    Object.keys(bin).join() !== "quest"
  )
    problems.push('the alias bin must be exactly {"quest": ...}');
  const dependencies = manifest.dependencies;
  const names =
    dependencies &&
    typeof dependencies === "object" &&
    !Array.isArray(dependencies)
      ? Object.keys(dependencies)
      : [];
  if (names.length !== 1 || names[0] !== MODULE_NAME)
    problems.push(
      `the alias must depend on ${MODULE_NAME} and nothing else, found ${JSON.stringify(names)}`,
    );
  else if (dependencies[MODULE_NAME] !== ownVersion)
    problems.push(
      `the alias pins ${MODULE_NAME} at ${JSON.stringify(dependencies[MODULE_NAME])}, expected exactly ${ownVersion}`,
    );
  for (const field of [
    "optionalDependencies",
    "peerDependencies",
    "devDependencies",
  ])
    if (manifest[field] !== undefined)
      problems.push(`the alias must not declare ${field}`);
  // DEC-331 item 5: access moves into the manifest so a publish line cannot
  // forget it; the flag stays on the command line as a belt.
  if (manifest.publishConfig?.access !== "public")
    problems.push(
      'the alias package.json must carry publishConfig: {"access": "public"} (DEC-331 item 5)',
    );
  return problems;
}

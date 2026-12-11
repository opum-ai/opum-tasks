// OTSK-631, constitution Article 3 clause 8 (DEC-305 (8); amendment ODOC-667,
// opum-ai/opum-doc#2347): while the alias window lasts, @opum-ai/quest carries
// X, publishes in the same release, and depends on exactly @opum-ai/tasks X.
// Clause 6's refusal covers it: the release workflow refuses when an alias's
// version or its exact module dependency differs from X.
//
// Read from THIS CHECKOUT, never the registry. The gate runs at the release tag
// on the tagged commit, and the X-rc.N spelling exists only inside the packed
// tarball: the committed manifest is at X and build-candidate-bundle.mjs
// substitutes the rc version after this point (DEC-317 (a1) item 1;
// build-candidate-bundle.mjs:314-330). So a strict equality here refuses drift
// without refusing the rc release.
//
// `validateAliasManifest` in ../quest-alias-package.mjs is the one rule for
// "well formed at the module version", shared with the source gate and the
// bundle builder, so this refuses by that rule rather than restating it.
//
//   node scripts/qualification/alias-parity.mjs --require

import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ALIAS_NAME,
  MODULE_NAME,
  validateAliasManifest,
} from "../quest-alias-package.mjs";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** The alias manifest, relative to the repository root. */
export const ALIAS_PATH = join("npm/quest-alias", "package.json");

/** The root manifest, relative to the repository root: the source of X. */
export const PACKAGE_PATH = "package.json";

/**
 * Pure verdict: X plus the alias manifest. Refuses rather than assumes when X
 * is absent, and otherwise defers to the shared rule.
 */
export function checkAliasParity({ version, manifest, source = ALIAS_PATH }) {
  if (typeof version !== "string" || version === "")
    return {
      ok: false,
      problem: `this checkout's ${PACKAGE_PATH} carries no version, and that file is the source of X; Article 3.8 refuses rather than assumes`,
    };
  const problems = validateAliasManifest(manifest, version);
  if (problems.length > 0)
    return {
      ok: false,
      problem: `${source} is not the ${ALIAS_NAME} alias for X=${version}: ${problems.join("; ")}; Article 3.8: the alias carries X and depends on ${MODULE_NAME} at exactly X, with no range, tag or prefix`,
    };
  return {
    ok: true,
    problem: null,
    message: `${ALIAS_NAME}@${version} pins ${MODULE_NAME}@${version} exactly (Article 3.8).`,
  };
}

/** Reads the alias manifest and returns the verdict. */
export async function requireAliasParity({
  version,
  read = async () => JSON.parse(await readFile(join(root, ALIAS_PATH), "utf8")),
  source = ALIAS_PATH,
} = {}) {
  let manifest;
  try {
    manifest = await read();
  } catch (error) {
    const detail = String(error?.message ?? error)
      .trim()
      .split("\n")[0];
    return {
      ok: false,
      problem: `${source} could not be read (${detail}); Article 3.8 refuses rather than assumes`,
    };
  }
  return checkAliasParity({ version, manifest, source });
}

async function main(argv) {
  if (!argv.includes("--require"))
    throw new Error("usage: alias-parity.mjs --require");
  const { version } = JSON.parse(
    await readFile(join(root, PACKAGE_PATH), "utf8"),
  );
  const verdict = await requireAliasParity({ version });
  if (!verdict.ok) {
    console.error(`Refusing to publish: ${verdict.problem}`);
    process.exit(1);
  }
  console.log(verdict.message);
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

#!/usr/bin/env node
// OTSK-615. stage-decision.mjs answers "is this version already live", and
// exit 3 is its skip signal. A skip is safe only when the LIVE bytes are the
// ones this release qualified: a version can be live and still be somebody
// else's tarball (a hand publish, a re-run against different bytes), and
// skipping without comparing would let the run report a clean skip over bytes
// no receipt ever bound.
//
// This compares npm's dist.integrity for the live version against the tarball
// in the downloaded candidate bundle -- the same whole-tarball comparison
// bundle-integrity.mjs makes (QCLI-368) -- and refuses on a mismatch or on an
// unreadable answer. "Live but unreadable" is a refusal, never a pass.
//
// Exit codes: 0 the live tarball is the bundle file, 1 mismatch or unreadable,
// 2 usage.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { registryHoldsTarball } from "./bundle-integrity.mjs";
import { parseSpec } from "./stage-decision.mjs";

/**
 * The comparison behind the alias's exit-3 skip. Returns the process exit
 * code, so the workflow can branch on it and the tests can drive every path
 * without a registry or a credential.
 */
export async function requireLiveTarball({
  spec,
  tarball,
  holds = registryHoldsTarball,
  log = console.log,
  error = (line) => console.error(`::error::${line}`),
}) {
  const parsed = parseSpec(spec);
  if (!parsed) {
    error(`"${spec}" is not <name>@<version>`);
    return 2;
  }

  const held = await holds(parsed.name, parsed.version, tarball);
  if (!held.ok) {
    error(
      held.actual == null
        ? `${spec} is live but npm returned no dist.integrity, so the bundle tarball ${tarball} cannot be matched. Refusing to skip a stage over bytes this release never qualified.`
        : `${spec} is live with ${held.actual}, but the bundle holds ${held.expected} (${tarball}). Refusing to skip a stage over bytes this release never qualified.`,
    );
    return 1;
  }
  log(
    `${spec} is live and serves ${tarball} byte for byte; skipping its stage is safe.`,
  );
  return 0;
}

async function main(argv) {
  const positional = argv.filter((arg) => !arg.startsWith("--"));
  if (positional.length !== 2) {
    console.error(
      "usage: require-live-tarball.mjs <name>@<version> <bundle-tarball>",
    );
    return 2;
  }
  return requireLiveTarball({ spec: positional[0], tarball: positional[1] });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

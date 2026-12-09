#!/usr/bin/env node
// DEC-331 G3: a release whose served version carries no provenance attestation
// fails. The check reads `dist.attestations` from the registry for every
// version the release just made live.
//
// A positive control is read IN THE SAME RUN. When the control has no
// attestations, the checker cannot see attestations at all -- an absent
// field, a changed output shape, a registry problem -- and a green result
// over the release is then unproven rather than good. Measured 2026-12-09:
// @opum-ai/lore@0.6.0 serves
// [{"url": ".../attestations/@opum-ai%2flore@0.6.0",
//   "provenance": {"predicateType": "https://slsa.dev/provenance/v1"}}]
//
// `npm view` can print an error document on stdout with a nonzero exit, so
// the exit status is checked before the output is parsed, never the parse
// alone.
//
// Usage:
//   node scripts/qualification/require-attestations.mjs \
//     --control "@opum-ai/lore@0.6.0" --require "<name>@<version>" [--require ...]

import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { REGISTRY_PINS } from "./registry-visibility.mjs";

const execFile = promisify(execFileCallback);

const defaultView = async (args) => {
  // Pinned like every other registry call in this directory (QCLI-400).
  const { stdout } = await execFile("npm", [...REGISTRY_PINS, ...args]);
  return stdout;
};

async function readAttestations(spec, view) {
  let stdout;
  try {
    stdout = await view([
      "view",
      spec,
      "dist.attestations",
      "--json",
      "--silent",
    ]);
  } catch (thrown) {
    return {
      ok: false,
      problem: thrown instanceof Error ? thrown.message : String(thrown),
    };
  }
  if (!stdout || stdout.trim() === "")
    return {
      ok: false,
      problem: "the registry returned no dist.attestations field",
    };
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, problem: "dist.attestations was not JSON" };
  }
  const present = Array.isArray(parsed)
    ? parsed.length > 0
    : Boolean(parsed) &&
      typeof parsed === "object" &&
      Object.keys(parsed).length > 0;
  return present
    ? { ok: true }
    : { ok: false, problem: "dist.attestations is empty" };
}

/**
 * Returns 0 only when every required version AND the control carry
 * attestations; 1 otherwise. Every path is injectable so the tests need no
 * registry.
 */
export async function checkAttestations({
  required,
  control,
  view = defaultView,
  log = console.log,
  error = console.error,
}) {
  let failed = false;
  for (const spec of required) {
    const result = await readAttestations(spec, view);
    if (result.ok) {
      log(`${spec}: dist.attestations present`);
    } else {
      failed = true;
      error(
        `${spec} has no dist.attestations (${result.problem}); DEC-331 G3 fails a release whose served version carries no provenance attestation.`,
      );
    }
  }
  const controlResult = await readAttestations(control, view);
  if (!controlResult.ok) {
    error(
      `the positive control ${control} has no dist.attestations (${controlResult.problem}). The control is read in the same run so a checker that cannot see attestations fails rather than passing everything it cannot see.`,
    );
    return 1;
  }
  log(`${control}: positive control passed`);
  return failed ? 1 : 0;
}

async function main(argv) {
  const values = (flag) =>
    argv.reduce(
      (out, arg, index) =>
        arg === flag && argv[index + 1] ? [...out, argv[index + 1]] : out,
      [],
    );
  const required = values("--require");
  const control = values("--control")[0];
  if (required.length === 0 || !control) {
    console.error(
      "usage: require-attestations.mjs --control <name>@<version> --require <name>@<version> [--require ...]",
    );
    return 2;
  }
  return checkAttestations({ required, control });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

#!/usr/bin/env node
// DEC-331 item 4 finalize gate (OTSK-614): after the operator approves the
// alias, every one of the eight packages must read this release on `latest`.
//
// It reads the consumer-shaped dist-tag endpoint over plain HTTPS with no
// credential and no npmrc -- a different client from the one that wrote the
// tags -- because a writer's own read is not evidence a consumer sees it
// (registry-visibility.mjs, QCLI-299). npm's read API lags its writes, so a
// mismatch is RETRIED; an unreadable tag set is retried too and then refused,
// because "could not read" and "not moved" are different facts and neither is
// a pass.
//
// Usage:
//   node scripts/qualification/require-latest.mjs --version <x.y.z> \
//     [--attempts N] [--delay-ms N]
//
// Exit codes: 0 latest reads this version on all eight, 1 refuse, 2 usage.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  PROMOTE_TAG,
  readDistTags,
  RELEASE_PACKAGES,
} from "../promote-release.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Polls every package's `latest` until all eight read `version`, or the
 * attempts run out. Returns the per-package state either way so a refusal
 * names what it saw rather than only that something was wrong.
 */
export async function requireLatest({
  version,
  packages = RELEASE_PACKAGES,
  tag = PROMOTE_TAG,
  attempts = 12,
  delayMs = 15_000,
  readTags = readDistTags,
  sleepFn = sleep,
  log = console.log,
  error = console.error,
}) {
  let state = new Map();
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    state = new Map();
    for (const name of packages) {
      try {
        const tags = await readTags(name);
        state.set(name, {
          ok: tags[tag] === version,
          actual: tags[tag] ?? null,
        });
      } catch (thrown) {
        state.set(name, {
          ok: false,
          actual: null,
          error: thrown instanceof Error ? thrown.message : String(thrown),
        });
      }
    }
    const wrong = packages.filter((name) => !state.get(name).ok);
    if (!wrong.length) {
      log(
        `${tag} reads ${version} on all ${packages.length} packages (after ${attempt} check(s)).`,
      );
      return { ok: true, state };
    }
    if (attempt < attempts) {
      log(
        `${wrong.length} package(s) do not read ${version} on ${tag} yet (attempt ${attempt}/${attempts}); retrying in ${delayMs}ms.`,
      );
      await sleepFn(delayMs);
    }
  }
  error(
    `Refusing to finalize ${version}: ${tag} does not read it on every package.`,
  );
  for (const name of packages) {
    const entry = state.get(name);
    if (!entry) continue;
    if (entry.ok) error(`  - ${name}: ${tag} reads ${version}`);
    else if (entry.error)
      error(`  - ${name}: dist-tags unreadable (${entry.error})`);
    else
      error(
        `  - ${name}: ${tag} reads ${JSON.stringify(entry.actual)}, not ${version}`,
      );
  }
  error(
    "Nothing here is repaired automatically: a dist-tag move is a deliberate act. Fix the cause, then dispatch this phase again.",
  );
  return { ok: false, state };
}

async function main(argv) {
  const usage =
    "usage: require-latest.mjs --version <x.y.z> [--attempts N] [--delay-ms N]";
  const flag = (name, fallback) => {
    const index = argv.indexOf(name);
    const value = index === -1 ? undefined : argv[index + 1];
    if (value === undefined || value.startsWith("--")) return fallback;
    return value;
  };
  const version = flag("--version");
  if (!version) {
    console.error(usage);
    return 2;
  }
  const attempts = Number(flag("--attempts", "12"));
  const delayMs = Number(flag("--delay-ms", "15000"));
  if (
    !Number.isInteger(attempts) ||
    attempts < 1 ||
    !Number.isFinite(delayMs)
  ) {
    console.error(usage);
    return 2;
  }
  const verdict = await requireLatest({ version, attempts, delayMs });
  return verdict.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

#!/usr/bin/env node
// DEC-331 (a7), OTSK-630: the stage PLAN, computed in a secret-free job so the
// credential job needs no repository code.
//
// release.yml's publish job used to run stage-decision.mjs and read
// package-metadata.json from a checkout, in the job that holds the stage token.
// Under B the credential job has no checkout, so everything that needs the
// repository runs here, in the `plan` job, and reaches the credential job only
// as the plan this prints: one JSON array of {spec, sha256, sha512}, in stage
// order (the six platforms, then the launcher).
//
// What stays out of here: `npm stage list` needs the stage token, so the
// "already staged" refusal runs inline in the credential job. This script does
// the half that needs none: the 0.0.0 stub must exist and the version must not
// already be live (stage-decision.mjs decideStage, with its staged-list half
// replaced by an empty list).
//
// Each tarball is hashed here and cross-checked against the PRODUCER's own
// tarballs/sha256.txt, which build-candidate-bundle.mjs wrote when it packed
// them. The credential job repeats both comparisons against the bytes it
// downloads itself, so a plan that disagrees with the producer is refused at
// both ends.
//
// Exit codes: 0 plan printed, 1 refuse, 2 usage.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { tarballName } from "./e2e-receipt.mjs";
import { REQUIRED_PLATFORMS } from "./native-execution-receipt.mjs";
import { decideStage } from "./stage-decision.mjs";

/** The staged specs in stage order: six platforms at `version`, then the launcher. */
export function stageSpecs(version, launcherVersion) {
  return [
    ...REQUIRED_PLATFORMS.map((platform) => ({
      name: `@opum-ai/tasks-${platform}`,
      version,
    })),
    { name: "@opum-ai/tasks", version: launcherVersion },
  ];
}

const sha = (algorithm, bytes) =>
  createHash(algorithm).update(bytes).digest("hex");

/** Parse `<sha256>  <file>` lines into a Map(file -> sha256). */
export function parseSha256Lines(text) {
  const rows = new Map();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (!match)
      throw new Error(`unreadable sha256.txt line ${JSON.stringify(line)}`);
    rows.set(match[2], match[1]);
  }
  return rows;
}

/**
 * The plan. `decide` is true on a real stage: each spec then goes through
 * decideStage and an already-live one is dropped. On a dry run no registry is
 * read, as before.
 */
export async function buildPlan({
  bundleDir,
  version,
  launcherVersion,
  decide,
  decideStageFn = decideStage,
  log = (line) => console.error(line),
}) {
  const tarballs = join(bundleDir, "tarballs");
  const producer = parseSha256Lines(
    await readFile(join(tarballs, "sha256.txt"), "utf8"),
  );
  const plan = [];
  for (const { name, version: specVersion } of stageSpecs(
    version,
    launcherVersion,
  )) {
    const spec = `${name}@${specVersion}`;
    const file = tarballName(name, specVersion);
    const bytes = await readFile(join(tarballs, file));
    const sha256 = sha("sha256", bytes);
    if (producer.get(file) !== sha256)
      throw new Error(
        `${file}: the bundle's own sha256.txt says ${producer.get(file) ?? "nothing"} but the bytes hash to ${sha256}; refusing`,
      );
    if (decide) {
      const code = await decideStageFn({
        spec,
        log,
        listStages: async () => ({
          supported: true,
          entries: [],
          problem: null,
        }),
      });
      if (code === 3) {
        log(`${spec} is already live; leaving it out of the plan`);
        continue;
      }
      if (code !== 0) throw new Error(`${spec}: stage decision exited ${code}`);
    }
    plan.push({ spec, sha256, sha512: sha("sha512", bytes) });
  }
  return plan;
}

async function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  const bundleDir = flag("--bundle");
  const version = flag("--version");
  const launcherVersion = flag("--launcher");
  const mode = flag("--mode");
  if (
    !bundleDir ||
    !version ||
    !launcherVersion ||
    !["decide", "dry"].includes(mode ?? "")
  ) {
    console.error(
      "usage: stage-plan.mjs --bundle <dir> --version <v> --launcher <v> --mode decide|dry",
    );
    return 2;
  }
  try {
    const plan = await buildPlan({
      bundleDir,
      version,
      launcherVersion,
      decide: mode === "decide",
    });
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return 0;
  } catch (thrown) {
    console.error(
      `::error::${thrown instanceof Error ? thrown.message : String(thrown)}`,
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

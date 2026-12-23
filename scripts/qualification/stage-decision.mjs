#!/usr/bin/env node
// DEC-331 (a1)(1): a re-run must refuse to re-stage a version that is already
// staged, because a staged version can only be approved or rejected on
// npmjs.com -- staging it again would either fail or, worse, look like a
// fresh stage of bytes nobody approved.
//
// The check is the PACKAGE-LEVEL list, matched by version. npm 12.2.3 rejects
// a version specifier outright ("Version specifiers are not supported for
// listing staged packages", measured 2026-12-09), so `npm stage list
// <name>@<version>` can never pass; `npm stage list <name>` is the form that
// works, and its entries carry `version` (registry-visibility.mjs's
// classifyVersion already matches on it).
//
// A PUBLIC PACKUMENT E404 is a REFUSAL, not a first publication. DEC-325 has
// the operator publish 0.0.0 stubs for the launcher and its six platform
// packages before G1, so every release name must exist before any stage; a
// missing name is a setup defect to name, not a risk to take. This also
// closes the re-run hole an "E404 means brand new" rule would open: after the
// first stage of a new name and before approval the public packument is still
// absent, yet a version IS staged.
//
// An unreadable list is a REFUSAL, never an empty list: "could not read" and
// "nothing is staged" are different facts and only one is safe to act on.
//
// The liveness read (OTSK-615) follows the same rule. Only the MEASURED
// not-live answer -- E404, or a successful read that prints nothing -- is
// evidence that a version is not live. Any other `npm view` failure is a
// registry that could not be read: a 5xx, an auth failure or a malformed
// answer all read identically to a genuine 404 if they are collapsed into
// "not live", and that opens the stage path on an unknown state. They refuse
// here, naming the error, instead.
//
// `--without-staged-list` runs only the token-free half: the 0.0.0 stub check
// and the liveness read, with an EMPTY staged list. release-verify.yml's
// secret-free prepare job uses it, because `npm stage list` needs the stage
// token that only the credential job holds; that job repeats the staged-list
// refusal inline against the very bytes it downloads (OTSK-630 PR 2, the same
// split stage-plan.mjs makes).
//
// Exit codes: 0 stage it, 3 already live so skip it, 1 refuse, 2 usage.

import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { REGISTRY_PINS, readStageList } from "./registry-visibility.mjs";

const execFile = promisify(execFileCallback);

const defaultView = async (args) => {
  // Pinned like every other registry call in this directory (QCLI-400): a
  // configured @opum-ai:registry must not divert the read.
  const { stdout } = await execFile("npm", [...REGISTRY_PINS, ...args]);
  return stdout;
};

/** `@scope/name@1.2.3` -> { name, version }; null when it is not a spec. */
export function parseSpec(spec) {
  const at = spec.lastIndexOf("@");
  if (at <= 0 || at === spec.length - 1) return null;
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

const isNotFound = (thrown) =>
  /\bE404\b|404 Not Found/.test(
    `${thrown?.stdout ?? ""}\n${thrown?.stderr ?? ""}`,
  );

/**
 * The error text a refusal carries. execFile's `Error.message` is
 * "Command failed: npm ..." and names no cause, so the npm error code on
 * stderr is lifted out: a 5xx, an auth failure and a network timeout must be
 * tellable apart in the log, not all read as "boom" (OTSK-615).
 */
const describeFailure = (thrown) => {
  const stderr = typeof thrown?.stderr === "string" ? thrown.stderr : "";
  const code = stderr.match(/\bcode (E[A-Z0-9]+)\b/)?.[1];
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  return code ? `${code}: ${message}` : message;
};

/**
 * The decision for one package@version. Returns the process exit code, so the
 * workflow can branch on it and the tests can drive every path without a
 * registry or a credential.
 */
export async function decideStage({
  spec,
  listStages = readStageList,
  view = defaultView,
  log = console.log,
  error = (line) => console.error(`::error::${line}`),
}) {
  const parsed = parseSpec(spec);
  if (!parsed) {
    error(`"${spec}" is not <name>@<version>`);
    return 2;
  }

  // DEC-325: the 0.0.0 stubs exist before any stage, so a missing name is a
  // setup defect. It is also the only safe reading of E404 -- after a first
  // stage and before approval the packument is still E404 while a version IS
  // staged.
  // No --silent: npm suppresses the E404 stderr with it, leaving an empty
  // failure that isNotFound cannot read and must refuse.
  try {
    await view(["view", parsed.name, "version"]);
  } catch (thrown) {
    if (isNotFound(thrown)) {
      error(
        `${parsed.name} has no 0.0.0 stub; DEC-325 requires the stubs (the launcher and its six platform packages) to exist before any stage.`,
      );
      return 1;
    }
    error(
      `could not read the public packument for ${parsed.name} (${describeFailure(thrown)}). Refusing.`,
    );
    return 1;
  }

  const listed = await listStages(parsed.name);
  if (!listed.supported) {
    error(
      `could not read the staged list for ${spec}: ${listed.problem}. Refusing rather than risk re-staging an already-staged version.`,
    );
    return 1;
  }
  const match = listed.entries.find(
    (entry) => entry?.version === parsed.version,
  );
  if (match) {
    error(
      `${spec} is already staged (stage ${match.id ?? match.stageId ?? "<unreadable id>"}). The operator approves or rejects it on npmjs.com (Staged Packages); a re-run must not stage it again.`,
    );
    return 1;
  }

  let live;
  try {
    const stdout = await view(["view", spec, "version"]);
    // A successful read that prints nothing is npm's not-live form; so is
    // E404 (below). Nothing else is: an unread answer is not an absent one.
    live = stdout.trim().length > 0 && stdout.trim() !== "undefined";
  } catch (thrown) {
    // The packument read above proved the NAME exists, so an E404 here is the
    // VERSION missing -- the normal pre-publish answer. Any other failure is
    // not evidence of absence and must not open the stage path.
    if (!isNotFound(thrown)) {
      error(
        `could not read whether ${spec} is live (${describeFailure(thrown)}). Refusing rather than staging a version whose liveness is unknown.`,
      );
      return 1;
    }
    live = false;
  }
  if (live) {
    log(`skip ${spec}: already live on the registry`);
    return 3;
  }
  log(`stage ${spec}: nothing staged and nothing live`);
  return 0;
}

/** The token-free staged-list half: nothing is claimed to be staged. */
export const noStagedList = async () => ({ supported: true, entries: [] });

async function main(argv) {
  const spec = argv.find((arg) => !arg.startsWith("--"));
  if (!spec) {
    console.error(
      "usage: stage-decision.mjs <name>@<version> [--without-staged-list]",
    );
    return 2;
  }
  return decideStage({
    spec,
    ...(argv.includes("--without-staged-list")
      ? { listStages: noStagedList }
      : {}),
  });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

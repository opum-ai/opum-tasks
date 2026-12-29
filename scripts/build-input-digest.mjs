import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MARKER_PREFIX = "opum-tasks-build-inputs.v1.sha256.";
export const CARRY_BUILD_DIGEST_OPTION = "--carry-build-digest";
const SOURCE_DIRECTORY = "src";
const ENTRY_POINT = "src/cli/main.ts";
const CHECKSUM_MAP = "taskPlatformPackages";
export const INPUT_FILES = Object.freeze([
  "bun.lock",
  "bunfig.toml",
  "scripts/build-input-digest.mjs",
  "scripts/build-platform-packages.mjs",
  "scripts/derive-build-version.ts",
  "tsconfig.json",
]);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function git(directory, args, input = "") {
  return execFileSync("git", args, {
    cwd: directory,
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** package.json without the one map the build itself writes. */
export function canonicalPackage(text) {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(JSON.parse(text)).filter(([key]) => key !== CHECKSUM_MAP),
    ),
  );
}

/** The marker for `commit`, read from git objects only. */
export function buildInputMarker({ directory, commit, bunVersion }) {
  const manifest = git(directory, ["show", `${commit}:package.json`]).toString(
    "utf8",
  );
  const pin = /^bun@(\d+\.\d+\.\d+)$/.exec(
    JSON.parse(manifest).packageManager ?? "",
  )?.[1];
  if (!pin)
    throw new Error(
      `package.json at ${commit} pins no exact bun version in packageManager`,
    );
  const entries = git(directory, [
    "ls-tree",
    "-r",
    "-z",
    "--full-tree",
    commit,
    "--",
    SOURCE_DIRECTORY,
    ...INPUT_FILES,
  ])
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const match = /^(?:100644|100755) blob ([0-9a-f]+)\t(.+)$/.exec(line);
      if (!match)
        throw new Error(`a build input is not a regular file: ${line}`);
      return { oid: match[1], path: match[2] };
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const missing = [ENTRY_POINT, ...INPUT_FILES].filter(
    (path) => !entries.some((entry) => entry.path === path),
  );
  if (missing.length)
    throw new Error(`build inputs missing at ${commit}: ${missing.join(", ")}`);

  const batch = git(
    directory,
    ["cat-file", "--batch"],
    entries.map((entry) => `${entry.oid}\n`).join(""),
  );
  const hash = createHash("sha256");
  hash.update(`bun ${bunVersion ?? pin}\n`);
  hash.update(`${sha256(canonicalPackage(manifest))}  package.json\n`);
  let offset = 0;
  for (const { oid, path } of entries) {
    const headerEnd = batch.indexOf(10, offset);
    const [found, type, size] = batch
      .toString("latin1", offset, headerEnd)
      .split(" ");
    if (found !== oid || type !== "blob")
      throw new Error(`could not read ${path} at ${commit}`);
    const end = headerEnd + 1 + Number(size);
    hash.update(`${sha256(batch.subarray(headerEnd + 1, end))}  ${path}\n`);
    offset = end + 1;
  }
  return `${MARKER_PREFIX}${hash.digest("hex")}`;
}

/** Input paths whose working copy is not what HEAD holds. */
export function workingTreeDrift({ directory }) {
  const changed = git(directory, [
    "--no-optional-locks",
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignored=matching",
    "--",
    SOURCE_DIRECTORY,
    ...INPUT_FILES,
  ])
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3));
  const committed = git(directory, ["show", "HEAD:package.json"]).toString(
    "utf8",
  );
  const onDisk = readFileSync(join(directory, "package.json"), "utf8");
  if (canonicalPackage(committed) !== canonicalPackage(onDisk))
    changed.push("package.json");
  return changed;
}

/**
 * What a build embeds. null means the program will report nothing.
 *
 * The digest is carried ONLY when the build was explicitly given
 * --carry-build-digest AND QUEST_RELEASE_BUILD=1 (opum-doc's ruling). It is
 * never inferred from a CI environment variable: many tools set those, and a
 * local build's node_modules is not checked against bun.lock. The compiler
 * must be the running Bun, whose version the digest records; a foreign
 * compiler refuses rather than naming a version it did not use.
 */
export function markerForBuild({
  directory,
  bunVersion,
  carryBuildDigest = false,
  releaseBuild = false,
  foreignRuntime = false,
  foreignCompiler = false,
  warn = console.warn,
}) {
  if (!carryBuildDigest) {
    warn(
      foreignRuntime
        ? "This build uses QUEST_BUN_TARGETS_DIR (a foreign Bun runtime), so it reports no build digest and cannot be packed."
        : `This build reports no build digest and cannot be packed: it was not given ${CARRY_BUILD_DIGEST_OPTION}.`,
    );
    return null;
  }
  if (!releaseBuild)
    throw new Error(
      `refusing ${CARRY_BUILD_DIGEST_OPTION} without QUEST_RELEASE_BUILD=1: the build digest is carried only by a release build`,
    );
  if (foreignRuntime)
    throw new Error(
      `refusing ${CARRY_BUILD_DIGEST_OPTION} with QUEST_BUN_TARGETS_DIR: a program compiled with another Bun runtime cannot be packed`,
    );
  if (foreignCompiler)
    throw new Error(
      `refusing ${CARRY_BUILD_DIGEST_OPTION} when npm_execpath names another program than the running Bun: the digest records the running Bun's version, and that program is the compiler`,
    );
  let reason;
  try {
    const drift = workingTreeDrift({ directory });
    if (drift.length === 0)
      return buildInputMarker({ directory, commit: "HEAD", bunVersion });
    reason = `the working tree differs from HEAD in ${drift.join(", ")}`;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  throw new Error(`refusing a release build: ${reason}`);
}

/** Find the marker in a program's bytes, as 8-bit or UTF-16 text. */
export function readProgramMarker(bytes) {
  const markers = [];
  let malformed = 0;
  for (const [encoding, width] of [
    ["latin1", 1],
    ["utf16le", 2],
  ]) {
    const needle = Buffer.from(MARKER_PREFIX, encoding);
    let at = bytes.indexOf(needle);
    while (at !== -1) {
      const start = at + needle.length;
      const hex = bytes.subarray(start, start + 64 * width).toString(encoding);
      // The prefix also appears in the CLI's own help and guide text, which
      // is compiled into the binary. A suffix that does not even begin with an
      // alphanumeric character (the docs put the prefix in a code span, plain
      // or backslash-escaped) is a mention, not a malformed digest.
      if (/^[0-9a-f]{64}$/.test(hex)) markers.push(`${MARKER_PREFIX}${hex}`);
      else if (/^[0-9A-Za-z]$/.test(hex[0] ?? "")) malformed += 1;
      at = bytes.indexOf(needle, start);
    }
  }
  if (malformed > 0)
    return { marker: null, problem: "carries a malformed build digest" };
  if (markers.length === 0)
    return { marker: null, problem: "reports no build digest" };
  if (markers.length > 1)
    return {
      marker: null,
      problem: `carries ${markers.length} build digests, expected exactly one`,
    };
  return { marker: markers[0], problem: null };
}

/** One sentence saying why a program is refused, or null. */
export function programProblem({ bytes, expected, printed }) {
  const { marker, problem } = readProgramMarker(bytes);
  if (problem) return problem;
  if (marker !== expected)
    return `was built from other inputs: it reports ${marker}, expected ${expected}`;
  if (printed !== undefined && printed !== marker)
    return `prints ${printed} but carries ${marker}`;
  return null;
}

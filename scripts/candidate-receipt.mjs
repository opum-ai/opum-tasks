// The candidate receipt for the pack-only release mode (DEC-317 (a13) item 2).
//
// One candidate contract covers all three module repositories: a pack-only run
// is dispatched from a NAMED BRANCH REF with no tag, packs that commit's
// tarballs, and records what it packed in `candidate-receipt.json` beside the
// `candidate-tarballs` artifact. A later qualification binds the receipt, not
// the run: any re-pack is a new candidate at N+1 and voids the earlier one.
//
// The receipt records, for every tarball it names, an integrity of
// `sha512-<base64>` computed HERE from the bytes of the file that is uploaded.
// generateReceipt() writes the receipt and then re-reads it and re-hashes every
// file it names, so a digest that does not match its file refuses the run
// rather than shipping a receipt a consumer cannot trust. verifyReceipt() is
// the same check exposed for a separate workflow step.
//
// OTSK-667 (opum-context#80 review B1): the name and version on every row are
// read from the PACKED tarball's own `package/package.json`, never derived from
// the bundle metadata and compared back to it. The metadata is a producer's
// claim; the bytes are the artifact. A tarball whose manifest names another
// package, or carries an rc version inside an X-named file, is a different
// artifact and refuses.
//
// OTSK-667 (second review, "the strict reader and npm can read DIFFERENT
// manifests"): a strict reader is only worth anything if it sees what npm
// sees, so npm's own reading is the requirement, measured against node-tar as
// shipped with npm 10.9.8 and read in its source, not assumed:
//
//   - pacote extracts with `strip: 1`, so ANY first path component is dropped
//     and a later member with the same stripped path OVERWRITES an earlier one.
//     `package/package.json` followed by `x/package.json` installs the second.
//   - node-tar ends an archive only at the SECOND all-zero block
//     (`SAW_NULL_BLOCK`); a single zero block is not an end, and parsing
//     continues after it.
//   - a header whose checksum fails is only a WARNING in node-tar
//     (`TAR_ENTRY_INVALID`), and the parser resumes 512 bytes later, so the
//     body of that "member" is re-read as the next header.
//
// This reader refuses every shape where it and npm's reading could differ
// (the fleet rule opum-doc set 2026-12-12, mirrored in opum-core's
// scripts/candidate-tarball.mjs): more than one package.json entry, more than
// one first path component, a bad-checksum header, or data after the first
// end-of-archive block. Refusing the ambiguous shapes beats imitating pacote's
// quirks, because a receipt must bind the bytes an installer will read.
//
// Only the shape a real `npm pack --ignore-scripts` emits is accepted: gzip,
// POSIX ustar, regular files only (no directory, pax or GNU long-name entries),
// one `package/` first path component, no `.`, `..`, empty or backslash
// segments, exactly one `package/package.json`, two zero blocks and nothing but
// zero padding after them. A path that does not fit the 100-byte name field is
// carried in the ustar prefix when its basename fits there, which is what
// node-tar does and what this reader composes; node-tar emits a pax extended
// header only when the basename itself exceeds 100 bytes or the whole path
// exceeds 255, and such a tarball is refused deliberately rather than
// half-understood. This repository's own launcher packs every file inside the
// name field (proved on a real pack in test/otsk645-candidate-pack.test.ts).
//
// Each refusal is a one-line guard marked by a `// GUARD:<id>` line above it,
// so the tests can drop one guard at a time from this source, import the
// mutant, and prove what its removal does: a DECISION guard's removal accepts
// the crafted archive, and a MESSAGE guard's removal still refuses it but
// through the named fallback, because that guard only names the refusal more
// precisely. Both kinds are asserted, so neither a redundant guard nor a
// load-bearing one can hide behind "it refused for some other reason".
//
//   node scripts/candidate-receipt.mjs --bundle candidate --out candidate-receipt.json
//   node scripts/candidate-receipt.mjs --bundle candidate --verify candidate-receipt.json

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { REQUIRED_PLATFORMS } from "./qualification/native-execution-receipt.mjs";

const COMMIT_HEX = /^[0-9a-f]{40}$/;
/** A GitHub artifact-attestation id: an opaque string, numeric today. */
const ATTESTATION_ID = /^[A-Za-z0-9._:-]{1,200}$/u;

export const RECEIPT_NAME = "candidate-receipt.json";
export const TARBALLS_ARTIFACT = "candidate-tarballs";
export const RECEIPT_ARTIFACT = "candidate-receipt";

/**
 * The eight packages a candidate receipt binds, pinned by name (OTSK-667
 * second review). The set is DEC-317's, not the bundle's: a metadata file that
 * names a ninth package, or renames the launcher or alias, refuses HERE rather
 * than being copied into a receipt as if the contract had said it.
 */
export const LAUNCHER_NAME = "@opum-ai/tasks";
export const ALIAS_NAME = "@opum-ai/quest";
export const PLATFORM_NAMES = Object.freeze(
  REQUIRED_PLATFORMS.map((platform) => `@opum-ai/tasks-${platform}`),
);
export const CANDIDATE_NAMES = Object.freeze([
  LAUNCHER_NAME,
  ALIAS_NAME,
  ...PLATFORM_NAMES,
]);

function sha512Integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

const TAR_BLOCK = 512;
/** The regular-file typeflags: ASCII '0' (what npm pack emits) and NUL. */
const TYPE_FILE = 0x30;
const TYPE_FILE_NUL = 0x00;
/** Names for the typeflags this reader refuses, so a refusal says what it saw. */
const TYPE_NAMES = new Map([
  [0x78, "a pax extended header"],
  [0x67, "a pax global header"],
  [0x4c, "a GNU long name header"],
  [0x4b, "a GNU long link header"],
  [0x35, "a directory"],
  [0x32, "a symbolic link"],
  [0x31, "a hard link"],
]);

const errorText = (error) =>
  error instanceof Error ? error.message : String(error);

/**
 * Every refusal's reason, kept out of the guard lines so each guard stays a
 * single short statement the mutation test can drop whole.
 */
const REASON = {
  notGzip: (error) => `not a gzipped archive (${errorText(error)})`,
  empty: () => "the archive decompresses to no bytes",
  ragged: (bytes) => `the archive is ${bytes} bytes, not whole 512-byte blocks`,
  afterEnd: (offset) =>
    `a member header starts at offset ${offset}, after the first end-of-archive block`,
  checksum: (offset, stored, computed) =>
    `the header at offset ${offset} fails its checksum (stored ${stored}, computed ${computed})`,
  notUstar: (offset) =>
    `the header at offset ${offset} is not a POSIX ustar header ("ustar\\0" and version "00")`,
  typeflag: (name, type) =>
    `the member ${JSON.stringify(name)} is ${type}, and only regular files (typeflag "0" or NUL) are accepted`,
  linkpath: (name, linkpath) =>
    `the member ${JSON.stringify(name)} carries a linkpath ${JSON.stringify(linkpath)}, and npm skips a regular-file entry that has one`,
  emptySegment: (name) =>
    `the member ${JSON.stringify(name)} has an empty path segment`,
  dotSegment: (name) =>
    `the member ${JSON.stringify(name)} has a "." or ".." path segment`,
  firstComponent: (name) =>
    `the member ${JSON.stringify(name)} is not under the single package/ first component npm pack emits`,
  backslash: (name) =>
    `the member ${JSON.stringify(name)} contains a backslash, which another platform reads as a path separator`,
  manifestCase: (name) =>
    `the member ${JSON.stringify(name)} folds onto package/package.json, and a case-insensitive or case-folding filesystem would extract it over the manifest`,
  manifestNested: (name) =>
    `the member ${JSON.stringify(name)} is nested under package/package.json, which npm would have to create as a directory`,
  base256: (label) => `the ${label} is GNU base-256, not POSIX octal`,
  notOctal: (label, field) =>
    `the ${label} is ${JSON.stringify(field)}, not octal`,
  truncated: (name, size) =>
    `the member ${JSON.stringify(name)} declares ${size} bytes, which runs past the end of the archive`,
  zeroBlocks: (count) =>
    `the archive ends with ${count} zero block(s), not the two that mark the end of a tar archive`,
  manifestCount: (count) =>
    `the archive does not carry exactly one package/package.json (found ${count})`,
  manifestJson: (error) =>
    `package/package.json is not valid JSON (${errorText(error)})`,
  manifestObject: () => "package/package.json is not a JSON object",
  manifestName: () => "package/package.json has no non-empty name",
  manifestVersion: () => "package/package.json has no non-empty version",
};

/** A NUL-terminated header field, decoded as UTF-8. */
function cstring(block, offset, length) {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return (end === -1 ? raw : raw.subarray(0, end)).toString("utf8");
}

/**
 * The full member path, composed exactly as node-tar's Header.decode does
 * (tar@7 as shipped with npm 10.9.8): a non-zero byte at prefix offset 130
 * (block byte 475) makes it read the whole 155-byte prefix and join it
 * UNCONDITIONALLY, even when the C string is empty; otherwise it reads 130
 * bytes and joins only a non-empty prefix. Mirroring that quirk matters: the
 * rejected shape is a header whose prefix starts with NUL but carries junk at
 * offset 130, which npm reads as `/package/package.json` while a reader that
 * ignores it reads `package/package.json`.
 */
function memberName(header) {
  const name = cstring(header, 0, 100);
  const longPrefix = header[475] !== 0;
  const prefix = cstring(header, 345, longPrefix ? 155 : 130);
  if (longPrefix) return `${prefix}/${name}`;
  return prefix === "" ? name : `${prefix}/${name}`;
}

/** The header checksum: the byte sum with the checksum field read as spaces. */
function unsignedChecksum(block) {
  let sum = 0;
  for (let index = 0; index < TAR_BLOCK; index += 1)
    sum += index >= 148 && index < 156 ? 0x20 : block[index];
  return sum;
}

/**
 * The manifest entry's JSON, or a refusal: an object naming a package. npm
 * parses package.json through json-parse-even-better-errors, which strips one
 * leading BOM, so a real tarball whose manifest begins with U+FEFF is accepted
 * by npm and must be accepted here too.
 */
function parseManifest(data, fail) {
  let parsed;
  let parseError;
  try {
    parsed = JSON.parse(data.toString("utf8").replace(/^﻿/u, ""));
  } catch (error) {
    parseError = error;
  }
  // GUARD:manifest-json
  if (parseError) fail(REASON.manifestJson(parseError));
  const isObject =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  // GUARD:manifest-object
  if (!isObject) fail(REASON.manifestObject());
  const hasName = typeof parsed.name === "string" && parsed.name !== "";
  // GUARD:manifest-name-field
  if (!hasName) fail(REASON.manifestName());
  const hasVersion =
    typeof parsed.version === "string" && parsed.version !== "";
  // GUARD:manifest-version-field
  if (!hasVersion) fail(REASON.manifestVersion());
  return parsed;
}

/**
 * The parsed `package/package.json` of a gzipped npm tarball (OTSK-667), read
 * under the strict rules in this file's header. Throws on every shape where
 * this reader and npm's own reading could differ.
 */
export function readPackedManifest(bytes, filename = "tarball") {
  const fail = (reason) => {
    throw new Error(`${filename}: ${reason}`);
  };
  let tar;
  let gzipError;
  try {
    tar = gunzipSync(bytes);
  } catch (error) {
    gzipError = error;
  }
  // GUARD:gzip
  if (gzipError) fail(REASON.notGzip(gzipError));
  const noBytes = tar.length === 0;
  // GUARD:empty
  if (noBytes) fail(REASON.empty());
  const ragged = tar.length % TAR_BLOCK !== 0;
  // GUARD:whole-blocks
  if (ragged) fail(REASON.ragged(tar.length));

  const octal = (block, at, width, label) => {
    const raw = block.subarray(at, at + width);
    const base256 = (raw[0] & 0x80) !== 0;
    // GUARD:octal-base256
    if (base256) fail(REASON.base256(label));
    const field = raw.toString("latin1").replace(/\0.*$/u, "").trim();
    const notOctal = field !== "" && !/^[0-7]+$/u.test(field);
    // GUARD:octal-digits
    if (notOctal) fail(REASON.notOctal(label, field));
    return field === "" ? 0 : Number.parseInt(field, 8);
  };

  let offset = 0;
  let manifest;
  let manifestEntries = 0;
  let zeroBlocks = 0;
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) {
      zeroBlocks += 1;
      offset += TAR_BLOCK;
      continue;
    }
    // GUARD:data-after-end
    if (zeroBlocks > 0) fail(REASON.afterEnd(offset));
    // node-tar reads the checksum over 12 bytes (decNumber(buf, 148, 12)),
    // stopping at the first NUL. An 8-byte field with no terminator runs into
    // the typeflag there, so the same bytes are a different number to npm; the
    // read must have the same width or a crafted header passes here and fails
    // there (and npm then skips the header and parses the body as one).
    const stored = octal(header, 148, 12, "checksum field");
    const computed = unsignedChecksum(header);
    const checksumReason = REASON.checksum(offset, stored, computed);
    // GUARD:checksum
    if (stored !== computed) fail(checksumReason);
    const ustar =
      header.subarray(257, 263).toString("latin1") === "ustar\0" &&
      header.subarray(263, 265).toString("latin1") === "00";
    // GUARD:ustar
    if (!ustar) fail(REASON.notUstar(offset));
    const typeflag = header[156];
    const name = memberName(header);
    const regular = typeflag === TYPE_FILE || typeflag === TYPE_FILE_NUL;
    const typeName = TYPE_NAMES.get(typeflag) ?? `typeflag ${typeflag}`;
    // GUARD:typeflag
    if (!regular) fail(REASON.typeflag(name, typeName));
    const linkpath = cstring(header, 157, 100);
    const hasLinkpath = linkpath !== "";
    // GUARD:linkpath
    if (hasLinkpath) fail(REASON.linkpath(name, linkpath));
    const segments = name.split("/");
    const emptySegment = segments.some((segment) => segment === "");
    // GUARD:empty-segment
    if (emptySegment) fail(REASON.emptySegment(name));
    const dotSegment = segments.some(
      (segment) => segment === "." || segment === "..",
    );
    // GUARD:dot-segment
    if (dotSegment) fail(REASON.dotSegment(name));
    const underPackage = segments.length >= 2 && segments[0] === "package";
    // GUARD:first-component
    if (!underPackage) fail(REASON.firstComponent(name));
    const backslash = name.includes("\\");
    // GUARD:backslash
    if (backslash) fail(REASON.backslash(name));
    // Two names can land on package/package.json without being byte-equal to
    // it: case variants on APFS/NTFS, the folds those filesystems use that
    // JavaScript's toLowerCase does not model (U+017F folds to "s"), Windows
    // trimming a trailing dot or space, and NFKC-compatible forms. Folding
    // upper-then-lower, normalizing, and trimming the trailing dots and spaces
    // covers every fold in use; anything that then equals the manifest path is
    // a name npm's extraction would write over the manifest.
    const folded = name
      .normalize("NFKC")
      .toUpperCase()
      .toLowerCase()
      .replace(/[. ]+$/u, "");
    const manifestCase =
      name !== "package/package.json" && folded === "package/package.json";
    // GUARD:manifest-case
    if (manifestCase) fail(REASON.manifestCase(name));
    const manifestNested = name.startsWith("package/package.json/");
    // GUARD:manifest-nested
    if (manifestNested) fail(REASON.manifestNested(name));
    const size = octal(header, 124, 12, `size of ${JSON.stringify(name)}`);
    const start = offset + TAR_BLOCK;
    const end = start + size;
    const truncated = end > tar.length;
    // GUARD:truncated
    if (truncated) fail(REASON.truncated(name, size));
    if (name === "package/package.json") {
      manifest = parseManifest(tar.subarray(start, end), fail);
      manifestEntries += 1;
    }
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  const noEnd = zeroBlocks < 2;
  // GUARD:two-end-blocks
  if (noEnd) fail(REASON.zeroBlocks(zeroBlocks));
  const wrongCount = manifestEntries !== 1;
  // GUARD:one-manifest
  if (wrongCount) fail(REASON.manifestCount(manifestEntries));
  return manifest;
}

/**
 * Reads the tarball and refuses unless its own manifest names the package and
 * version the receipt row claims. Returns the bytes so the caller hashes what
 * it just parsed.
 */
async function readBoundTarball(bundle, filename, name, version) {
  const bytes = await readFile(join(bundle, "tarballs", filename));
  const manifest = readPackedManifest(bytes, filename);
  if (manifest.name !== name || manifest.version !== version)
    throw new Error(
      `${filename} carries ${JSON.stringify(manifest.name)}@${JSON.stringify(manifest.version)}, not ${JSON.stringify(name)}@${JSON.stringify(version)}; the receipt names a package/version its own bytes do not`,
    );
  return bytes;
}

/**
 * The eight tarballs this bundle packs, with the name and version each carries
 * (OTSK-667, second review).
 *
 * The ROWS come from `candidate/evidence/package-metadata.json` (the bundle
 * builder's own record, covered by the bundle's digest), but which names may
 * appear is pinned to DEC-317's set: exactly the launcher, the alias and the
 * six platform packages. A metadata file that renames a row or adds a ninth
 * package refuses here rather than producing a receipt for a set nobody
 * qualified.
 *
 * The launcher and alias carry their own staged version in the metadata; that
 * value is compared to X here and, like every row's name and version, checked
 * against the packed tarball's own `package/package.json` by readBoundTarball
 * in generateReceipt and verifyReceipt. A platform row's version is X by
 * definition (DEC-317 (a13) Q1), so it has no independent metadata claim to
 * compare to itself: its check is the bytes alone.
 */
export function receiptTarballs(metadata) {
  const releaseVersion = metadata.version;
  if (
    typeof releaseVersion !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(releaseVersion)
  )
    throw new Error(
      `receipt: the bundle version ${JSON.stringify(releaseVersion)} is not a release version`,
    );

  const tarballs = [];
  const add = (name, version, filename, expectedName) => {
    if (name !== expectedName)
      throw new Error(
        `receipt: the row for ${expectedName} names ${JSON.stringify(name)}; a candidate receipt binds exactly ${CANDIDATE_NAMES.join(", ")}`,
      );
    // DEC-317 (a13) Q1: every package in a qualifying candidate carries X.
    // An rc anywhere is a different artifact, not this candidate.
    if (version !== releaseVersion)
      throw new Error(
        `receipt: ${name} version ${JSON.stringify(version)} is not the release version ${releaseVersion}; a candidate carries X, never an rc`,
      );
    if (
      typeof filename !== "string" ||
      basename(filename) !== filename ||
      !filename.endsWith(".tgz")
    )
      throw new Error(
        `receipt: ${name} filename ${JSON.stringify(filename)} is not a tarball basename`,
      );
    // `npm pack` names the archive from name@version; a receipt row whose
    // filename is not that name is a row whose file cannot be the one npm
    // packed for it (OTSK-667).
    const expectedFilename = `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
    if (filename !== expectedFilename)
      throw new Error(
        `receipt: ${name}@${version} must be named ${expectedFilename}, not ${JSON.stringify(filename)}`,
      );
    tarballs.push({ name, version, filename });
  };

  add(
    metadata.launcher?.name,
    metadata.launcher?.stagedVersion,
    metadata.launcher?.stagedTarball,
    LAUNCHER_NAME,
  );
  add(
    metadata.alias?.name,
    metadata.alias?.stagedVersion,
    metadata.alias?.stagedTarball,
    ALIAS_NAME,
  );

  const platformRows = new Map();
  for (const row of metadata.packages ?? []) {
    if (typeof row?.name !== "string")
      throw new Error(
        `receipt: a platform package row has no name (${JSON.stringify(row?.name)})`,
      );
    if (platformRows.has(row.name))
      throw new Error(
        `receipt: the platform package ${row.name} appears twice`,
      );
    platformRows.set(row.name, row);
  }
  const unexpected = [...platformRows.keys()]
    .filter((name) => !PLATFORM_NAMES.includes(name))
    .sort();
  if (unexpected.length)
    throw new Error(
      `receipt: the bundle names ${unexpected.join(", ")}, not one of the six platform packages ${PLATFORM_NAMES.join(", ")}`,
    );
  for (const name of PLATFORM_NAMES) {
    const row = platformRows.get(name);
    if (row === undefined)
      throw new Error(
        `receipt: the bundle does not name the platform package ${name}`,
      );
    add(name, releaseVersion, row.tarball, name);
  }

  const filenames = tarballs.map((row) => row.filename);
  if (new Set(filenames).size !== filenames.length)
    throw new Error("receipt: a tarball filename appears twice");
  return tarballs;
}

/**
 * Builds, writes and then verifies the receipt. `environment` is injectable so
 * a test does not read the real GITHUB_* variables.
 */
export async function generateReceipt({
  bundle,
  environment = process.env,
  write = true,
  rc,
  attestationId,
} = {}) {
  const metadata = JSON.parse(
    await readFile(join(bundle, "evidence", "package-metadata.json"), "utf8"),
  );
  // DEC-317 (a13) item 2: N appears in the run AND the receipt. It is the
  // dispatch input, validated here and never a package version.
  const n = rc ?? environment.RC;
  if (typeof n !== "string" || !/^[1-9]\d*$/.test(n))
    throw new Error(
      `receipt: rc (N) must be a positive integer with no leading zero, got ${JSON.stringify(n)}`,
    );
  // DEC-317 (a13) Q2 A: the CANDIDATE run attests the bytes it packs with
  // attest-build-provenance, at S, and the receipt carries the attestation id
  // (Core's key, `attestation_id`, one per row). The release run verifies the
  // stored bytes against that attestation as well as against the sha512.
  const attestation = attestationId ?? environment.ATTESTATION_ID;
  if (typeof attestation !== "string" || !ATTESTATION_ID.test(attestation))
    throw new Error(
      `receipt: the attestation id ${JSON.stringify(attestation)} is not a GitHub attestation id; the candidate must attest the bytes it packs`,
    );
  const sha = environment.GITHUB_SHA ?? "";
  if (!COMMIT_HEX.test(sha))
    throw new Error(
      `receipt: GITHUB_SHA is not a 40-hex commit id: ${JSON.stringify(sha)}`,
    );
  const ref = environment.GITHUB_REF ?? "";
  if (!ref.startsWith("refs/heads/"))
    throw new Error(
      `receipt: a pack-only candidate must come from a branch ref, got ${JSON.stringify(ref)}`,
    );
  const runId = environment.GITHUB_RUN_ID ?? "";
  const runAttempt = environment.GITHUB_RUN_ATTEMPT ?? "";
  if (!/^[1-9]\d*$/.test(runId))
    throw new Error(
      `receipt: GITHUB_RUN_ID is not a run id: ${JSON.stringify(runId)}`,
    );
  if (!/^[1-9]\d*$/.test(runAttempt))
    throw new Error(
      `receipt: GITHUB_RUN_ATTEMPT is not an attempt number: ${JSON.stringify(runAttempt)}`,
    );
  const repository = environment.GITHUB_REPOSITORY ?? "";
  if (!/^[^/]+\/[^/]+$/.test(repository))
    throw new Error(
      `receipt: GITHUB_REPOSITORY is not owner/name: ${JSON.stringify(repository)}`,
    );

  const tarballs = [];
  for (const row of receiptTarballs(metadata)) {
    // OTSK-667: the name and version in the receipt come from these bytes, not
    // from the metadata that named the row. Six platform rows used to pass
    // metadata.version to a check against metadata.version.
    const bytes = await readBoundTarball(
      bundle,
      row.filename,
      row.name,
      row.version,
    );
    tarballs.push({
      ...row,
      integrity: sha512Integrity(bytes),
      attestation_id: attestation,
    });
  }

  // Nothing may be uploaded that the receipt does not name: an extra tarball
  // in the artifact is a candidate a consumer could install without the
  // receipt binding it.
  const present = (await readdir(join(bundle, "tarballs")))
    .filter((name) => name.endsWith(".tgz"))
    .sort();
  const named = tarballs.map((row) => row.filename).sort();
  if (JSON.stringify(present) !== JSON.stringify(named))
    throw new Error(
      `receipt: candidate/tarballs holds ${JSON.stringify(present)} but the receipt names ${JSON.stringify(named)}`,
    );

  const receipt = {
    repository,
    workflow: workflowFile(environment),
    run_id: Number(runId),
    run_attempt: Number(runAttempt),
    ref,
    sha,
    rc: Number(n),
    tarballs,
  };
  if (write)
    await writeFile(
      join(bundle, "..", RECEIPT_NAME),
      `${JSON.stringify(receipt, null, 2)}\n`,
    );
  return receipt;
}

/**
 * The workflow FILE PATH, from GITHUB_WORKFLOW_REF
 * (`owner/repo/.github/workflows/<file>@ref`). DEC-317 (a13) item 2: the
 * contract value is the path, identical across the three modules — never
 * GITHUB_WORKFLOW, which is the display name ("Release"). A missing or
 * non-workflow value refuses rather than being defaulted.
 */
export function workflowFile(environment = process.env) {
  const reference = environment.GITHUB_WORKFLOW_REF ?? "";
  const repository = environment.GITHUB_REPOSITORY ?? "";
  // Anchored to THIS repository: a foreign owner, or a path with an extra
  // segment before .github, is a different workflow and refuses.
  const prefix = `${repository}/.github/workflows/`;
  if (!/^[^/]+\/[^/]+$/.test(repository) || !reference.startsWith(prefix))
    throw new Error(
      `receipt: GITHUB_WORKFLOW_REF ${JSON.stringify(reference)} does not name a workflow file in ${JSON.stringify(repository)}; the contract wants <owner>/<repo>/.github/workflows/<file>@<ref> (not GITHUB_WORKFLOW, the display name)`,
    );
  const file = reference.slice(prefix.length).split("@")[0];
  if (!/^[^/@]+\.ya?ml$/.test(file))
    throw new Error(
      `receipt: GITHUB_WORKFLOW_REF ${JSON.stringify(reference)} does not name a workflow file at ${prefix}<file>@<ref>`,
    );
  return `.github/workflows/${file}`;
}

/**
 * Re-reads a written receipt and re-hashes every file it names. A missing
 * file, a malformed integrity, a row outside the pinned eight names, or bytes
 * that disagree all refuse.
 */
export async function verifyReceipt({ bundle, receipt }) {
  const problems = [];
  const raw = Array.isArray(receipt.tarballs) ? receipt.tarballs : [];
  const rows = raw.filter(
    (row) => row !== null && typeof row === "object" && !Array.isArray(row),
  );
  if (!Array.isArray(receipt.tarballs))
    problems.push("receipt carries no tarballs array");
  if (rows.length !== raw.length)
    problems.push("receipt carries a tarball entry that is not an object");
  // OTSK-667 (second review): the SET is DEC-317's, so a receipt that binds a
  // ninth package or drops one of the eight refuses even when every file it
  // does name matches. This is the consumer-side half of the pinning in
  // receiptTarballs.
  const names = rows.map((row) => row.name);
  if (names.length !== CANDIDATE_NAMES.length)
    problems.push(
      `receipt names ${names.length} tarballs, not the ${CANDIDATE_NAMES.length} a candidate binds`,
    );
  for (const name of CANDIDATE_NAMES)
    if (!names.includes(name)) problems.push(`receipt does not bind ${name}`);
  for (const name of names)
    if (!CANDIDATE_NAMES.includes(name))
      problems.push(
        `receipt binds ${JSON.stringify(name)}, not a candidate package`,
      );
  if (new Set(names).size !== names.length)
    problems.push("receipt binds the same package name twice");
  // DEC-317 (a13) Q2 A: the attestation ids are part of the binding. One
  // candidate carries ONE attestation set (Core's rule), so every row must
  // carry the same valid id; a receipt with none, a blank one, or two ids
  // refuses before a single byte is trusted.
  const attestations = [...new Set(rows.map((row) => row.attestation_id))];
  if (
    attestations.length !== 1 ||
    typeof attestations[0] !== "string" ||
    !ATTESTATION_ID.test(attestations[0])
  )
    problems.push(
      `receipt binds attestation ids ${JSON.stringify(attestations)}, not exactly one GitHub attestation id`,
    );
  // OTSK-667 (second review, consumer half of the version pin): receiptTarballs
  // forces every row to X, but --verify must reach the same verdict from the
  // receipt alone. One release-shaped version across all eight rows, so an rc
  // receipt or a mixed set (a launcher at one version whose platforms are at
  // another) refuses even when every manifest matches its own row.
  const versions = [...new Set(rows.map((row) => row.version))];
  const version = versions[0];
  if (
    versions.length !== 1 ||
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+$/u.test(version)
  )
    problems.push(
      `receipt binds versions ${JSON.stringify(versions)}, not exactly one release version X`,
    );
  for (const row of rows) {
    if (
      typeof row.filename !== "string" ||
      basename(row.filename) !== row.filename
    ) {
      problems.push(
        `receipt names a path, not a tarball filename: ${JSON.stringify(row.filename)}`,
      );
      continue;
    }
    if (!/^sha512-[A-Za-z0-9+/]+=*$/.test(row.integrity ?? "")) {
      problems.push(
        `${row.filename}: integrity ${JSON.stringify(row.integrity)} is not sha512-<base64>`,
      );
      continue;
    }
    // The same filename convention receiptTarballs enforces: npm names the
    // archive from name@version, so a row whose filename is not that names a
    // file npm could not have packed for this package.
    const expectedFilename = `${String(row.name).replace(/^@/u, "").replace("/", "-")}-${row.version}.tgz`;
    if (row.filename !== expectedFilename)
      problems.push(
        `${row.filename}: the file for ${JSON.stringify(row.name)}@${JSON.stringify(row.version)} must be named ${expectedFilename}`,
      );
    let bytes;
    try {
      bytes = await readFile(join(bundle, "tarballs", row.filename));
    } catch (error) {
      problems.push(
        `${row.filename}: cannot be read (${error instanceof Error ? error.message : String(error)})`,
      );
      continue;
    }
    // OTSK-667: re-read the manifest too, so a receipt whose row names another
    // package/version than the bytes carry refuses even when its digest agrees.
    let manifest;
    try {
      manifest = readPackedManifest(bytes, row.filename);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    if (manifest.name !== row.name || manifest.version !== row.version)
      problems.push(
        `${row.filename}: carries ${JSON.stringify(manifest.name)}@${JSON.stringify(manifest.version)}, not ${JSON.stringify(row.name)}@${JSON.stringify(row.version)}`,
      );
    const actual = sha512Integrity(bytes);
    if (actual !== row.integrity)
      problems.push(
        `${row.filename}: receipt says ${row.integrity} but the file hashes to ${actual}`,
      );
  }
  if (rows.length === 0)
    problems.push("receipt names no tarballs, so it binds nothing");
  // The consumer-side half of generateReceipt's "nothing unbound ships": an
  // extra .tgz beside the receipt is installable without being bound by it, so
  // the bundle must hold exactly the files the receipt names.
  let present;
  try {
    present = (await readdir(join(bundle, "tarballs")))
      .filter((name) => name.endsWith(".tgz"))
      .sort();
  } catch (error) {
    problems.push(
      `cannot read ${join(bundle, "tarballs")} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (present !== undefined) {
    const named = rows.map((row) => row.filename).sort();
    if (JSON.stringify(present) !== JSON.stringify(named))
      problems.push(
        `the bundle holds ${JSON.stringify(present)} but the receipt names ${JSON.stringify(named)}`,
      );
  }
  if (problems.length)
    throw new Error(
      `candidate receipt does not match the packed files:\n  ${problems.join("\n  ")}`,
    );
  return receipt;
}

async function main(argv) {
  const flag = (name) => {
    const index = argv.indexOf(name);
    if (index === -1) return undefined;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`${name} requires a value`);
    return value;
  };
  const bundle = resolve(flag("--bundle") ?? "candidate");
  const verify = flag("--verify");
  if (verify !== undefined) {
    const receipt = JSON.parse(await readFile(resolve(verify), "utf8"));
    await verifyReceipt({ bundle, receipt });
    console.log(
      `candidate receipt verified: ${receipt.tarballs.length} tarballs, ${receipt.repository}@${receipt.sha} (${receipt.ref})`,
    );
    return;
  }
  const out = resolve(flag("--out") ?? join(bundle, "..", RECEIPT_NAME));
  const receipt = await generateReceipt({
    bundle,
    write: false,
    rc: flag("--rc"),
    attestationId: flag("--attestation-id"),
  });
  await writeFile(out, `${JSON.stringify(receipt, null, 2)}\n`);
  // Re-read what was written, not the object in memory: the artifact is the
  // file, and a mismatch refuses the run.
  await verifyReceipt({
    bundle,
    receipt: JSON.parse(await readFile(out, "utf8")),
  });
  console.log(
    `candidate receipt written and verified: ${receipt.tarballs.length} tarballs, ${receipt.repository}@${receipt.sha} (${receipt.ref})`,
  );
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

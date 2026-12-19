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
// shipped with the release/verify path's pinned npm 12.2.3 (node-tar 7.5.22;
// `npm pack` itself runs under the pack job's Node 24 bundled npm) and read in
// its source, not assumed:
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
// one `package/` first path component, printable-ASCII names with no `.`, `..`,
// empty or backslash segments and no case-insensitive or trailing-dot/space
// aliases, exactly one `package/package.json`, two zero blocks and nothing but
// zero padding after them. A path that does not fit the 100-byte name field is
// carried in the ustar prefix when its basename fits there, which is what
// node-tar does and what this reader composes; node-tar emits a pax extended
// header only when the basename itself exceeds 100 bytes or the whole path
// exceeds 255, and such a tarball is refused deliberately rather than
// half-understood. This repository's own launcher packs every file inside the
// name field (proved on a real pack in test/otsk645-candidate-pack.test.ts).
//
// BYTE-CANONICAL HEADERS (OTSK-667, third review). node-tar can invalidate a
// header from fields this reader never uses (mode, uid, gid, mtime, devmaj,
// devmin, linkname, and atime/ctime) or decode them differently (a 12-byte
// checksum read, a UTF-8 decode under a trim()), then warn, skip 512 bytes and
// parse the entry's BODY as the next header. That smuggles a second, hidden
// `package/package.json` past a reader that only compares the manifest it
// found. So every numeric field is checked at the BYTE level: ASCII octal
// digits, a space or NUL terminator inside the field's own width, then only
// space or NUL; a high-bit or garbage byte refuses. Size and checksum must
// carry digits; the metadata fields real `npm pack` leaves empty (uid, gid,
// atime, ctime) may be all NUL, which node-tar decodes to undefined. String
// fields must be all NUL after their first NUL, and the linkname must be all
// NUL. test/otsk645-candidate-pack.test.ts proves each rule with a crafted
// hidden-manifest tarball AND with a differential oracle over node-tar itself.
//
// THREE PLACES THIS READER USED TO MIRROR node-tar, resolved under the rule
// "refuse an ambiguous shape rather than imitate it":
//
//   - the 12-byte checksum read (B2a) is GONE: the checksum is validated
//     within its own 8 bytes, so an 8-digit field with no terminator refuses
//     instead of being a different number here and at npm;
//   - the byte-475 prefix join is KEPT, because the node-tar oracle proves the
//     two readers agree on it over every accepted fixture: the crafted "ustar
//     prefix", the "155-byte prefix with byte 475 set", and a real `npm pack`
//     whose package-relative path exceeds 100 bytes (its basename fits, so
//     npm emits a prefix and no pax). A prefix whose bytes after the first
//     NUL are not NUL, or a non-zero byte at 475 with an empty prefix, still
//     refuses;
//   - the BOM strip is GONE: `json-parse-even-better-errors` does strip a
//     leading BOM, but the oracle compares ENTRY lists, not manifest JSON, so
//     it cannot prove that mirror agrees with npm's manifest reading. A
//     manifest that leads with a BOM is refused, exactly as opum-core's and
//     opum-context's approved readers refuse it.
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
//   node scripts/candidate-receipt.mjs --bundle candidate --receipt candidate-receipt.json \
//     --attestation-id <id> --out candidate-receipt.json   (DEC-317 (a39) RULING 7)

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { REQUIRED_PLATFORMS } from "./qualification/native-execution-receipt.mjs";

const COMMIT_HEX = /^[0-9a-f]{40}$/;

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

/**
 * DEC-317 (a39) RULING 7: the attestation id the candidate run records on
 * every tarball row, in Core's key shape. An opaque string (numeric today,
 * never parsed), exactly Core's pattern.
 */
export const ATTESTATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/** The keys a tarball row carries, before and after the attestation is attached. */
const ROW_KEYS = Object.freeze(["name", "version", "filename", "integrity"]);
const ATTESTED_ROW_KEYS = Object.freeze([...ROW_KEYS, "attestation_id"]);

function sha512Integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

const TAR_BLOCK = 512;

/**
 * OTSK-670 (M1): the gunzip output ceiling and the measured platform tarballs
 * it is guarded against.
 *
 * `readPackedEntries` caps the decompressed output at 256 MiB so a gzip bomb
 * is a refusal, not memory exhaustion (OTSK-667). The launcher and alias packs
 * are ~100 KB; each platform pack carries a Bun --compile binary (60-95 MB per
 * build-candidate-bundle.mjs:229; measured below at 60.29-83.05 MiB, win32
 * included), so the ceiling sits above that, not near 100 KB.
 *
 * MEASURED 2026-12-16 from the latest real packed artifact in this repository:
 * the `quest-candidate-bundle` artifact (id 16174783139) of Prepublication
 * qualification run 48076057926 (workflow_dispatch, 2026-12-08, head
 * ad22212a78fea66c91a2f6c97553439e605d47f4). Its package-metadata.json
 * records version 0.15.1 and artifactProvenance "rebuilt": the matrix built
 * these six platform binaries for that run; no release.yml dispatch has run in
 * opum-tasks yet. That is NOT the bytes release.yml:130-134 packs -- the
 * committed npm/tasks-<platform>/bin/opum-tasks{,.exe} binaries at the release
 * commit (package.json 1.0.0) -- so cross-checked at this head on 2026-12-16:
 * the six committed binaries are darwin-arm64 63250674, darwin-x64 70349072,
 * linux-arm64 82299176, linux-x64 82335200, win32-arm64 78601728 and win32-x64
 * 87109632 bytes, each within 29 KB of its measured row (largest difference
 * +28402 bytes), largest 83.07 MiB, still <= 128 MiB. Uncompressed size is the
 * gunzip output, the quantity the ceiling bounds:
 *
 *   platform      tgz bytes   uncompressed bytes   MiB     sha256 of the .tgz
 *   win32-x64     40710838    87085568             83.05   766b19937206941b257cc3d8325a388fa561c4fafd3e5f684ff7566323026a49
 *   linux-x64     37344906    82311168             78.50   c408efdb445ba0d20bd18d2a86bb28199c780f890644a2792474da6d0f82b1f4
 *   linux-arm64   37858411    82304000             78.49   46736dd3e49a567339d555b14e8d37b1c4b3d5da3a3acfd61eae93def9e78a57
 *   win32-arm64   37590399    78577664             74.94   65475de3f8de34b2ad8bb75805f153752b69bc6a4b5165db8f4dd4c0c32e9daf
 *   darwin-x64    28956398    70321152             67.06   c8a81fc7ff81b5d20542f0ccf1ce692afc5793b23306d381db35499c43e5e9e3
 *   darwin-arm64  26722760    63222272             60.29   6c73f932f0aeaf8006432882b42232a0e54e4f1b3b9e9013578d4d6f5f597a6b
 *
 * The largest is win32-x64 at 87,085,568 bytes (83.05 MiB), 3.08x under the
 * 256 MiB ceiling; 2x it is 174,171,136 bytes (166.10 MiB), and 128 MiB (half
 * the ceiling) is the headroom limit. The guard in
 * test/otsk670-gunzip-ceiling.test.ts fails when the recorded largest is
 * within 2x of the ceiling (above 128 MiB) or when the ceiling is below 2x the
 * measurement. Re-measure from a new candidate or release artifact when the
 * compiled binary grows; never widen the guard to pass.
 */
export const GUNZIP_MAX_BYTES = 256 * 2 ** 20;

/**
 * The measured uncompressed sizes (gunzip output bytes) of the six platform
 * tarballs from the 2026-12-08 candidate bundle named above, keyed by
 * platform (win32 included).
 */
export const PLATFORM_TARBALL_UNCOMPRESSED_BYTES = Object.freeze({
  "darwin-arm64": 63_222_272,
  "darwin-x64": 70_321_152,
  "linux-arm64": 82_304_000,
  "linux-x64": 82_311_168,
  "win32-arm64": 78_577_664,
  "win32-x64": 87_085_568,
});

/** The largest measured platform tarball (win32-x64, 87,085,568 bytes); the headroom guard's input. */
export const LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES = 87_085_568;
const BUFFER_TOO_LARGE = "ERR_BUFFER_TOO_LARGE";
const NUL = 0x00;
const SPACE = 0x20;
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
  gzipBomb: (bytes) =>
    `the gzip archive expands past the ${bytes}-byte decompression limit; refusing a gzip bomb`,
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
  printable: (name) =>
    `the member ${JSON.stringify(name)} is not printable ASCII; a non-ASCII byte makes node-tar's decode and this reader disagree`,
  segmentTrailing: (name) =>
    `the member ${JSON.stringify(name)} has a segment ending in "." or " ", which aliases another name on macOS or Windows`,
  duplicateName: (name) =>
    `the member ${JSON.stringify(name)} duplicates another entry case-insensitively, and the last one wins in npm`,
  manifestNested: (name) =>
    `the member ${JSON.stringify(name)} is nested under package/package.json, which npm would have to create as a directory`,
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
 * (tar@7.5.22 as shipped with the release/verify path's pinned npm 12.2.3):
 * a non-zero byte at prefix offset 130 (block byte 475) makes it read the
 * whole 155-byte prefix and join it UNCONDITIONALLY, even when the C string
 * is empty; otherwise it reads 130 bytes and joins only a non-empty prefix.
 * Mirroring that quirk matters: the rejected shape is a header whose prefix
 * starts with NUL but carries junk at offset 130, which npm reads as
 * `/package/package.json` while a reader that ignores it reads
 * `package/package.json`.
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
 * The manifest entry's JSON, or a refusal: an object naming a package. The
 * manifest must parse as the bytes npm sees. npm reads package.json through
 * json-parse-even-better-errors, which strips one leading BOM, but this reader
 * REFUSES a BOM-led manifest rather than mirroring that: the node-tar oracle
 * proves agreement on entry lists, not on manifest JSON, so there is no proof
 * the mirror agrees with npm's manifest reading. opum-core's and opum-context's
 * approved readers refuse it too.
 */
function parseManifest(data, fail) {
  let parsed;
  let parseError;
  try {
    parsed = JSON.parse(data.toString("utf8"));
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
 * The parsed members of a gzipped npm tarball (OTSK-667), read under the strict
 * rules in this file's header: `entries` (name and declared size, in archive
 * order) and the one `manifest`. Throws on every shape where this reader and
 * npm's own reading could differ. The entry list exists so the node-tar
 * differential oracle can compare what each reader actually sees.
 */
export function readPackedEntries(bytes, filename = "tarball") {
  const fail = (reason) => {
    throw new Error(`${filename}: ${reason}`);
  };
  let tar;
  let gzipError;
  try {
    tar = gunzipSync(bytes, { maxOutputLength: GUNZIP_MAX_BYTES });
  } catch (error) {
    gzipError = error;
  }
  const gzipBomb = gzipError?.code === BUFFER_TOO_LARGE;
  // GUARD:gzip-bomb
  if (gzipBomb) fail(REASON.gzipBomb(GUNZIP_MAX_BYTES));
  // GUARD:gzip
  if (gzipError) fail(REASON.notGzip(gzipError));
  const noBytes = tar.length === 0;
  // GUARD:empty
  if (noBytes) fail(REASON.empty());
  const ragged = tar.length % TAR_BLOCK !== 0;
  // GUARD:whole-blocks
  if (ragged) fail(REASON.ragged(tar.length));

  /**
   * A byte-canonical numeric field: ASCII octal digits, then a space or NUL
   * terminator inside the field's own width, then only space or NUL. node-tar
   * decodes each of these with parseInt over a NUL-trimmed slice, so a field
   * that is not this shape can be a different number there, or can throw and
   * make node-tar skip 512 bytes and parse the entry BODY as the next header.
   * Nothing here decodes and trims: the checks are on the bytes, so a U+00A0 or
   * a high-bit byte cannot be reinterpreted.
   *
   * An all-NUL field is undefined in node-tar and is allowed for the metadata
   * fields a real `npm pack --ignore-scripts` leaves empty (uid, gid, atime,
   * ctime); size and checksum must carry digits.
   */
  const numeric = (block, at, width, label, required = false) => {
    const field = block.subarray(at, at + width);
    const allNul = field.every((byte) => byte === NUL);
    const missing = allNul && required;
    // GUARD:number-null
    if (missing) fail(`${label} is all NUL, but a value is required`);
    if (allNul) return undefined;
    let end = 0;
    while (end < width && field[end] >= 0x30 && field[end] <= 0x37) end += 1;
    const unterminated = end === width;
    const terminatorReason = `${label} has no space or NUL terminator within ${width} bytes`;
    // GUARD:number-terminator
    if (unterminated) fail(terminatorReason);
    const badTerminator = field[end] !== SPACE && field[end] !== NUL;
    const octalReason = `${label} holds a non-octal byte where a terminator must be`;
    // GUARD:number-octal
    if (badTerminator) fail(octalReason);
    const noDigits = end === 0;
    // GUARD:number-digits
    if (noDigits) fail(`${label} has no octal digit`);
    let badTail = false;
    for (let index = end + 1; index < width; index += 1)
      if (field[index] !== SPACE && field[index] !== NUL) badTail = true;
    const tailReason = `${label} has a non-terminator byte after its terminator`;
    // GUARD:number-tail
    if (badTail) fail(tailReason);
    return Number.parseInt(field.subarray(0, end).toString("latin1"), 8);
  };

  /**
   * A string field whose bytes after the first NUL must all be NUL. node-tar's
   * decString drops a NUL and the run after it up to a newline, so a NUL then
   * a newline leaves the later bytes in the path.
   */
  const text = (block, at, width, label) => {
    const end = block.subarray(at, at + width).indexOf(NUL);
    if (end === -1) return;
    let tail = false;
    for (let index = end + 1; index < width; index += 1)
      if (block[at + index] !== NUL) tail = true;
    // GUARD:string-tail
    if (tail) fail(`${label} has a non-NUL byte after its first NUL`);
  };

  let offset = 0;
  let manifest;
  let manifestEntries = 0;
  let zeroBlocks = 0;
  const seenNames = new Set();
  const entries = [];
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) {
      zeroBlocks += 1;
      offset += TAR_BLOCK;
      continue;
    }
    // GUARD:data-after-end
    if (zeroBlocks > 0) fail(REASON.afterEnd(offset));
    // The checksum is validated within its OWN 8 bytes. node-tar reads 12
    // (header.js decNumber(buf, 148, 12)), so an 8-digit field with no
    // terminator is a different number there and it drops the header; the
    // canonical rule refuses that shape instead of reproducing the wider read.
    const stored = numeric(header, 148, 8, "the checksum field", true);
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
    const label = (what) => `the member ${JSON.stringify(name)} ${what}`;
    // Every field node-tar decodes, and can throw on (a high-bit byte that is
    // not a legal base-256 value, or garbage where a terminator belongs): a
    // thrown header makes it skip 512 bytes and parse the entry body as the
    // next header, so these are checks a strict reader must make even though it
    // never uses the values.
    // GUARD:number-mode
    numeric(header, 100, 8, label("mode"));
    // GUARD:number-uid
    numeric(header, 108, 8, label("uid"));
    // GUARD:number-gid
    numeric(header, 116, 8, label("gid"));
    // GUARD:number-mtime
    numeric(header, 136, 12, label("mtime"));
    // GUARD:number-devmaj
    numeric(header, 329, 8, label("devmaj"));
    // GUARD:number-devmin
    numeric(header, 337, 8, label("devmin"));
    // Byte 475 non-zero is node-tar's long-prefix branch; otherwise it reads a
    // 130-byte prefix and then decodes atime and ctime.
    const longPrefix = header[475] !== 0;
    if (!longPrefix) {
      // GUARD:number-atime
      numeric(header, 476, 12, label("atime"));
      // GUARD:number-ctime
      numeric(header, 488, 12, label("ctime"));
    }
    // A non-empty linkname makes node-tar warn "linkpath forbidden" and drop a
    // regular-file entry entirely.
    const linkname = header.subarray(157, 257);
    const hasLinkname = linkname.some((byte) => byte !== NUL);
    // GUARD:linkname
    if (hasLinkname) fail(REASON.linkpath(name, cstring(header, 157, 100)));
    // GUARD:string-name
    text(header, 0, 100, label("name field"));
    // GUARD:string-uname
    text(header, 265, 32, label("uname"));
    // GUARD:string-gname
    text(header, 297, 32, label("gname"));
    // GUARD:string-prefix
    text(header, 345, longPrefix ? 155 : 130, label("prefix"));
    // N1: a name that is not printable ASCII can be re-encoded or case-folded
    // by a platform's filesystem, and node-tar decodes UTF-8 where this reader
    // would not; refusing non-ASCII names closes the whole class.
    const printable = /^[\x20-\x7e]+$/u.test(name);
    // GUARD:printable
    if (!printable) fail(REASON.printable(name));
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
    const segmentTrailing = segments.some(
      (segment) => segment.endsWith(".") || segment.endsWith(" "),
    );
    // GUARD:segment-trailing
    if (segmentTrailing) fail(REASON.segmentTrailing(name));
    // Two names equal case-insensitively collide on APFS/NTFS; npm extracts
    // both and the last one wins, so the entry list must be unique when
    // lowercased (printable ASCII above makes that fold the platform's fold).
    const lowered = name.toLowerCase();
    const manifestNested = lowered.startsWith("package/package.json/");
    // GUARD:manifest-nested
    if (manifestNested) fail(REASON.manifestNested(name));
    const duplicate = seenNames.has(lowered);
    // GUARD:duplicate-name
    if (duplicate) fail(REASON.duplicateName(name));
    seenNames.add(lowered);
    const size = numeric(header, 124, 12, label("size"), true);
    const start = offset + TAR_BLOCK;
    const end = start + size;
    const truncated = end > tar.length;
    // GUARD:truncated
    if (truncated) fail(REASON.truncated(name, size));
    if (name === "package/package.json") {
      manifest = parseManifest(tar.subarray(start, end), fail);
      manifestEntries += 1;
    }
    entries.push({ name, size });
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  const noEnd = zeroBlocks < 2;
  // GUARD:two-end-blocks
  if (noEnd) fail(REASON.zeroBlocks(zeroBlocks));
  const wrongCount = manifestEntries !== 1;
  // GUARD:one-manifest
  if (wrongCount) fail(REASON.manifestCount(manifestEntries));
  return { manifest, entries };
}

/**
 * The parsed `package/package.json` of a gzipped npm tarball (OTSK-667). Throws
 * on every shape where this reader and npm's own reading could differ.
 */
export function readPackedManifest(bytes, filename = "tarball") {
  return readPackedEntries(bytes, filename).manifest;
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
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(releaseVersion)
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
    tarballs.push({ ...row, integrity: sha512Integrity(bytes) });
  }

  // The producer's tarball directory is exactly the receipt's `.tgz` rows plus
  // the builder's own `sha256.txt` (scripts/build-candidate-bundle.mjs writes it
  // beside them and the release gate reads it). Nothing else belongs there: the
  // `candidate-tarballs` artifact uploads only `*.tgz`, so an entry besides
  // `sha256.txt` is not part of the bundle this receipt describes.
  const present = (await readdir(join(bundle, "tarballs"))).sort();
  const named = tarballs.map((row) => row.filename).sort();
  const allowed = [...named, "sha256.txt"].sort();
  if (JSON.stringify(present) !== JSON.stringify(allowed))
    throw new Error(
      `receipt: candidate/tarballs holds ${JSON.stringify(present)} but the receipt names ${JSON.stringify(named)} plus sha256.txt`,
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
  // DEC-317 (a39) RULING 7: the attestation id rides on every row or none.
  // The pack job writes the receipt before the attest job runs, so a
  // pre-attestation receipt (no attestation_id) is valid for its own step; a
  // receipt with the id on only some rows is a shape neither job writes.
  const attested = rows.filter((row) => row.attestation_id !== undefined);
  if (attested.length !== 0 && attested.length !== rows.length)
    problems.push(
      `receipt carries attestation_id on ${attested.length} of ${rows.length} tarballs; every row carries it or none does`,
    );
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
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version)
  )
    problems.push(
      `receipt binds versions ${JSON.stringify(versions)}, not exactly one release version X`,
    );
  for (const row of rows) {
    // Core's key shape (DEC-317 (a39) RULING 7): a row is exactly name,
    // version, filename and integrity, plus attestation_id once attached.
    const allowedKeys =
      row.attestation_id === undefined ? ROW_KEYS : ATTESTED_ROW_KEYS;
    const unexpected = Object.keys(row).filter(
      (key) => !allowedKeys.includes(key),
    );
    if (unexpected.length)
      problems.push(
        `${row.filename}: carries row keys ${JSON.stringify(unexpected)}, not exactly ${JSON.stringify(allowedKeys)}`,
      );
    if (
      row.attestation_id !== undefined &&
      (typeof row.attestation_id !== "string" ||
        !ATTESTATION_ID.test(row.attestation_id))
    )
      problems.push(
        `${row.filename}: attestation_id ${JSON.stringify(row.attestation_id)} is not a GitHub attestation id`,
      );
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
  // The consumer-side half of generateReceipt's directory check. A full
  // producer bundle holds the receipt's `.tgz` rows plus the builder's
  // `sha256.txt`; the stored `candidate-tarballs` artifact uploads only
  // `candidate/tarballs/*.tgz` (release.yml), so a consumer running `--verify`
  // against that artifact sees the receipt's rows alone. Both shapes are
  // accepted, and nothing else is: an extra tarball or any other file refuses.
  let present;
  try {
    present = (await readdir(join(bundle, "tarballs"))).sort();
  } catch (error) {
    problems.push(
      `cannot read ${join(bundle, "tarballs")} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (present !== undefined) {
    const named = rows.map((row) => row.filename).sort();
    const withBuilderDigests = [...named, "sha256.txt"].sort();
    const holdsReceiptRows = JSON.stringify(present) === JSON.stringify(named);
    const holdsProducerBundle =
      JSON.stringify(present) === JSON.stringify(withBuilderDigests);
    if (!holdsReceiptRows && !holdsProducerBundle)
      problems.push(
        `the bundle holds ${JSON.stringify(present)} but the receipt names ${JSON.stringify(named)}, with or without sha256.txt`,
      );
  }
  if (problems.length)
    throw new Error(
      `candidate receipt does not match the packed files:\n  ${problems.join("\n  ")}`,
    );
  return receipt;
}

/**
 * DEC-317 (a39) RULING 7: records the candidate run's attestation id on every
 * tarball row, in Core's key shape (`attestation_id`, an opaque string on each
 * `tarballs[]` entry). The receipt is verified against the tarball bytes
 * BEFORE the id is attached and the result is verified again, so a follow-on
 * job cannot relabel a receipt that does not match its tarballs. The id must
 * match Core's attestation-id pattern; it is never parsed.
 */
export async function attachAttestation({ bundle, receipt, attestationId }) {
  if (typeof attestationId !== "string" || !ATTESTATION_ID.test(attestationId))
    throw new Error(
      `receipt: attestation_id ${JSON.stringify(attestationId)} is not a GitHub attestation id`,
    );
  await verifyReceipt({ bundle, receipt });
  const attested = {
    ...receipt,
    tarballs: receipt.tarballs.map((row) => ({
      ...row,
      attestation_id: attestationId,
    })),
  };
  await verifyReceipt({ bundle, receipt: attested });
  return attested;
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
  // DEC-317 (a39) RULING 7: the follow-on job attaches the candidate run's
  // attestation id to the receipt the pack job wrote. Both flags are needed
  // together; neither alone is a mode.
  const inputReceipt = flag("--receipt");
  const attestationId = flag("--attestation-id");
  if (inputReceipt !== undefined || attestationId !== undefined) {
    if (inputReceipt === undefined || attestationId === undefined)
      throw new Error(
        "--receipt and --attestation-id go together: name the receipt to attest and the attestation id to record on every row",
      );
    const out = resolve(flag("--out") ?? join(bundle, "..", RECEIPT_NAME));
    const receipt = JSON.parse(await readFile(resolve(inputReceipt), "utf8"));
    const attested = await attachAttestation({
      bundle,
      receipt,
      attestationId,
    });
    await writeFile(out, `${JSON.stringify(attested, null, 2)}\n`);
    // Re-read what was written, not the object in memory.
    await verifyReceipt({
      bundle,
      receipt: JSON.parse(await readFile(out, "utf8")),
    });
    console.log(
      `candidate receipt attested: ${attested.tarballs.length} tarballs, ${attested.repository}@${attested.sha} (${attested.ref}), attestation ${attestationId}`,
    );
    return;
  }
  const out = resolve(flag("--out") ?? join(bundle, "..", RECEIPT_NAME));
  const receipt = await generateReceipt({
    bundle,
    write: false,
    rc: flag("--rc"),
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

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

import * as yaml from "js-yaml";

import {
  ALIAS_NAME,
  CANDIDATE_NAMES,
  generateReceipt,
  LAUNCHER_NAME,
  PLATFORM_NAMES,
  readPackedManifest,
  receiptTarballs,
  verifyReceipt,
  workflowFile,
} from "../scripts/candidate-receipt.mjs";
import { credentialJobProblems } from "../scripts/qualification/credential-job-guard.mjs";
import { spawnTarget } from "../scripts/qualification/spawn-target.mjs";

/**
 * OTSK-645, DEC-317 (a13). One candidate contract for the three module
 * repositories: a release workflow gets a pack-only mode, dispatched from a
 * named BRANCH ref with no tag, that packs the commit's tarballs and records
 * them in `candidate-receipt.json` beside `candidate-tarballs`. No stage,
 * publish, registry write, environment or credential step may be reachable
 * from it.
 *
 * OTSK-667 (opum-context#80 review B1/B2). The receipt's name and version come
 * from each packed tarball's own `package/package.json`, not from the bundle
 * metadata compared back to itself. These tests use REAL tarballs, so a
 * manifest that disagrees with the row refuses; the accept side is proved on a
 * real `npm pack`. The no-secrets scan is derived over every job a candidate
 * dispatch can run, not hardcoded to `pack`.
 *
 * OTSK-667 (second review: "the strict reader and npm can read DIFFERENT
 * manifests"). Every shape where the reader and npm's own reading could
 * disagree is a crafted, real gzipped tarball in READER_CASES, refused for its
 * own reason; the benign shape beside it is an accept control. Each one-line
 * guard is then dropped from the reader's source in turn, and a PREDICTED
 * SUBSET of cases is proved red while the rest keep their refusal.
 */

const RELEASE = join(
  import.meta.dir,
  "..",
  ".github",
  "workflows",
  "release.yml",
);

type Job = {
  if?: string;
  permissions?: Record<string, string>;
  environment?: unknown;
  needs?: string | string[];
  steps?: Array<{
    name?: string;
    uses?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
    run?: string;
  }>;
};

const TAG_GATE = "startsWith(github.ref, 'refs/tags/v')";

/**
 * OTSK-667 B2, second review: a job's `if` is tag-gated only when the
 * release-tag predicate is one whole `&&` conjunct. A substring check read
 * `TAG_GATE || startsWith(github.ref, 'refs/heads/')` as gated, so a branch
 * dispatch could reach the job it hides; `!TAG_GATE` was read as gated too.
 * Splitting on `&&` and requiring an exact conjunct makes both fail closed:
 * an unexplained expression is branch-reachable and therefore scanned.
 */
function isTagGated(expression: string | undefined): boolean {
  return String(expression ?? "")
    .split("&&")
    .map((conjunct) => conjunct.trim())
    .includes(TAG_GATE);
}

function stageGateProblems(jobs: Record<string, Job>): string[] {
  const problems: string[] = [];
  for (const [name, job] of Object.entries(jobs)) {
    if (name === "pack") continue;
    if (!isTagGated(job.if))
      problems.push(`${name}: not gated to a release tag`);
  }
  return problems;
}

/**
 * OTSK-667 B2: a job a candidate (branch) dispatch can run is any job whose
 * `if` does not carry the exact release-tag guard. A tag-gated job can never
 * run on a branch dispatch, so its `secrets.` reads (the release path's own
 * GITHUB_TOKEN and NPM_STAGE_TOKEN) are out of scope; every other job must be
 * secret-free. Derived rather than hardcoded to `pack`, so a job added later
 * without the guard is scanned instead of assumed.
 */
function candidateReachableJobs(
  jobs: Record<string, Job>,
): Array<[string, Job]> {
  return Object.entries(jobs).filter(([, job]) => !isTagGated(job.if));
}

function secretProblems(jobs: Record<string, Job>): string[] {
  return candidateReachableJobs(jobs)
    .filter(([, job]) => /\bsecrets\b/.test(JSON.stringify(job)))
    .map(([name]) => name);
}

/**
 * The pack job's scopes are EXACTLY what packing plus the one attestation step
 * needs. DEC-317 (a13) Q2 A adds id-token and attestations for the SHA-pinned
 * attest-build-provenance step only; anything else, or any environment, is a
 * credential path a branch dispatch could reach.
 */
const PACK_PERMISSIONS = {
  contents: "read",
  "id-token": "write",
  attestations: "write",
};

function packIsolationProblems(job: Job): string[] {
  const problems: string[] = [];
  if (job.if !== "startsWith(github.ref, 'refs/heads/')")
    problems.push("pack: if is not the branch gate");
  if (job.environment !== undefined)
    problems.push("pack: names an environment");
  const permissions = job.permissions ?? {};
  if (JSON.stringify(permissions) !== JSON.stringify(PACK_PERMISSIONS))
    problems.push(
      `pack: permissions are ${JSON.stringify(permissions)}, not ${JSON.stringify(PACK_PERMISSIONS)}`,
    );
  if (job.needs !== undefined) problems.push("pack: needs another job");
  // The only non-toolchain action a branch dispatch may reach is the
  // attestation step; it holds no secret and the token it uses is the
  // provenance signer, not a registry credential.
  const allowedActions =
    /^actions\/(checkout|setup-node|upload-artifact|attest-build-provenance)@/;
  for (const step of job.steps ?? []) {
    for (const key of Object.keys(step.env ?? {}))
      if (/TOKEN|SECRET|CREDENTIAL/.test(key))
        problems.push(`pack: step env ${key} looks like a credential`);
    if (step.uses && !allowedActions.test(step.uses))
      problems.push(
        `pack: step uses ${step.uses}, not an allowed packing action`,
      );
    if (/\bnpm (publish|stage|install -g)\b/.test(step.run ?? ""))
      problems.push("pack: a run step names a registry write");
    if (/secrets\./.test(step.run ?? ""))
      problems.push("pack: a run step names a secret");
  }
  return problems;
}

test("release.yml has the pack-only mode, and no stage or credential path is reachable from it", async () => {
  const text = await readFile(RELEASE, "utf8");
  const doc = yaml.load(text) as {
    on: {
      workflow_dispatch: { inputs: Record<string, Record<string, unknown>> };
    };
    jobs: Record<string, Job>;
  };

  // Positive controls: the file parsed and its two dispatch inputs exist, so a
  // missing anchor fails here rather than passing on nothing.
  expect(doc.jobs.pack).toBeDefined();
  expect(doc.on.workflow_dispatch.inputs.publish).toBeDefined();
  expect(doc.on.workflow_dispatch.inputs.rc).toEqual({
    description: expect.any(String),
    type: "string",
    default: "1",
    required: true,
  });

  expect(packIsolationProblems(doc.jobs.pack)).toEqual([]);
  expect(stageGateProblems(doc.jobs)).toEqual([]);

  // Mutating the PREDICATE's input, not the file: each refusal is proved to
  // fire rather than being vacuously true.
  expect(
    packIsolationProblems({ ...doc.jobs.pack, environment: "npm-release" }),
  ).toContain("pack: names an environment");
  expect(
    packIsolationProblems({
      ...doc.jobs.pack,
      permissions: { contents: "read" },
    }),
  ).toContain(
    `pack: permissions are {"contents":"read"}, not ${JSON.stringify(PACK_PERMISSIONS)}`,
  );
  // The attestation scope exists for one step, and one step only: removing the
  // step while keeping the scope is a wider token than the job needs.
  const attestSteps = (doc.jobs.pack.steps ?? []).filter((step) =>
    step.uses?.startsWith("actions/attest-build-provenance@"),
  );
  expect(attestSteps).toHaveLength(1);
  expect(attestSteps[0]?.with?.["subject-path"]).toBe(
    "candidate/tarballs/*.tgz",
  );
  const receiptStep = (doc.jobs.pack.steps ?? []).find(
    (step) => step.name === "Write and verify the candidate receipt",
  );
  expect(receiptStep?.run).toContain('--attestation-id "$ATTESTATION_ID"');
  expect(receiptStep?.env?.ATTESTATION_ID).toBe(
    "${{ steps.attest.outputs.attestation-id }}",
  );
  expect(packIsolationProblems({ ...doc.jobs.pack, if: "always()" })).toContain(
    "pack: if is not the branch gate",
  );
  expect(
    stageGateProblems({
      ...doc.jobs,
      publish: { ...doc.jobs.publish, if: "always()" },
    }),
  ).toContain("publish: not gated to a release tag");

  // OTSK-667 second review: the tag gate is an exact `&&` conjunct, not a
  // substring. `TAG_GATE || <branch ref>` used to read as gated (a branch
  // dispatch reaching a secret), and `!TAG_GATE` read as gated too.
  expect(isTagGated(`${TAG_GATE} && inputs.publish == true`)).toBe(true);
  for (const escaped of [
    `${TAG_GATE} || startsWith(github.ref, 'refs/heads/')`,
    `${TAG_GATE} || always()`,
    `!${TAG_GATE}`,
    `(${TAG_GATE})`,
  ]) {
    expect(isTagGated(escaped), escaped).toBe(false);
    expect(
      candidateReachableJobs({ helper: { if: escaped } }).map(([name]) => name),
      escaped,
    ).toEqual(["helper"]);
    expect(stageGateProblems({ helper: { if: escaped } }), escaped).toEqual([
      "helper: not gated to a release tag",
    ]);
  }

  // The artifact names, the retention floor and the run summary are the
  // contract's, not the workflow's convenience.
  const uploads = (doc.jobs.pack.steps ?? []).filter((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  expect(uploads.map((step) => step.with?.name).sort()).toEqual([
    "candidate-receipt",
    "candidate-tarballs",
  ]);
  for (const upload of uploads)
    expect(Number(upload.with?.["retention-days"])).toBeGreaterThanOrEqual(45);
  expect(
    (doc.jobs.pack.steps ?? []).some((step) =>
      /cat candidate-receipt\.json >> "\$GITHUB_STEP_SUMMARY"/.test(
        step.run ?? "",
      ),
    ),
  ).toBe(true);

  // DEC-317 (a13) Q1: the candidate packs at exactly X; N is never a package
  // version, so the step must not pass an rc.
  const packStep = (doc.jobs.pack.steps ?? []).find(
    (step) => step.name === "Pack the candidate tarballs",
  );
  expect(packStep?.run).toContain("--candidate");
  expect(packStep?.run).not.toContain("--launcher-rc");

  // OTSK-667 B2: a secret ANYWHERE in ANY job a candidate dispatch can run is
  // refused, in every access form (dot, bracket, and a bare `secrets` passed to
  // toJSON), and the branch gate is exact (an `|| true` must not slip past).
  expect(candidateReachableJobs(doc.jobs).map(([name]) => name)).toEqual([
    "pack",
  ]);
  expect(secretProblems(doc.jobs)).toEqual([]);
  expect(doc.jobs.pack.if).toBe("startsWith(github.ref, 'refs/heads/')");
  for (const mutant of [
    { env: { R: "${{ secrets.E2E_RECEIPT_READ_TOKEN }}" } },
    { env: { R: "${{ secrets['E2E_RECEIPT_READ_TOKEN'] }}" } },
    { run: "echo ${{ toJSON(secrets) }}" },
  ]) {
    const job = { ...doc.jobs.pack, steps: [mutant] };
    expect(secretProblems({ ...doc.jobs, pack: job })).toEqual(["pack"]);
  }
  // The derived set is load-bearing: a SECOND branch-reachable job carrying a
  // secret is refused, and a tag-gated job carrying one is not (the scoping is
  // proved in both directions).
  const leakedHelper = {
    helper: { if: "always()", steps: [{ env: { R: "${{ secrets['X'] }}" } }] },
  };
  expect(
    candidateReachableJobs({ ...doc.jobs, ...leakedHelper }).map(
      ([name]) => name,
    ),
  ).toEqual(["pack", "helper"]);
  expect(secretProblems({ ...doc.jobs, ...leakedHelper })).toEqual(["helper"]);
  const gatedHelper = {
    helper2: { if: TAG_GATE, steps: [{ run: "echo ${{ secrets.X }}" }] },
  };
  expect(secretProblems({ ...doc.jobs, ...gatedHelper })).toEqual([]);
  expect(
    packIsolationProblems({
      ...doc.jobs.pack,
      if: "startsWith(github.ref, 'refs/heads/') || true",
    }),
  ).toContain("pack: if is not the branch gate");

  // N4: the stage jobs keep EXACT tag gates, and the branch refusal exits 2.
  expect(isTagGated(doc.jobs.gate.if)).toBe(true);
  expect(doc.jobs.gate.if).toBe(TAG_GATE);
  expect(doc.jobs.plan.if).toBe(TAG_GATE);
  expect(doc.jobs.record.if).toBe(`${TAG_GATE} && inputs.publish == true`);
  const refuseStep = (doc.jobs.pack.steps ?? []).find(
    (step) => step.name === "Refuse a branch dispatch that asks to publish",
  );
  expect(refuseStep?.run).toContain("exit 2");

  // AC4: the OTSK-630 credential-job scanner still reports zero problems.
  expect(credentialJobProblems(text)).toEqual([]);
});

const SHA = "c".repeat(40);
const ENV = {
  GITHUB_SHA: SHA,
  GITHUB_REF: "refs/heads/release/1.0.0-rc",
  GITHUB_RUN_ID: "1234567",
  GITHUB_RUN_ATTEMPT: "2",
  RC: "3",
  ATTESTATION_ID: "1234567",
  GITHUB_REPOSITORY: "opum-ai/opum-tasks",
  GITHUB_WORKFLOW_REF:
    "opum-ai/opum-tasks/.github/workflows/release.yml@refs/heads/release/1.0.0-rc",
};

const VERSION = "1.0.0";

type Row = { name: string; filename: string };

/** `npm pack`'s archive name for `<name>@<version>`. */
const tarballName = (name: string, version: string) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

const LAUNCHER: Row = {
  name: LAUNCHER_NAME,
  filename: tarballName(LAUNCHER_NAME, VERSION),
};
const ALIAS: Row = {
  name: ALIAS_NAME,
  filename: tarballName(ALIAS_NAME, VERSION),
};
const PLATFORM_ROWS: Row[] = PLATFORM_NAMES.map((name) => ({
  name,
  filename: tarballName(name, VERSION),
}));
const ROWS: Row[] = [LAUNCHER, ALIAS, ...PLATFORM_ROWS];

// --- tar fixtures -----------------------------------------------------------------------------

type Member = {
  name: string;
  body?: string | Buffer;
  typeflag?: string;
  prefix?: string;
  /** A linkpath, which node-tar forbids on a regular file and skips it for. */
  linkpath?: string;
  magic?: string;
  version?: string;
  /** A raw 12-byte size field, to craft a non-octal or space-padded one. */
  sizeField?: string;
  /** Encode the size as GNU base-256 instead of octal. */
  base256Size?: boolean;
  /** Store a checksum one greater than the correct one. */
  corruptChecksum?: boolean;
  /** A raw 8-byte checksum field (non-octal, or a chosen value). */
  checksumText?: string;
  /**
   * Write the correct sum as EIGHT octal digits with no NUL/space terminator,
   * the shape node-tar's 12-byte checksum read turns into a different number.
   */
  checksumOctal8?: boolean;
  /** A non-zero byte at prefix offset 130 (block byte 475), node-tar's long-prefix flag. */
  prefixJunk?: boolean;
};

function headerFor(member: Member, size: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(member.name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  if (member.base256Size) {
    header.write("00000000000\0", 124);
    header[124] = 0x80;
    header[135] = size & 0xff;
  } else if (member.sizeField !== undefined) {
    header.write(member.sizeField, 124, 12, "utf8");
  } else {
    header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
  }
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write(member.typeflag ?? "0", 156, 1, "utf8");
  header.write(member.linkpath ?? "", 157, 100, "utf8");
  header.write(member.magic ?? "ustar\0", 257);
  header.write(member.version ?? "00", 263);
  header.write(member.prefix ?? "", 345, 155, "utf8");
  if (member.prefixJunk) header[475] = 1;
  if (member.checksumText !== undefined) {
    header.write(member.checksumText, 148, 8, "utf8");
  } else {
    let sum = 0;
    for (const byte of header) sum += byte;
    if (member.corruptChecksum) sum += 1;
    // `sum` includes the 8 spaces at 148..155, and the checksum field is the
    // sum with those bytes read as spaces, so either encoding is correct.
    if (member.checksumOctal8)
      header.write(sum.toString(8).padStart(8, "0"), 148, 8, "ascii");
    else header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
  }
  return header;
}

/** A real member: a valid header and its body, padded to whole blocks. */
function tarEntry(member: Member): Buffer {
  const body = Buffer.from(member.body ?? "");
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  body.copy(padded);
  return Buffer.concat([headerFor(member, body.length), padded]);
}

const zeroBlock = () => Buffer.alloc(512);
const endBlocks = () => Buffer.alloc(1024);
/** Gzip concatenated blocks: every crafted case is a real gzipped tar. */
const packed = (...parts: Buffer[]) => gzipSync(Buffer.concat(parts));

const MANIFEST = (over: Record<string, unknown> = {}) =>
  Buffer.from(
    JSON.stringify({ name: LAUNCHER_NAME, version: VERSION, ...over }),
  );
const manifestEntry = (manifest: Buffer = MANIFEST()) =>
  tarEntry({ name: "package/package.json", body: manifest });
const fileEntry = (name = "package/index.js") =>
  tarEntry({ name, body: Buffer.from("x") });

const validRaw = () =>
  Buffer.concat([manifestEntry(), fileEntry(), endBlocks()]);
const validArchive = () => gzipSync(validRaw());

/** The npm-reading attacks, each an otherwise-valid real gzipped tarball. */

/**
 * Attack 3 (bad checksum): a member whose header checksum fails and whose
 * declared 1024-byte body is a valid `package/package.json` header plus an rc
 * manifest. node-tar warns (`TAR_ENTRY_INVALID`) and resumes 512 bytes later,
 * so npm parses that embedded header and installs the rc manifest; a reader
 * that trusted the declared size would skip straight past it.
 */
function junkBodyWithEmbeddedManifest(): Buffer {
  const header = headerFor(
    { name: "package/package.json" },
    MANIFEST({ version: `${VERSION}-rc.3` }).length,
  );
  const body = Buffer.alloc(512);
  MANIFEST({ version: `${VERSION}-rc.3` }).copy(body);
  return Buffer.concat([header, body]);
}

const junkWithBadChecksum = () =>
  tarEntry({
    name: "package/junk.bin",
    body: junkBodyWithEmbeddedManifest(),
    corruptChecksum: true,
  });
const junkWithGoodChecksum = () =>
  tarEntry({ name: "package/junk.bin", body: junkBodyWithEmbeddedManifest() });

type ReaderCase = {
  label: string;
  bytes: Buffer;
  reason: RegExp;
  guard: string;
};

/**
 * Every ambiguous shape the strict reader refuses, each otherwise a valid
 * archive so the tag is the ONE guard that refuses it (the typeflag cases
 * share one guard by design, and the two data-after-end cases share one).
 */
const READER_CASES: ReaderCase[] = [
  {
    label: "gzip",
    guard: "gzip",
    bytes: Buffer.from("this is not a gzip tarball"),
    reason: /not a gzipped archive/,
  },
  {
    label: "empty",
    guard: "empty",
    bytes: gzipSync(Buffer.alloc(0)),
    reason: /decompresses to no bytes/,
  },
  {
    label: "whole-blocks",
    guard: "whole-blocks",
    bytes: gzipSync(Buffer.concat([validRaw(), Buffer.from("abc")])),
    reason: /whole 512-byte blocks/,
  },
  // Attack 1: a SECOND first path component. pacote extracts with strip: 1 and
  // the LAST entry wins, so `x/package.json` installs over the manifest.
  {
    label: "second-first-component",
    guard: "first-component",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "x/package.json",
        body: MANIFEST({ version: `${VERSION}-rc.3` }),
      }),
      endBlocks(),
    ),
    reason: /first component/,
  },
  // Attack 2: data after the FIRST end-of-archive block. node-tar ends only at
  // the SECOND zero block, so it reads the rc manifest that follows one zero
  // block; the strict reader refuses at the first zero block.
  {
    label: "data-after-first-zero",
    guard: "data-after-end",
    bytes: packed(
      manifestEntry(),
      zeroBlock(),
      manifestEntry(MANIFEST({ version: `${VERSION}-rc.3` })),
      endBlocks(),
    ),
    reason: /after the first end-of-archive block/,
  },
  // The same shape with a non-manifest member, so dropping the guard ACCEPTS
  // the archive: the refusal is the placement alone, not the member's name.
  {
    label: "data-after-first-zero-file",
    guard: "data-after-end",
    bytes: packed(
      manifestEntry(),
      zeroBlock(),
      fileEntry("package/evil.js"),
      endBlocks(),
    ),
    reason: /after the first end-of-archive block/,
  },
  // Attack 3: a bad-checksum header (see junkWithBadChecksum).
  {
    label: "bad-checksum",
    guard: "checksum",
    bytes: packed(manifestEntry(), junkWithBadChecksum(), endBlocks()),
    reason: /fails its checksum/,
  },
  {
    label: "checksum-width",
    // The checksum field is EIGHT octal digits with no NUL/space terminator, so
    // node-tar's 12-byte read continues into the typeflag and doubles the
    // number eight times; npm then warns and skips the header, parsing this
    // body as a full manifest stream (the rc decoy inside it) while a reader
    // that reads only 8 bytes accepts the header and skips to the X manifest.
    guard: "checksum",
    bytes: packed(
      tarEntry({
        name: "package/junk.bin",
        body: Buffer.concat([
          tarEntry({
            name: "package/package.json",
            body: MANIFEST({ version: `${VERSION}-rc.3` }),
          }),
          endBlocks(),
        ]),
        checksumOctal8: true,
      }),
      manifestEntry(),
      endBlocks(),
    ),
    reason: /fails its checksum/,
  },
  {
    label: "checksum-non-octal",
    // The checksum field is parsed by the same strict-octal helper as the
    // size, so this shares the octal-digits guard rather than owning one.
    guard: "octal-digits",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/c.js",
        body: Buffer.from("x"),
        checksumText: "abcdefgh",
      }),
      endBlocks(),
    ),
    reason: /not octal/,
  },
  {
    label: "ustar",
    guard: "ustar",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/gnu.js",
        body: Buffer.from("x"),
        magic: "ustar ",
        version: " \0",
      }),
      endBlocks(),
    ),
    reason: /not a POSIX ustar header/,
  },
  {
    label: "pax",
    guard: "typeflag",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/pax",
        body: Buffer.from("pax body"),
        typeflag: "x",
      }),
      endBlocks(),
    ),
    reason: /pax extended header/,
  },
  {
    label: "gnu-longname",
    guard: "typeflag",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/long",
        body: Buffer.from("name"),
        typeflag: "L",
      }),
      endBlocks(),
    ),
    reason: /GNU long name header/,
  },
  {
    label: "directory",
    guard: "typeflag",
    bytes: packed(
      manifestEntry(),
      tarEntry({ name: "package/dir", typeflag: "5" }),
      endBlocks(),
    ),
    reason: /a directory/,
  },
  {
    label: "symlink",
    guard: "typeflag",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/link",
        body: Buffer.from("target"),
        typeflag: "2",
      }),
      endBlocks(),
    ),
    reason: /only regular files/,
  },
  {
    label: "linkpath",
    // node-tar only warns when a regular file carries a linkpath, and SKIPS
    // the entry. On the manifest itself that means npm finds no manifest at
    // all; a reader that counted it would bind bytes npm cannot install.
    guard: "linkpath",
    bytes: packed(
      tarEntry({
        name: "package/package.json",
        body: MANIFEST({ version: `${VERSION}-rc.3` }),
        linkpath: "target",
      }),
      endBlocks(),
    ),
    reason: /carries a linkpath/,
  },
  {
    label: "empty-segment",
    guard: "empty-segment",
    bytes: packed(manifestEntry(), fileEntry("package//evil.js"), endBlocks()),
    reason: /empty path segment/,
  },
  {
    label: "dot-segment",
    guard: "dot-segment",
    bytes: packed(
      manifestEntry(),
      fileEntry("package/../evil.js"),
      endBlocks(),
    ),
    reason: /has a "\." or "\.\." path segment/,
  },
  {
    label: "first-component",
    guard: "first-component",
    bytes: packed(manifestEntry(), fileEntry("other/evil.js"), endBlocks()),
    reason: /single package\/ first component/,
  },
  {
    label: "backslash",
    guard: "backslash",
    bytes: packed(manifestEntry(), fileEntry("package/a\\b.js"), endBlocks()),
    reason: /contains a backslash/,
  },
  // Names that are not byte-equal to the manifest but land on it: a case
  // variant, the Unicode fold APFS/HFS+ uses that JavaScript's toLowerCase
  // does not model (U+017F LONG S upper-cases to "S"), and a trailing dot,
  // which Windows trims. darwin and win32 are both published platforms, so
  // pacote's extraction writes the variant OVER package/package.json.
  {
    label: "manifest-case",
    guard: "manifest-case",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/Package.json",
        body: MANIFEST({ version: `${VERSION}-rc.3` }),
      }),
      endBlocks(),
    ),
    reason: /folds onto package\/package\.json/,
  },
  {
    label: "manifest-long-s",
    guard: "manifest-case",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/package.jſon",
        body: MANIFEST({ version: `${VERSION}-rc.3` }),
      }),
      endBlocks(),
    ),
    reason: /folds onto package\/package\.json/,
  },
  {
    label: "manifest-trailing-dot",
    guard: "manifest-case",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/package.json.",
        body: MANIFEST({ version: `${VERSION}-rc.3` }),
      }),
      endBlocks(),
    ),
    reason: /folds onto package\/package\.json/,
  },
  {
    label: "manifest-nested",
    // npm would have to create package.json as a directory for this member,
    // and the manifest entry then fails to extract (EISDIR / ENOTEMPTY).
    guard: "manifest-nested",
    bytes: packed(
      manifestEntry(),
      fileEntry("package/package.json/x"),
      endBlocks(),
    ),
    reason: /nested under package\/package\.json/,
  },
  {
    label: "prefix-junk",
    // node-tar composes the prefix UNCONDITIONALLY when block byte 475 is
    // non-zero, reading this as `/package/package.json`, so the stripped
    // manifest never reaches <dir>/package.json.
    guard: "empty-segment",
    bytes: packed(
      tarEntry({
        name: "package/package.json",
        body: MANIFEST(),
        prefixJunk: true,
      }),
      endBlocks(),
    ),
    reason: /empty path segment/,
  },
  {
    label: "truncated",
    guard: "truncated",
    bytes: packed(
      manifestEntry(),
      headerFor({ name: "package/big.js" }, 4096),
      endBlocks(),
    ),
    reason: /runs past the end of the archive/,
  },
  {
    label: "non-octal-size",
    guard: "octal-digits",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/big.js",
        body: Buffer.from("x"),
        sizeField: "00000000 09\0",
      }),
      endBlocks(),
    ),
    reason: /not octal/,
  },
  {
    label: "base256-size",
    guard: "octal-base256",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/big.js",
        body: Buffer.from("12345"),
        base256Size: true,
      }),
      endBlocks(),
    ),
    reason: /base-256/,
  },
  {
    label: "one-zero-block",
    guard: "two-end-blocks",
    bytes: packed(manifestEntry(), fileEntry(), zeroBlock()),
    reason: /ends with 1 zero block/,
  },
  {
    label: "two-package-json",
    guard: "one-manifest",
    bytes: packed(manifestEntry(), manifestEntry(), endBlocks()),
    reason: /holds 2 package\/package\.json entries|does not carry exactly one/,
  },
  {
    label: "zero-package-json",
    guard: "one-manifest",
    bytes: packed(fileEntry(), endBlocks()),
    reason: /does not carry exactly one/,
  },
  {
    label: "manifest-not-json",
    guard: "manifest-json",
    bytes: packed(
      tarEntry({ name: "package/package.json", body: Buffer.from("not json") }),
      endBlocks(),
    ),
    reason: /not valid JSON/,
  },
  {
    label: "manifest-not-object",
    guard: "manifest-object",
    bytes: packed(
      tarEntry({ name: "package/package.json", body: Buffer.from("[]") }),
      endBlocks(),
    ),
    reason: /not a JSON object/,
  },
  {
    label: "manifest-no-name",
    guard: "manifest-name-field",
    bytes: packed(
      tarEntry({
        name: "package/package.json",
        body: Buffer.from(JSON.stringify({ version: VERSION })),
      }),
      endBlocks(),
    ),
    reason: /no non-empty name/,
  },
  {
    label: "manifest-no-version",
    guard: "manifest-version-field",
    bytes: packed(
      tarEntry({
        name: "package/package.json",
        body: Buffer.from(JSON.stringify({ name: LAUNCHER_NAME })),
      }),
      endBlocks(),
    ),
    reason: /no non-empty version/,
  },
];

test("the strict reader accepts the benign shapes and refuses every npm-ambiguous one for its own reason", () => {
  // Accept controls, each the benign counterpart of a refusal above: a crafted
  // npm-pack shape, a NUL typeflag, a ustar prefix that composes to the same
  // path npm reads, and the SAME junk member with a valid checksum (so the
  // bad-checksum refusal is the checksum, not the archive).
  for (const [label, bytes] of [
    ["crafted", validArchive()],
    [
      "NUL typeflag",
      packed(
        manifestEntry(),
        tarEntry({
          name: "package/nul.js",
          body: Buffer.from("x"),
          typeflag: "\0",
        }),
        endBlocks(),
      ),
    ],
    [
      "ustar prefix",
      packed(
        tarEntry({ name: "package.json", prefix: "package", body: MANIFEST() }),
        fileEntry(),
        endBlocks(),
      ),
    ],
    [
      "junk member with a good checksum",
      packed(manifestEntry(), junkWithGoodChecksum(), endBlocks()),
    ],
    [
      // npm parses package.json through json-parse-even-better-errors, which
      // strips one leading BOM; a real tarball with a BOM manifest must pass.
      "BOM manifest",
      packed(
        tarEntry({
          name: "package/package.json",
          body: `﻿${JSON.stringify({ name: LAUNCHER_NAME, version: VERSION })}`,
        }),
        endBlocks(),
      ),
    ],
  ] as const) {
    expect(readPackedManifest(bytes, label).name, label).toBe(LAUNCHER_NAME);
  }
  for (const c of READER_CASES)
    expect(() => readPackedManifest(c.bytes, c.label), c.label).toThrow(
      c.reason,
    );
});

// --- each guard is load-bearing: drop it from the source and prove a predicted subset red ------

const readerSource = await readFile(
  join(import.meta.dir, "..", "scripts", "candidate-receipt.mjs"),
  "utf8",
);

/** Remove the one-line guard below `// GUARD:<id>` and return the mutant. */
function dropGuard(source: string, guard: string): string {
  // Match the whole marker line: `empty` is a prefix of `empty-segment`, so a
  // bare indexOf would drop the wrong guard.
  const marker = `// GUARD:${guard}\n`;
  const at = source.indexOf(marker);
  if (at === -1)
    throw new Error(`the reader source has no ${marker.trim()} marker line`);
  const guardEnd = source.indexOf("\n", at + marker.length);
  if (guardEnd === -1)
    throw new Error(`the ${marker.trim()} marker has no guard line`);
  return source.slice(0, at + marker.length) + source.slice(guardEnd + 1);
}

let mutantCount = 0;
type ReaderModule = {
  readPackedManifest: (bytes: Uint8Array, filename?: string) => unknown;
};
async function importMutant(guard: string): Promise<ReaderModule> {
  // Written beside the source, not in os.tmpdir(): the module imports
  // `./qualification/native-execution-receipt.mjs`, which a copy elsewhere
  // cannot resolve. Removed in the finally, so the tree is left clean.
  const file = join(
    import.meta.dir,
    "..",
    "scripts",
    `candidate-receipt.mutant-${process.pid}-${mutantCount}.mjs`,
  );
  mutantCount += 1;
  await writeFile(file, dropGuard(readerSource, guard));
  try {
    return (await import(pathToFileURL(file).href)) as ReaderModule;
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * What a case does when ITS guard is dropped. `accepts` proves a DECISION
 * guard: without it the crafted archive is taken. `fallback` proves a MESSAGE
 * guard: without it the archive is still refused, but through the named
 * fallback, because the guard's job is to name the refusal more precisely.
 * `crashes` is used only for the gzip guard, whose removal makes the function
 * dereference the absent decompression rather than refuse anything.
 */
type Outcome =
  | { kind: "accepts" }
  | { kind: "fallback"; reason: RegExp }
  | { kind: "crashes" };

const accepts: Outcome = { kind: "accepts" };
const crashes: Outcome = { kind: "crashes" };
const fallback = (reason: RegExp): Outcome => ({ kind: "fallback", reason });

/**
 * One entry per guard, each naming every case it refuses. The set is asserted
 * equal to the source's marker set, so a new guard cannot ship unproven, and
 * every ReaderCase's `guard` is asserted to appear here with that case named.
 */
const MUTATIONS: Array<{ guard: string; outcomes: Record<string, Outcome> }> = [
  { guard: "gzip", outcomes: { gzip: crashes } },
  { guard: "empty", outcomes: { empty: fallback(/ends with 0 zero block/) } },
  { guard: "whole-blocks", outcomes: { "whole-blocks": accepts } },
  {
    guard: "data-after-end",
    outcomes: {
      "data-after-first-zero": fallback(/does not carry exactly one/),
      "data-after-first-zero-file": accepts,
    },
  },
  {
    guard: "checksum",
    outcomes: { "bad-checksum": accepts, "checksum-width": accepts },
  },
  {
    guard: "octal-base256",
    outcomes: { "base256-size": fallback(/not octal/) },
  },
  {
    guard: "octal-digits",
    outcomes: {
      "non-octal-size": fallback(/fails its checksum|not a POSIX ustar/),
      "checksum-non-octal": fallback(/fails its checksum/),
    },
  },
  { guard: "ustar", outcomes: { ustar: accepts } },
  { guard: "linkpath", outcomes: { linkpath: accepts } },
  {
    guard: "typeflag",
    outcomes: {
      pax: accepts,
      "gnu-longname": accepts,
      directory: accepts,
      symlink: accepts,
    },
  },
  {
    guard: "empty-segment",
    outcomes: {
      "empty-segment": accepts,
      "prefix-junk": fallback(/single package\/ first component/),
    },
  },
  { guard: "dot-segment", outcomes: { "dot-segment": accepts } },
  {
    guard: "first-component",
    outcomes: { "first-component": accepts, "second-first-component": accepts },
  },
  { guard: "backslash", outcomes: { backslash: accepts } },
  {
    guard: "manifest-case",
    outcomes: {
      "manifest-case": accepts,
      "manifest-long-s": accepts,
      "manifest-trailing-dot": accepts,
    },
  },
  { guard: "manifest-nested", outcomes: { "manifest-nested": accepts } },
  {
    guard: "truncated",
    outcomes: { truncated: fallback(/ends with 0 zero block/) },
  },
  { guard: "two-end-blocks", outcomes: { "one-zero-block": accepts } },
  {
    guard: "one-manifest",
    outcomes: { "two-package-json": accepts, "zero-package-json": accepts },
  },
  {
    guard: "manifest-json",
    outcomes: { "manifest-not-json": fallback(/not a JSON object/) },
  },
  {
    guard: "manifest-object",
    outcomes: { "manifest-not-object": fallback(/no non-empty name/) },
  },
  {
    guard: "manifest-name-field",
    outcomes: { "manifest-no-name": accepts },
  },
  {
    guard: "manifest-version-field",
    outcomes: { "manifest-no-version": accepts },
  },
];

test("dropping each guard either accepts its case or changes the named refusal, and no guard escapes the matrix", async () => {
  // Coverage: the matrix and the source's markers are the same set, and every
  // crafted case names a guard that actually predicts it.
  const markers = [...readerSource.matchAll(/^\s*\/\/ GUARD:(\S+)\s*$/gmu)].map(
    (match) => match[1],
  );
  expect(new Set(markers)).toEqual(new Set(MUTATIONS.map((m) => m.guard)));
  const byGuard = new Map(MUTATIONS.map((m) => [m.guard, m.outcomes]));
  for (const c of READER_CASES) {
    const outcomes = byGuard.get(c.guard);
    expect(outcomes, `${c.label} names guard ${c.guard}`).toBeDefined();
    expect(
      Object.keys(outcomes ?? {}),
      `${c.label} is predicted under its own guard`,
    ).toContain(c.label);
  }

  // Clean controls: with every guard in place, each case refuses for its own
  // reason and the benign archive is accepted.
  for (const c of READER_CASES)
    expect(() => readPackedManifest(c.bytes, c.label), c.label).toThrow(
      c.reason,
    );
  expect(() => readPackedManifest(validArchive())).not.toThrow();

  for (const { guard, outcomes } of MUTATIONS) {
    const mutant = await importMutant(guard);
    for (const c of READER_CASES) {
      let refused = false;
      let message = "";
      let returned = false;
      try {
        mutant.readPackedManifest(c.bytes, c.label);
        returned = true;
      } catch (caught) {
        refused = true;
        message = caught instanceof Error ? caught.message : String(caught);
      }
      const outcome = outcomes[c.label];
      if (outcome === undefined) {
        // Not this guard's case: it must still refuse for its own reason.
        expect(refused, `${guard} mutant must not touch ${c.label}`).toBe(true);
        expect(
          message,
          `${guard} mutant must leave ${c.label} as it was`,
        ).toMatch(c.reason);
        continue;
      }
      if (outcome.kind === "accepts")
        expect(returned, `${guard} mutant should accept ${c.label}`).toBe(true);
      else if (outcome.kind === "crashes") {
        // A refused-with-a-different-error case, e.g. a TypeError from the
        // absent decompression; it must not be our refusals, which all carry
        // the `${filename}: ` prefix.
        expect(refused, `${guard} mutant should not run cleanly`).toBe(true);
        expect(
          message.startsWith(`${c.label}: `),
          `${guard} mutant should fail before any refusal, not refuse ${c.label} cleanly`,
        ).toBe(false);
      } else {
        expect(refused, `${guard} mutant should still refuse ${c.label}`).toBe(
          true,
        );
        expect(
          message,
          `${guard} mutant should refuse ${c.label} through its fallback`,
        ).toMatch(outcome.reason);
      }
    }
  }
});

// --- real npm pack: the accept case, and the pax shape refused deliberately --------------------

/** Walk the raw headers of a gzipped tarball, for test evidence only. */
function rawHeaders(bytes: Buffer) {
  const tar = gunzipSync(bytes);
  const headers: Array<{
    name: string;
    prefix: string;
    typeflag: string;
    size: number;
  }> = [];
  const cstring = (block: Buffer, at: number, length: number) => {
    const raw = block.subarray(at, at + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? length : end).toString("utf8");
  };
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      offset += 512;
      continue;
    }
    const size = Number.parseInt(cstring(header, 124, 12).trim(), 8) || 0;
    headers.push({
      name: cstring(header, 0, 100),
      prefix: cstring(header, 345, 155),
      typeflag: String.fromCharCode(header[156]),
      size,
    });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return headers;
}

async function npmPack(
  directory: string,
  into: string,
  expected: string,
): Promise<Buffer> {
  const target = spawnTarget("npm", [
    "pack",
    "--ignore-scripts",
    "--pack-destination",
    into,
    "--json",
  ]);
  const result = spawnSync(target.executable, target.argv, {
    cwd: directory,
    encoding: "utf8",
    windowsVerbatimArguments: target.verbatim,
    env: {
      ...process.env,
      npm_config_cache: join(into, "..", "npm-cache"),
      npm_config_update_notifier: "false",
    },
  });
  if (result.status !== 0)
    throw new Error(
      `npm pack failed in ${directory}: ${result.stderr || result.stdout}`,
    );
  return readFile(join(into, expected));
}

test("a REAL npm pack of this repository's launcher is accepted, every member under the 100-byte name field (OTSK-667)", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk645-launcher-"));
  try {
    const directory = join(root, "launcher");
    await mkdir(join(directory, "bin"), { recursive: true });
    // The repository's own manifest and its declared `files`, so this is the
    // archive the bundle builder packs, not a stand-in for it.
    for (const relative of [
      "package.json",
      "bin/opum-tasks.cjs",
      "README.md",
      "LICENSE",
    ]) {
      await copyFile(
        join(import.meta.dir, "..", relative),
        join(directory, relative),
      );
    }
    const into = join(root, "out");
    await mkdir(into, { recursive: true });
    const bytes = await npmPack(
      directory,
      into,
      tarballName(LAUNCHER_NAME, VERSION),
    );

    // The positive control: this IS the shape read below -- no pax, no GNU
    // long name, no prefix, every name inside the 100-byte ustar field.
    const headers = rawHeaders(bytes);
    expect(headers.length).toBeGreaterThan(0);
    expect(headers.map((header) => header.typeflag).sort()).toEqual(
      headers.map(() => "0"),
    );
    for (const header of headers) {
      expect(header.prefix).toBe("");
      expect(Buffer.byteLength(header.name, "utf8")).toBeLessThanOrEqual(100);
    }
    expect(headers.map((header) => header.name)).toContain(
      "package/bin/opum-tasks.cjs",
    );

    const manifest = readPackedManifest(bytes, "launcher");
    expect(manifest.name).toBe(LAUNCHER_NAME);
    expect(manifest.version).toBe(VERSION);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

test("a real npm pack whose basename exceeds the 100-byte name field carries a pax header and is refused deliberately", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk645-pax-"));
  try {
    const directory = join(root, "long-path");
    await mkdir(join(directory, "sub"), { recursive: true });
    await writeFile(
      join(directory, "package.json"),
      `${JSON.stringify({ name: "long-path-probe", version: VERSION })}\n`,
    );
    // A 123-byte basename cannot fit the 100-byte name field, so npm's writer
    // emits a pax extended header (measured 2026-12-12).
    await writeFile(join(directory, "sub", `${"a".repeat(120)}.js`), "x\n");
    const into = join(root, "out");
    await mkdir(into, { recursive: true });
    const bytes = await npmPack(
      directory,
      into,
      `long-path-probe-${VERSION}.tgz`,
    );

    // The premise is measured, not assumed: the real pack carries a pax header.
    expect(rawHeaders(bytes).some((header) => header.typeflag === "x")).toBe(
      true,
    );
    expect(() => readPackedManifest(bytes, "long-path")).toThrow(
      /pax extended header/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

test("a real npm pack of a path over 100 bytes whose basename fits uses the ustar prefix, and is accepted", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk645-prefix-"));
  try {
    const directory = join(root, "long-prefix");
    const nested = "d".repeat(96);
    await mkdir(join(directory, "sub", nested), { recursive: true });
    await writeFile(
      join(directory, "package.json"),
      `${JSON.stringify({ name: "long-prefix-probe", version: VERSION })}\n`,
    );
    // The package-relative path is 109 bytes, but its basename is 8, so
    // node-tar splits it into a ustar prefix plus name and emits NO pax.
    await writeFile(join(directory, "sub", nested, "short.js"), "x\n");
    const into = join(root, "out");
    await mkdir(into, { recursive: true });
    const bytes = await npmPack(
      directory,
      into,
      `long-prefix-probe-${VERSION}.tgz`,
    );

    // Both halves measured: no pax, and a real prefixed member the reader must
    // compose rather than refuse.
    const headers = rawHeaders(bytes);
    expect(headers.some((header) => header.typeflag === "x")).toBe(false);
    expect(
      headers.some((header) => header.prefix !== ""),
      "the real pack carries a ustar prefix",
    ).toBe(true);
    const manifest = readPackedManifest(bytes, "long-prefix");
    expect(manifest.name).toBe("long-prefix-probe");
    expect(manifest.version).toBe(VERSION);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

// --- the receipt -------------------------------------------------------------------------------

/** Packs a tiny real package with `npm pack` and returns the archive bytes. */
async function realPack(name: string, version: string, root: string) {
  const dir = join(root, `pack-${name.replace(/[^a-z0-9]+/gi, "-")}`);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    `${JSON.stringify({ name, version })}\n`,
  );
  await writeFile(join(dir, "index.js"), "module.exports = 1;\n");
  const out = join(root, "real-pack-out");
  await mkdir(out, { recursive: true });
  return npmPack(dir, out, tarballName(name, version));
}

/** The bundle metadata a real builder writes, with typed refusals injected. */
function metadataFixture(overrides: Record<string, unknown> = {}) {
  return {
    sourceCommit: SHA,
    version: VERSION,
    artifactProvenance: "committed",
    packages: PLATFORM_ROWS.map((row) => ({
      name: row.name,
      tarball: row.filename,
    })),
    launcher: {
      name: LAUNCHER.name,
      stagedVersion: VERSION,
      stagedTarball: LAUNCHER.filename,
    },
    alias: {
      name: ALIAS.name,
      stagedVersion: VERSION,
      stagedTarball: ALIAS.filename,
    },
    ...overrides,
  } as Parameters<typeof receiptTarballs>[0];
}

async function bundleFixture({
  real = false,
  launcherVersion = VERSION,
  aliasVersion = VERSION,
  manifestFor = (row: Row) => ({ name: row.name, version: VERSION }),
  launcherFilename = LAUNCHER.filename,
}: {
  real?: boolean;
  launcherVersion?: string;
  aliasVersion?: string;
  manifestFor?: (row: Row) => { name: string; version: string };
  launcherFilename?: string;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "otsk645-"));
  const bundle = join(root, "candidate");
  await mkdir(join(bundle, "tarballs"), { recursive: true });
  await mkdir(join(bundle, "evidence"), { recursive: true });
  await writeFile(
    join(bundle, "evidence", "package-metadata.json"),
    JSON.stringify({
      sourceCommit: SHA,
      version: VERSION,
      artifactProvenance: "committed",
      packages: PLATFORM_ROWS.map((row) => ({
        name: row.name,
        tarball: row.filename,
      })),
      launcher: {
        name: LAUNCHER.name,
        stagedVersion: launcherVersion,
        stagedTarball: launcherFilename,
      },
      alias: {
        name: ALIAS.name,
        stagedVersion: aliasVersion,
        stagedTarball: ALIAS.filename,
      },
    }),
  );
  for (const row of ROWS) {
    const manifest = manifestFor(row);
    const bytes = real
      ? await realPack(manifest.name, manifest.version, root)
      : packed(
          tarEntry({
            name: "package/package.json",
            body: `${JSON.stringify({ name: manifest.name, version: manifest.version })}\n`,
          }),
          endBlocks(),
        );
    await writeFile(join(bundle, "tarballs", row.filename), bytes);
  }
  return { root, bundle };
}

test("the receipt binds exactly the eight pinned names; a renamed or extra package refuses (OTSK-667 second review)", () => {
  expect(receiptTarballs(metadataFixture()).map((row) => row.name)).toEqual([
    ...CANDIDATE_NAMES,
  ]);
  // A renamed launcher or alias is refused by name, not copied into a receipt.
  expect(() =>
    receiptTarballs(
      metadataFixture({
        launcher: {
          name: "@opum-ai/tasks-evil",
          stagedVersion: VERSION,
          stagedTarball: tarballName("@opum-ai/tasks-evil", VERSION),
        },
      }),
    ),
  ).toThrow(/row for @opum-ai\/tasks names/);
  expect(() =>
    receiptTarballs(
      metadataFixture({
        alias: {
          name: LAUNCHER_NAME,
          stagedVersion: VERSION,
          stagedTarball: tarballName(LAUNCHER_NAME, VERSION),
        },
      }),
    ),
  ).toThrow(/row for @opum-ai\/quest names/);
  // A ninth package, a missing platform, and a duplicated platform each refuse.
  const packages = () =>
    PLATFORM_ROWS.map((row) => ({ name: row.name, tarball: row.filename }));
  expect(() =>
    receiptTarballs(
      metadataFixture({
        packages: [
          ...packages(),
          {
            name: "@opum-ai/tasks-extra",
            tarball: tarballName("@opum-ai/tasks-extra", VERSION),
          },
        ],
      }),
    ),
  ).toThrow(/not one of the six platform packages/);
  expect(() =>
    receiptTarballs(metadataFixture({ packages: packages().slice(1) })),
  ).toThrow(`does not name the platform package ${PLATFORM_NAMES[0]}`);
  expect(() =>
    receiptTarballs(
      metadataFixture({ packages: [packages()[0], ...packages()] }),
    ),
  ).toThrow(/appears twice/);
});

test("every row carries the candidate run's one attestation id, and a missing, blank or split id refuses (DEC-317 Q2 A)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    for (const row of receipt.tarballs)
      expect(row.attestation_id).toBe("1234567");
    // The explicit option (the workflow's --attestation-id) wins over the env.
    const explicit = await generateReceipt({
      bundle,
      environment: { ...ENV, ATTESTATION_ID: undefined },
      write: false,
      attestationId: "999",
    });
    for (const row of explicit.tarballs) expect(row.attestation_id).toBe("999");
    for (const bad of [undefined, "", "has space", "x".repeat(201)]) {
      const environment: Record<string, string | undefined> = { ...ENV };
      if (bad === undefined) delete environment.ATTESTATION_ID;
      else environment.ATTESTATION_ID = bad;
      await expect(
        generateReceipt({ bundle, environment, write: false }),
      ).rejects.toThrow(/attestation id/);
    }
    // verifyReceipt is the consumer half: none, or two ids, refuses.
    const missing = JSON.parse(JSON.stringify(receipt));
    for (const row of missing.tarballs) delete row.attestation_id;
    await expect(verifyReceipt({ bundle, receipt: missing })).rejects.toThrow(
      /attestation ids/,
    );
    const split = JSON.parse(JSON.stringify(receipt));
    split.tarballs[1].attestation_id = "7654321";
    await expect(verifyReceipt({ bundle, receipt: split })).rejects.toThrow(
      /attestation ids/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the receipt records repository/ref/sha/run and a sha512-<base64> per tarball, verified in-run", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    expect(Object.keys(receipt)).toEqual([
      "repository",
      "workflow",
      "run_id",
      "run_attempt",
      "ref",
      "sha",
      "rc",
      "tarballs",
    ]);
    expect(receipt).toMatchObject({
      repository: "opum-ai/opum-tasks",
      workflow: ".github/workflows/release.yml",
      run_id: 1234567,
      run_attempt: 2,
      ref: "refs/heads/release/1.0.0-rc",
      sha: SHA,
      rc: 3,
    });
    expect(receipt.tarballs).toHaveLength(ROWS.length);
    expect(receipt.tarballs.map((row) => row.filename).sort()).toEqual(
      ROWS.map((row) => row.filename).sort(),
    );
    for (const row of receipt.tarballs) {
      const actual = `sha512-${createHash("sha512")
        .update(await readFile(join(bundle, "tarballs", row.filename)))
        .digest("base64")}`;
      expect(row.integrity).toBe(actual);
      expect(row.integrity).toStartWith("sha512-");
      expect(row.name).toStartWith("@opum-ai/");
      expect(row.version).toBe(VERSION);
    }
    const launcher = receipt.tarballs.find((row) => row.name === LAUNCHER_NAME);
    expect(launcher?.version).toBe(VERSION);
    const platform = receipt.tarballs.find(
      (row) => row.name === PLATFORM_NAMES[2],
    );
    expect(platform?.version).toBe(VERSION);

    await verifyReceipt({ bundle, receipt });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the accept side is proved on a real npm pack for all eight tarballs (OTSK-667)", async () => {
  const { root, bundle } = await bundleFixture({ real: true });
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    expect(receipt.tarballs).toHaveLength(ROWS.length);
    // The reader saw each real archive's own manifest: the row name/version is
    // exactly what npm pack wrote into package/package.json.
    for (const row of ROWS) {
      const manifest = readPackedManifest(
        await readFile(join(bundle, "tarballs", row.filename)),
        row.filename,
      );
      expect(manifest.name).toBe(row.name);
      expect(manifest.version).toBe(VERSION);
    }
    await verifyReceipt({ bundle, receipt });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

test("the receipt's workflow is the file path from GITHUB_WORKFLOW_REF; a display name refuses (DEC-317 a13 item 2)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    expect(receipt.workflow).toBe(".github/workflows/release.yml");
    // The full real-shaped ref strips BOTH the owner/repo prefix and @ref.
    expect(ENV.GITHUB_WORKFLOW_REF).toBe(
      "opum-ai/opum-tasks/.github/workflows/release.yml@refs/heads/release/1.0.0-rc",
    );
    expect(workflowFile(ENV)).toBe(".github/workflows/release.yml");

    // GITHUB_WORKFLOW is the display name ("Release"), not the contract value.
    await expect(
      generateReceipt({
        bundle,
        environment: {
          ...ENV,
          GITHUB_WORKFLOW_REF: undefined,
          GITHUB_WORKFLOW: "Release",
        },
        write: false,
      }),
    ).rejects.toThrow("does not name a workflow file");

    // A ref that is not a workflow file refuses too, rather than being used.
    await expect(
      generateReceipt({
        bundle,
        environment: {
          ...ENV,
          GITHUB_WORKFLOW_REF:
            "opum-ai/opum-tasks/release.yml@refs/heads/release/1.0.0-rc",
        },
        write: false,
      }),
    ).rejects.toThrow("does not name a workflow file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a VALID tarball with the same name and version but different bytes reaches the integrity comparison (OTSK-667 a)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    const target = PLATFORM_ROWS[0]!;
    // Same manifest (so name and version agree), different member bytes: the
    // only disagreement left is the digest.
    const replacement = packed(
      tarEntry({
        name: "package/package.json",
        body: `${JSON.stringify({ name: target.name, version: VERSION })}\n`,
      }),
      tarEntry({ name: "package/index.js", body: "different bytes\n" }),
      endBlocks(),
    );
    expect(readPackedManifest(replacement, target.filename)).toMatchObject({
      name: target.name,
      version: VERSION,
    });
    await writeFile(join(bundle, "tarballs", target.filename), replacement);
    await expect(verifyReceipt({ bundle, receipt })).rejects.toThrow(
      `${target.filename}: receipt says sha512-`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unlisted tarball in the artifact refuses rather than shipping unbound", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    await writeFile(join(bundle, "tarballs", "opum-ai-tasks-9.9.9.tgz"), "x\n");
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false }),
    ).rejects.toThrow("candidate/tarballs holds");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a receipt from a tag ref or a non-commit sha refuses", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    await expect(
      generateReceipt({
        bundle,
        environment: { ...ENV, GITHUB_REF: "refs/tags/v1.0.0" },
        write: false,
      }),
    ).rejects.toThrow("must come from a branch ref");
    await expect(
      generateReceipt({
        bundle,
        environment: { ...ENV, GITHUB_SHA: "not-a-sha" },
        write: false,
      }),
    ).rejects.toThrow("not a 40-hex commit id");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rc is the dispatch input N: a missing, zero, or leading-zero value refuses (B1)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    for (const rc of ["0", "01", "1.0", ""]) {
      await expect(
        generateReceipt({
          bundle,
          environment: { ...ENV, RC: rc },
          write: false,
        }),
      ).rejects.toThrow("rc (N)");
    }
    const withoutRc: Record<string, string> = { ...ENV };
    delete withoutRc.RC;
    await expect(
      generateReceipt({ bundle, environment: withoutRc, write: false }),
    ).rejects.toThrow("rc (N)");
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false, rc: "3" }),
    ).resolves.toMatchObject({ rc: 3 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an rc in the bundle METADATA refuses (Q1)", async () => {
  const launcher = await bundleFixture({ launcherVersion: `${VERSION}-rc.3` });
  try {
    await expect(
      generateReceipt({
        bundle: launcher.bundle,
        environment: ENV,
        write: false,
      }),
    ).rejects.toThrow("carries X, never an rc");
  } finally {
    await rm(launcher.root, { recursive: true, force: true });
  }
  // Alias-only rc: the alias check stands on its own, not via the launcher.
  const alias = await bundleFixture({ aliasVersion: `${VERSION}-rc.3` });
  try {
    await expect(
      generateReceipt({
        bundle: alias.bundle,
        environment: ENV,
        write: false,
      }),
    ).rejects.toThrow("carries X, never an rc");
  } finally {
    await rm(alias.root, { recursive: true, force: true });
  }
});

test("an rc manifest inside an X-named tarball refuses, and an alias-only mismatch names the alias (OTSK-667 B1)", async () => {
  // Metadata says X everywhere; only the BYTES disagree. The old
  // metadata-to-metadata comparison could not see this.
  const rc = await bundleFixture({
    manifestFor: (row) =>
      row.name === LAUNCHER.name
        ? { name: row.name, version: `${VERSION}-rc.3` }
        : { name: row.name, version: VERSION },
  });
  try {
    await expect(
      generateReceipt({ bundle: rc.bundle, environment: ENV, write: false }),
    ).rejects.toThrow(/carries .*1\.0\.0-rc\.3.* not /);
  } finally {
    await rm(rc.root, { recursive: true, force: true });
  }
  // A wrong name, in one platform's manifest.
  const wrong = await bundleFixture({
    manifestFor: (row) =>
      row.name === PLATFORM_ROWS[2]!.name
        ? { name: "@opum-ai/tasks-evil", version: VERSION }
        : { name: row.name, version: VERSION },
  });
  try {
    await expect(
      generateReceipt({ bundle: wrong.bundle, environment: ENV, write: false }),
    ).rejects.toThrow(/tasks-evil/);
  } finally {
    await rm(wrong.root, { recursive: true, force: true });
  }
  // Alias-only: every other row is correct, so the alias row's own read must
  // refuse it; the message names the alias file.
  const alias = await bundleFixture({
    manifestFor: (row) =>
      row.name === ALIAS.name
        ? { name: row.name, version: `${VERSION}-rc.3` }
        : { name: row.name, version: VERSION },
  });
  try {
    await expect(
      generateReceipt({
        bundle: alias.bundle,
        environment: ENV,
        write: false,
      }),
    ).rejects.toThrow(/opum-ai-quest-1\.0\.0\.tgz carries/);
  } finally {
    await rm(alias.root, { recursive: true, force: true });
  }
});

test("a row whose filename is not npm pack's name for name@version refuses (OTSK-667)", async () => {
  // A basename and a .tgz suffix are not enough: the file npm packs for
  // @opum-ai/tasks@1.0.0 is opum-ai-tasks-1.0.0.tgz, so a row naming anything
  // else cannot name the file npm produced for it.
  const { root, bundle } = await bundleFixture({
    launcherFilename: "opum-ai-tasks-1.0.0-evil.tgz",
  });
  try {
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false }),
    ).rejects.toThrow(
      "receipt: @opum-ai/tasks@1.0.0 must be named opum-ai-tasks-1.0.0.tgz",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a tarball the metadata names but the bundle does not carry refuses (OTSK-667)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    await rm(join(bundle, "tarballs", PLATFORM_ROWS[3]!.filename));
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false }),
    ).rejects.toThrow(/ENOENT|no such file/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verifyReceipt refuses a row whose name or version the bytes do not carry, even with a matching digest (OTSK-667)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    const edited = JSON.parse(JSON.stringify(receipt));
    edited.tarballs[0].version = `${VERSION}-rc.3`;
    await expect(verifyReceipt({ bundle, receipt: edited })).rejects.toThrow(
      /carries .* not .*1\.0\.0-rc\.3/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verifyReceipt refuses a receipt that is not the pinned eight, even when every file it names matches (OTSK-667 second review)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    const dropped = JSON.parse(JSON.stringify(receipt));
    dropped.tarballs = dropped.tarballs.filter(
      (row: Row) => row.name !== PLATFORM_NAMES[0],
    );
    await expect(verifyReceipt({ bundle, receipt: dropped })).rejects.toThrow(
      /not the 8 a candidate binds/,
    );
    const renamed = JSON.parse(JSON.stringify(receipt));
    renamed.tarballs[2].name = "@opum-ai/tasks-evil";
    await expect(verifyReceipt({ bundle, receipt: renamed })).rejects.toThrow(
      /receipt does not bind/,
    );
    // Two rows swap names and keep their filenames: the set is still the
    // pinned eight, so the filename convention (npm names name@version's
    // archive) is what refuses each row.
    const swapped = JSON.parse(JSON.stringify(receipt));
    const [firstName, secondName] = [
      swapped.tarballs[2].name,
      swapped.tarballs[3].name,
    ];
    swapped.tarballs[2].name = secondName;
    swapped.tarballs[3].name = firstName;
    await expect(verifyReceipt({ bundle, receipt: swapped })).rejects.toThrow(
      /must be named/,
    );
    // The version pin, derived from the receipt alone: an rc row and a mixed
    // set both refuse, because a candidate binds exactly one release version X.
    const rc = JSON.parse(JSON.stringify(receipt));
    for (const row of rc.tarballs) row.version = `${VERSION}-rc.3`;
    await expect(verifyReceipt({ bundle, receipt: rc })).rejects.toThrow(
      /exactly one release version X/,
    );
    const mixed = JSON.parse(JSON.stringify(receipt));
    mixed.tarballs[2].version = "0.9.9";
    await expect(verifyReceipt({ bundle, receipt: mixed })).rejects.toThrow(
      /exactly one release version X/,
    );
    // The consumer-side counterpart of "nothing unbound ships": an extra .tgz
    // beside a receipt that names exactly the pinned eight refuses.
    await writeFile(join(bundle, "tarballs", "opum-ai-tasks-9.9.9.tgz"), "x\n");
    await expect(verifyReceipt({ bundle, receipt })).rejects.toThrow(
      /the bundle holds/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the candidate digest-equality guard is present, so deleting it goes red (N2)", async () => {
  const source = await readFile(
    join(import.meta.dir, "..", "scripts", "build-candidate-bundle.mjs"),
    "utf8",
  );
  expect(source).toMatch(
    /candidate\s*&&\s*\(\s*rcRow\.digest !== finalRow\.digest\s*\|\|\s*aliasRcRow\.digest !== aliasFinalRow\.digest\s*\)/,
  );
});

test("workflowFile anchors to this repository and refuses a foreign owner or an extra segment (N1)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    expect(workflowFile(ENV)).toBe(".github/workflows/release.yml");
    for (const ref of [
      "someone/else/.github/workflows/release.yml@refs/heads/x",
      "opum-ai/opum-tasks/sub/.github/workflows/release.yml@refs/heads/x",
    ])
      await expect(
        generateReceipt({
          bundle,
          environment: { ...ENV, GITHUB_WORKFLOW_REF: ref },
          write: false,
        }),
      ).rejects.toThrow("does not name a workflow file in");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

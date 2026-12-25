import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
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
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

import * as yaml from "js-yaml";

import {
  ALIAS_NAME,
  CANDIDATE_NAMES,
  generateReceipt,
  LAUNCHER_NAME,
  PLATFORM_NAMES,
  readPackedEntries,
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
 *
 * OTSK-667 (third review: the fleet's common byte-canonical header rule).
 * HIDDEN_CASES proves the node-tar body-smuggling attack: an ordinary entry
 * whose own header a field makes node-tar drop, so npm parses the entry's BODY
 * and extracts a hidden rc manifest. One case per numeric field node-tar
 * decodes (a 0x81 first byte, including SIZE and CHKSUM), a non-empty linkname,
 * an unterminated 8-digit checksum, a U+00A0-trimmed size and checksum, and
 * addendum 2's sixth shape (a type-0 name ending in "/"). Each is run through
 * node-tar LENIENTLY to show the hidden manifest is what npm would extract. The
 * oracle runs node-tar 7.5.22 from the pinned npm 12.2.3 tree in STRICT mode
 * over the real pack and every accepted fixture (zero warnings, identical
 * (path, size) lists); acceptance covers the all-NUL mode/mtime a real pack
 * emits, a 155-byte prefix with byte 475 set, and a 100-byte name with no NUL.
 * A BOM-led manifest is REFUSED, not stripped: the oracle proves entry-list
 * agreement, not manifest-JSON agreement, so that mirror is unproven.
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
const BRANCH_GATE = "startsWith(github.ref, 'refs/heads/')";
/**
 * DEC-317 (a13)/(a39): the pack-only jobs a branch dispatch may run. Every
 * other job must keep its exact release-tag gate. A new branch-only job is a
 * deliberate edit here.
 */
const CANDIDATE_JOBS = ["pack", "attest", "attest-receipt"];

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
    if (CANDIDATE_JOBS.includes(name)) {
      if (job.if !== BRANCH_GATE)
        problems.push(`${name}: not gated to a branch dispatch`);
      continue;
    }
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

function packIsolationProblems(job: Job): string[] {
  const problems: string[] = [];
  if (job.if !== "startsWith(github.ref, 'refs/heads/')")
    problems.push("pack: if is not the branch gate");
  if (job.environment !== undefined)
    problems.push("pack: names an environment");
  const permissions = job.permissions ?? {};
  if (JSON.stringify(permissions) !== JSON.stringify({ contents: "read" }))
    problems.push(
      `pack: permissions are ${JSON.stringify(permissions)}, not contents: read`,
    );
  if (job.needs !== undefined) problems.push("pack: needs another job");
  for (const step of job.steps ?? []) {
    for (const key of Object.keys(step.env ?? {}))
      if (/TOKEN|SECRET|CREDENTIAL/.test(key))
        problems.push(`pack: step env ${key} looks like a credential`);
    if (
      step.uses &&
      !/^actions\/(checkout|setup-node|upload-artifact)@/.test(step.uses)
    )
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
      permissions: { contents: "read", "id-token": "write" },
    }),
  ).toContain(
    'pack: permissions are {"contents":"read","id-token":"write"}, not contents: read',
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
  // OTSK-680 (DEC-317 (a39)): the attest job and the secret-free follow-on job
  // are branch-reachable too, and neither names a secret.
  expect(candidateReachableJobs(doc.jobs).map(([name]) => name)).toEqual([
    "pack",
    "attest",
    "attest-receipt",
  ]);
  expect(secretProblems(doc.jobs)).toEqual([]);
  expect(doc.jobs.pack.if).toBe(BRANCH_GATE);
  // A branch-reachable job whose `if` drifts off the exact branch gate refuses.
  expect(
    stageGateProblems({
      ...doc.jobs,
      attest: { ...doc.jobs.attest, if: "always()" },
    }),
  ).toContain("attest: not gated to a branch dispatch");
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
  ).toEqual(["pack", "attest", "attest-receipt", "helper"]);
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
  // OTSK-665: gate additionally needs stage-candidate's success on the
  // stored-candidate route, and runs when it was skipped on the ordinary one.
  expect(isTagGated(doc.jobs.gate.if)).toBe(true);
  expect(doc.jobs.gate.if).toBe(
    "!cancelled() && startsWith(github.ref, 'refs/tags/v') && (needs.stage-candidate.result == 'success' || (inputs.candidate_run_id == '' && needs.stage-candidate.result == 'skipped'))",
  );
  // B2 / DEC-317 (a18): the four jobs downstream of gate carry !cancelled()
  // plus an explicit result check for EVERY need, so the ordinary tag route
  // (where stage-candidate is skipped) still runs, a failed upstream job stops
  // it, and a cancelled run stops it (always() would stay true on cancel);
  // each stays tag-gated by the exact conjunct, so candidateReachableJobs
  // above still excludes them.
  expect(doc.jobs.preflight.if).toBe(
    `!cancelled() && ${TAG_GATE} && needs.gate.result == 'success'`,
  );
  expect(doc.jobs.plan.if).toBe(
    `!cancelled() && ${TAG_GATE} && needs.gate.result == 'success'`,
  );
  // OTSK-727: publish additionally requires inputs.publish == true, so a dry
  // run (publish=false) never enters the credential job.
  expect(doc.jobs.publish.if).toBe(
    `!cancelled() && ${TAG_GATE} && inputs.publish == true && needs.gate.result == 'success' && needs.preflight.result == 'success' && needs.plan.result == 'success'`,
  );
  expect(doc.jobs.record.if).toBe(
    `!cancelled() && ${TAG_GATE} && inputs.publish == true && needs.gate.result == 'success' && needs.plan.result == 'success' && needs.publish.result == 'success'`,
  );
  const refuseStep = (doc.jobs.pack.steps ?? []).find(
    (step) => step.name === "Refuse a branch dispatch that asks to publish",
  );
  expect(refuseStep?.run).toContain("exit 2");

  // AC4: the OTSK-630 credential-job scanner still reports zero problems, and
  // refuses an always() that would keep the credential job alive on cancel.
  expect(credentialJobProblems(text)).toEqual([]);
  const alwaysPublish = text.replace(
    `if: "!cancelled() && ${TAG_GATE} && inputs.publish == true && needs.gate.result == 'success' && needs.preflight.result == 'success' && needs.plan.result == 'success'"`,
    `if: "always() && ${TAG_GATE} && inputs.publish == true && needs.gate.result == 'success' && needs.preflight.result == 'success' && needs.plan.result == 'success'"`,
  );
  expect(alwaysPublish).not.toBe(text);
  expect(credentialJobProblems(alwaysPublish).join("\n")).toContain(
    "the credential job condition uses always()",
  );
  const alwaysPreflight = text.replace(
    `if: "!cancelled() && ${TAG_GATE} && needs.gate.result == 'success'"`,
    `if: "always() && ${TAG_GATE} && needs.gate.result == 'success'"`,
  );
  expect(alwaysPreflight).not.toBe(text);
  expect(credentialJobProblems(alwaysPreflight).join("\n")).toContain(
    "preflight's job condition uses always()",
  );
});

const SHA = "c".repeat(40);
const ENV = {
  GITHUB_SHA: SHA,
  GITHUB_REF: "refs/heads/release/1.0.0-rc",
  GITHUB_RUN_ID: "1234567",
  GITHUB_RUN_ATTEMPT: "2",
  RC: "3",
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
  /** Raw bytes for the 100-byte name field (to embed a NUL, a newline, etc.). */
  nameRaw?: string;
  /** Raw bytes for a numeric field, placed at its exact offset. */
  modeRaw?: string;
  uidRaw?: string;
  gidRaw?: string;
  mtimeRaw?: string;
  devmajRaw?: string;
  devminRaw?: string;
  sizeRaw?: string;
  atimeRaw?: string;
  ctimeRaw?: string;
  /** Raw bytes for a string field (uname/gname). */
  unameRaw?: string;
  gnameRaw?: string;
  /** Store a checksum value one greater than the correct one. */
  corruptChecksum?: boolean;
  /** "unterminated": 8 digits with no terminator; "nbsp": a space and U+00A0; "base256": a 0x81 first byte. */
  checksumStyle?: "unterminated" | "nbsp" | "base256";
  /** A non-zero byte at prefix offset 130 (block byte 475), node-tar's long-prefix flag. */
  prefixJunk?: boolean;
};

/** ASCII octal digits padded to `width` (no terminator). */
const octal = (value: number, width: number): string =>
  value.toString(8).padStart(width, "0");

const put = (buffer: Buffer, offset: number, width: number, text: string) =>
  Buffer.from(text, "binary").copy(
    buffer,
    offset,
    0,
    Math.min(width, text.length),
  );

function headerFor(member: Member, size: number): Buffer {
  const header = Buffer.alloc(512);
  put(header, 0, 100, member.nameRaw ?? member.name);
  put(header, 100, 8, member.modeRaw ?? `${octal(0o644, 7)}\0`);
  put(header, 108, 8, member.uidRaw ?? `${octal(0, 7)}\0`);
  put(header, 116, 8, member.gidRaw ?? `${octal(0, 7)}\0`);
  put(header, 124, 12, member.sizeRaw ?? `${octal(size, 11)}\0`);
  put(header, 136, 12, member.mtimeRaw ?? `${octal(0, 11)}\0`);
  header.write("        ", 148, "binary");
  header[156] = (member.typeflag ?? "0").charCodeAt(0);
  put(header, 157, 100, member.linkpath ?? "");
  put(header, 257, 6, member.magic ?? "ustar\0");
  put(header, 263, 2, member.version ?? "00");
  put(header, 265, 32, member.unameRaw ?? "");
  put(header, 297, 32, member.gnameRaw ?? "");
  put(header, 329, 8, member.devmajRaw ?? "");
  put(header, 337, 8, member.devminRaw ?? "");
  put(header, 345, 155, member.prefix ?? "");
  if (member.prefixJunk) header[475] = 1;
  if (member.atimeRaw !== undefined) put(header, 476, 12, member.atimeRaw);
  if (member.ctimeRaw !== undefined) put(header, 488, 12, member.ctimeRaw);
  let sum = 0;
  for (const byte of header) sum += byte;
  if (member.corruptChecksum) sum += 1;
  if (member.checksumStyle === "unterminated")
    put(header, 148, 8, octal(sum, 8));
  else if (member.checksumStyle === "nbsp")
    put(header, 148, 8, `  ${octal(sum, 6)}`);
  else if (member.checksumStyle === "base256")
    // A high-bit first byte: node-tar's decNumber throws "invalid base256
    // encoding" on 0x81 and drops the header; the strict reader refuses it too.
    put(header, 148, 8, `\x81${octal(sum, 7)}`);
  else put(header, 148, 8, `${octal(sum, 6)}\0 `);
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
/** A valid hidden manifest entry: the second package/package.json the attack extracts. */
const hiddenManifest = () =>
  tarEntry({
    name: "package/package.json",
    body: MANIFEST({ version: `${VERSION}-rc.3` }),
  });

/**
 * An otherwise-valid ordinary entry whose BODY is a complete hidden-manifest
 * entry. A field node-tar rejects (or decodes differently) makes it drop the
 * outer header, skip 512 bytes and parse this body as headers, so npm extracts
 * the hidden rc manifest after the real X one and the last one wins. Each case
 * is a bypass proof for the field's own guard.
 */
type HiddenOuter = Omit<Member, "name" | "body"> & { name?: string };

const hiddenTarball = (outer: HiddenOuter): Buffer => {
  const body = hiddenManifest();
  return packed(
    manifestEntry(),
    tarEntry({ ...outer, name: outer.name ?? "package/outer.js", body }),
    endBlocks(),
  );
};

const HIDDEN_CASES: ReaderCase[] = [
  // B1a: a high-bit first byte in any field node-tar decodes.
  {
    label: "hidden-mode-base256",
    guard: "number-mode",
    bytes: hiddenTarball({ modeRaw: `\x81${octal(0, 7)}` }),
    reason: /terminator must be/,
  },
  {
    label: "hidden-uid-base256",
    guard: "number-uid",
    bytes: hiddenTarball({ uidRaw: `\x81${octal(0, 7)}` }),
    reason: /terminator must be/,
  },
  {
    label: "hidden-gid-base256",
    guard: "number-gid",
    bytes: hiddenTarball({ gidRaw: `\x81${octal(0, 7)}` }),
    reason: /terminator must be/,
  },
  {
    label: "hidden-mtime-base256",
    guard: "number-mtime",
    bytes: hiddenTarball({ mtimeRaw: `\x81${octal(0, 11)}` }),
    reason: /terminator must be/,
  },
  {
    label: "hidden-devmaj-base256",
    guard: "number-devmaj",
    bytes: hiddenTarball({ devmajRaw: `\x81${octal(0, 7)}` }),
    reason: /terminator must be/,
  },
  {
    label: "hidden-devmin-base256",
    guard: "number-devmin",
    bytes: hiddenTarball({ devminRaw: `\x81${octal(0, 7)}` }),
    reason: /terminator must be/,
  },
  {
    label: "hidden-atime-base256",
    guard: "number-atime",
    bytes: hiddenTarball({ atimeRaw: `\x81${octal(0, 11)}` }),
    reason: /terminator must be/,
  },
  {
    label: "hidden-ctime-base256",
    guard: "number-ctime",
    bytes: hiddenTarball({ ctimeRaw: `\x81${octal(0, 11)}` }),
    reason: /terminator must be/,
  },
  // Addendum 2: a high-bit first byte in SIZE and in CHKSUM, the two fields that
  // require digits. node-tar's decNumber throws "invalid base256 encoding" and
  // drops the header, so the body is parsed and the hidden manifest extracted.
  {
    label: "hidden-size-base256",
    guard: "number-octal",
    bytes: hiddenTarball({ sizeRaw: `\x81${octal(0, 11)}` }),
    reason: /terminator must be/,
  },
  {
    label: "hidden-checksum-base256",
    guard: "number-octal",
    bytes: hiddenTarball({ checksumStyle: "base256" }),
    reason: /terminator must be/,
  },
  // B1b: a linkname on a regular file.
  {
    label: "hidden-linkname",
    guard: "linkname",
    bytes: hiddenTarball({ linkpath: "target" }),
    reason: /carries a linkpath/,
  },
  // Addendum 2's sixth shape: a type-0 entry whose name ends in "/". node-tar
  // re-types it as a size-0 directory (header.js:123-133) and parses the body
  // as the next header, so the hidden manifest is extracted; the empty-segment
  // guard refuses the name first.
  {
    label: "hidden-trailing-slash",
    guard: "empty-segment",
    bytes: hiddenTarball({ name: "package/outer/" }),
    reason: /empty path segment/,
  },
  // B2a: an 8-digit checksum with no terminator.
  {
    label: "hidden-checksum-unterminated",
    guard: "number-terminator",
    bytes: hiddenTarball({ checksumStyle: "unterminated" }),
    reason: /no space or NUL terminator/,
  },
  // B2b: a U+00A0 after a space, which node-tar's UTF-8 decode turns into NaN.
  {
    label: "hidden-size-nbsp",
    guard: "number-digits",
    bytes: hiddenTarball({ sizeRaw: `  ${octal(1024, 10)}` }),
    reason: /has no octal digit/,
  },
  {
    label: "hidden-checksum-nbsp",
    guard: "number-digits",
    bytes: hiddenTarball({ checksumStyle: "nbsp" }),
    reason: /has no octal digit/,
  },
];

const READER_CASES: ReaderCase[] = [
  {
    label: "gzip",
    guard: "gzip",
    bytes: Buffer.from("this is not a gzip tarball"),
    reason: /not a gzipped archive/,
  },
  {
    label: "gzip-bomb",
    guard: "gzip-bomb",
    bytes: gzipSync(Buffer.alloc(256 * 2 ** 20 + 1)),
    reason: /refusing a gzip bomb/,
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
  // Attack: a SECOND first path component (pacote strips any of them and the
  // last entry wins).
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
  // Attack: data after the FIRST end-of-archive block (node-tar ends only at
  // the second).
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
  // The canonical numeric-field rules, on an ordinary member.
  {
    label: "size-all-null",
    guard: "number-null",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/big.js",
        body: Buffer.from("x"),
        sizeRaw: "\0".repeat(12),
      }),
      endBlocks(),
    ),
    reason: /is all NUL/,
  },
  {
    label: "size-unterminated",
    guard: "number-terminator",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/big.js",
        body: Buffer.from("x"),
        sizeRaw: octal(1024, 12),
      }),
      endBlocks(),
    ),
    reason: /no space or NUL terminator/,
  },
  {
    label: "non-octal-size",
    guard: "number-octal",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/big.js",
        body: Buffer.from("x"),
        sizeRaw: `0000000x${octal(1024, 3)}`,
      }),
      endBlocks(),
    ),
    reason: /terminator must be/,
  },
  {
    label: "mode-tail",
    guard: "number-tail",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/m.js",
        body: Buffer.from("x"),
        modeRaw: "000644 0",
      }),
      endBlocks(),
    ),
    reason: /non-terminator byte after its terminator/,
  },
  // The string fields: a NUL followed by a newline (node-tar's decString stops
  // at the newline, not the NUL).
  {
    label: "name-nul-newline",
    guard: "string-name",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/a",
        nameRaw: "package/a\0\npackage/evil.js",
        body: Buffer.from("x"),
      }),
      endBlocks(),
    ),
    reason: /non-NUL byte after its first NUL/,
  },
  {
    label: "uname-tail",
    guard: "string-uname",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/u.js",
        body: Buffer.from("x"),
        unameRaw: "user\0junk",
      }),
      endBlocks(),
    ),
    reason: /non-NUL byte after its first NUL/,
  },
  {
    label: "gname-tail",
    guard: "string-gname",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/g.js",
        body: Buffer.from("x"),
        gnameRaw: "group\0junk",
      }),
      endBlocks(),
    ),
    reason: /non-NUL byte after its first NUL/,
  },
  // node-tar composes the prefix unconditionally when byte 475 is non-zero, so
  // an empty prefix with junk at 475 reads as "/package/..." there.
  {
    label: "prefix-junk",
    guard: "string-prefix",
    bytes: packed(
      tarEntry({
        name: "package/package.json",
        body: MANIFEST(),
        prefixJunk: true,
      }),
      endBlocks(),
    ),
    reason: /non-NUL byte after its first NUL/,
  },
  // N1: a true bypass for the string-prefix guard. node-tar's decString drops
  // the NUL and only the non-newline run after it, so "package\0\n/sub" decodes
  // as "package\n/sub": node-tar reads the manifest at a DIFFERENT path, while
  // a reader that stopped at the first NUL would read "package/package.json".
  {
    label: "prefix-nul-newline",
    guard: "string-prefix",
    bytes: packed(
      tarEntry({
        name: "package.json",
        prefix: "package\0\n/sub",
        body: MANIFEST(),
      }),
      endBlocks(),
    ),
    reason: /non-NUL byte after its first NUL/,
  },
  {
    label: "bad-checksum",
    guard: "checksum",
    bytes: packed(manifestEntry(), junkWithBadChecksum(), endBlocks()),
    reason: /fails its checksum/,
  },
  {
    label: "non-octal-checksum",
    guard: "number-digits",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/c.js",
        body: Buffer.from("x"),
        checksumStyle: "nbsp",
      }),
      endBlocks(),
    ),
    reason: /has no octal digit|terminator must be/,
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
    label: "non-printable-name",
    guard: "printable",
    bytes: packed(manifestEntry(), fileEntry("package/a\tb.js"), endBlocks()),
    reason: /not printable ASCII/,
  },
  {
    label: "manifest-long-s",
    guard: "printable",
    bytes: packed(
      manifestEntry(),
      tarEntry({
        name: "package/package.jſon",
        body: MANIFEST({ version: `${VERSION}-rc.3` }),
      }),
      endBlocks(),
    ),
    reason: /not printable ASCII/,
  },
  {
    label: "trailing-slash",
    guard: "empty-segment",
    bytes: packed(manifestEntry(), fileEntry("package/dir/"), endBlocks()),
    reason: /empty path segment/,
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
  {
    label: "trailing-dot",
    guard: "segment-trailing",
    bytes: packed(
      manifestEntry(),
      fileEntry("package/package.json."),
      endBlocks(),
    ),
    reason: /ending in "\." or " "/,
  },
  {
    label: "manifest-nested",
    guard: "manifest-nested",
    bytes: packed(
      manifestEntry(),
      fileEntry("package/package.json/x"),
      endBlocks(),
    ),
    reason: /nested under package\/package\.json/,
  },
  {
    // N3: the nesting check folds case, so an alias that a case-insensitive
    // filesystem resolves onto the manifest is refused too.
    label: "manifest-nested-case",
    guard: "manifest-nested",
    bytes: packed(
      manifestEntry(),
      fileEntry("package/PACKAGE.JSON/x"),
      endBlocks(),
    ),
    reason: /nested under package\/package\.json/,
  },
  {
    label: "case-duplicate",
    guard: "duplicate-name",
    bytes: packed(
      manifestEntry(),
      fileEntry("package/PACKAGE.JSON"),
      endBlocks(),
    ),
    reason: /duplicates another entry case-insensitively/,
  },
  {
    label: "two-package-json",
    guard: "duplicate-name",
    bytes: packed(manifestEntry(), manifestEntry(), endBlocks()),
    reason: /duplicates another entry case-insensitively/,
  },
  {
    label: "zero-package-json",
    guard: "one-manifest",
    bytes: packed(fileEntry(), endBlocks()),
    reason: /does not carry exactly one/,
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
    label: "one-zero-block",
    guard: "two-end-blocks",
    bytes: packed(manifestEntry(), fileEntry(), zeroBlock()),
    reason: /ends with 1 zero block/,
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
  {
    // OTSK-667 third review: a BOM-led manifest is REFUSED, not stripped. npm's
    // json-parse-even-better-errors strips a BOM, but the node-tar oracle proves
    // agreement on entry lists, not manifest JSON, so the mirror is unproven;
    // opum-core and opum-context refuse it too.
    label: "manifest-bom",
    guard: "manifest-json",
    bytes: packed(
      tarEntry({
        name: "package/package.json",
        body: `﻿${JSON.stringify({ name: LAUNCHER_NAME, version: VERSION })}`,
      }),
      endBlocks(),
    ),
    reason: /not valid JSON/,
  },
];

/**
 * Accepted shapes. Every one is also run through the node-tar ORACLE, which
 * requires zero warnings and the same (path, size) list the reader reports.
 */
const ACCEPTED: Array<[string, Buffer]> = [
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
    // A real npm pack leaves uid, gid, atime and ctime all NUL; node-tar
    // decodes those to undefined, so all-NUL mode and mtime must be accepted.
    "all-NUL mode and mtime",
    packed(
      manifestEntry(),
      tarEntry({
        name: "package/allnul.js",
        body: Buffer.from("x"),
        modeRaw: "\0".repeat(8),
        mtimeRaw: "\0".repeat(12),
      }),
      endBlocks(),
    ),
  ],
  [
    // 138-byte prefix: byte 475 (prefix offset 130) is non-zero, so node-tar
    // reads the full 155-byte prefix and joins it; this reader composes the
    // same path.
    "155-byte prefix with byte 475 set",
    packed(
      tarEntry({
        name: "short.js",
        prefix: `package/${"a".repeat(130)}`,
        body: Buffer.from("x"),
      }),
      manifestEntry(),
      endBlocks(),
    ),
  ],
  [
    // A 100-byte name fills the field with no NUL; node-tar decodes the whole
    // field, and so does this reader.
    "100-byte name with no NUL",
    packed(
      tarEntry({ name: `package/${"a".repeat(92)}`, body: Buffer.from("x") }),
      manifestEntry(),
      endBlocks(),
    ),
  ],
  [
    "junk member with a good checksum",
    packed(manifestEntry(), junkWithGoodChecksum(), endBlocks()),
  ],
];

const ALL_CASES: ReaderCase[] = [...HIDDEN_CASES, ...READER_CASES];

test("every accepted shape is accepted, and every ambiguous shape refuses for its own reason", () => {
  for (const [label, bytes] of ACCEPTED)
    expect(readPackedManifest(bytes, label).name, label).toBe(LAUNCHER_NAME);
  for (const c of ALL_CASES)
    expect(() => readPackedManifest(c.bytes, c.label), c.label).toThrow(
      c.reason,
    );
});

// --- each guard is load-bearing: drop it from the source and prove what happens -----------------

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

/** OTSK-672: the one case that costs a real 256 MiB gunzip per invocation. */
const BOMB_LABEL = "gzip-bomb";

/**
 * The reader source through the end of the gzip-bomb guard statement -- the
 * last code the gzip-bomb case reaches before it throws. Two readers whose
 * source is identical through here take that same path on the bomb; only a
 * difference before or at this guard can change its outcome (OTSK-672). That
 * holds because the bomb throws inside `readPackedEntries` before any guard
 * after this one can run, and `readPackedManifest`, the entry point the cases
 * call, is a bare wrapper with no guard of its own. The manifest-* guards sit
 * above the bomb guard in the file (`parseManifest`), so mutants dropping them
 * differ here and conservatively take the real bomb.
 */
function throughBombGuard(source: string): string {
  const marker = "// GUARD:gzip-bomb\n";
  const at = source.indexOf(marker);
  if (at === -1)
    throw new Error(`the reader source has no ${marker.trim()} marker line`);
  const end = source.indexOf("\n", at + marker.length);
  if (end === -1)
    throw new Error(`the ${marker.trim()} marker has no guard line`);
  return source.slice(0, end);
}

let mutantCount = 0;
type ReaderModule = {
  readPackedManifest: (bytes: Uint8Array, filename?: string) => unknown;
};
async function importMutant(source: string): Promise<ReaderModule> {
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
  await writeFile(file, source);
  try {
    return (await import(pathToFileURL(file).href)) as ReaderModule;
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * What a case does when ITS guard is dropped. `accepts` proves a DECISION
 * guard: without it the crafted archive is taken, which is the bypass the
 * guard exists to stop. `fallback` proves a MESSAGE guard: the archive is
 * still refused, but through the named sibling, so the guard is defence in
 * depth rather than the decision. `crashes` is used only for gzip, whose
 * removal dereferences the absent decompression.
 */
type Outcome =
  | { kind: "accepts" }
  | { kind: "fallback"; reason: RegExp }
  | { kind: "crashes" };

const accepts: Outcome = { kind: "accepts" };
const crashes: Outcome = { kind: "crashes" };
const fallback = (reason: RegExp): Outcome => ({ kind: "fallback", reason });

/**
 * One entry per guard, naming every case whose behaviour its removal changes.
 * The set is asserted equal to the source's marker set, so a new guard cannot
 * ship unproven, and every case's `guard` names the entry that predicts it.
 */
const MUTATIONS: Array<{ guard: string; outcomes: Record<string, Outcome> }> = [
  { guard: "gzip", outcomes: { gzip: crashes } },
  {
    guard: "gzip-bomb",
    outcomes: { "gzip-bomb": fallback(/not a gzipped archive/) },
  },
  { guard: "empty", outcomes: { empty: fallback(/ends with 0 zero block/) } },
  { guard: "whole-blocks", outcomes: { "whole-blocks": accepts } },
  {
    guard: "data-after-end",
    outcomes: {
      "data-after-first-zero": fallback(
        /duplicates another entry case-insensitively/,
      ),
      "data-after-first-zero-file": accepts,
    },
  },
  {
    guard: "number-null",
    outcomes: { "size-all-null": fallback(/ends with 0 zero block/) },
  },
  {
    guard: "number-terminator",
    outcomes: {
      "size-unterminated": fallback(/terminator must be/),
      "hidden-checksum-unterminated": fallback(/terminator must be/),
    },
  },
  {
    guard: "number-octal",
    outcomes: {
      "non-octal-size": fallback(/non-terminator byte after its terminator/),
      "hidden-mode-base256": fallback(/has no octal digit/),
      "hidden-uid-base256": fallback(/has no octal digit/),
      "hidden-gid-base256": fallback(/has no octal digit/),
      "hidden-mtime-base256": fallback(/has no octal digit/),
      "hidden-devmaj-base256": fallback(/has no octal digit/),
      "hidden-devmin-base256": fallback(/has no octal digit/),
      "hidden-atime-base256": fallback(/has no octal digit/),
      "hidden-ctime-base256": fallback(/has no octal digit/),
      "hidden-size-base256": fallback(/has no octal digit/),
      "hidden-checksum-base256": fallback(/has no octal digit/),
    },
  },
  {
    guard: "number-digits",
    outcomes: {
      "hidden-size-nbsp": fallback(/non-terminator byte after its terminator/),
      "hidden-checksum-nbsp": fallback(
        /non-terminator byte after its terminator/,
      ),
      "non-octal-checksum": fallback(
        /non-terminator byte after its terminator/,
      ),
    },
  },
  { guard: "number-tail", outcomes: { "mode-tail": accepts } },
  { guard: "checksum", outcomes: { "bad-checksum": accepts } },
  { guard: "ustar", outcomes: { ustar: accepts } },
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
    guard: "number-mode",
    outcomes: { "hidden-mode-base256": accepts, "mode-tail": accepts },
  },
  { guard: "number-uid", outcomes: { "hidden-uid-base256": accepts } },
  { guard: "number-gid", outcomes: { "hidden-gid-base256": accepts } },
  { guard: "number-mtime", outcomes: { "hidden-mtime-base256": accepts } },
  { guard: "number-devmaj", outcomes: { "hidden-devmaj-base256": accepts } },
  { guard: "number-devmin", outcomes: { "hidden-devmin-base256": accepts } },
  { guard: "number-atime", outcomes: { "hidden-atime-base256": accepts } },
  { guard: "number-ctime", outcomes: { "hidden-ctime-base256": accepts } },
  { guard: "linkname", outcomes: { "hidden-linkname": accepts } },
  {
    guard: "string-tail",
    outcomes: {
      "name-nul-newline": accepts,
      "uname-tail": accepts,
      "gname-tail": accepts,
      "prefix-nul-newline": accepts,
      "prefix-junk": fallback(/empty path segment/),
    },
  },
  { guard: "string-name", outcomes: { "name-nul-newline": accepts } },
  { guard: "string-uname", outcomes: { "uname-tail": accepts } },
  { guard: "string-gname", outcomes: { "gname-tail": accepts } },
  {
    guard: "string-prefix",
    outcomes: {
      "prefix-junk": fallback(/empty path segment/),
      "prefix-nul-newline": accepts,
    },
  },
  {
    guard: "printable",
    outcomes: { "non-printable-name": accepts, "manifest-long-s": accepts },
  },
  {
    guard: "empty-segment",
    outcomes: {
      "empty-segment": accepts,
      "trailing-slash": accepts,
      "hidden-trailing-slash": accepts,
      "prefix-junk": fallback(/non-NUL byte after its first NUL/),
    },
  },
  {
    guard: "dot-segment",
    outcomes: { "dot-segment": fallback(/ending in "\." or " "/) },
  },
  {
    guard: "first-component",
    outcomes: { "first-component": accepts, "second-first-component": accepts },
  },
  { guard: "backslash", outcomes: { backslash: accepts } },
  { guard: "segment-trailing", outcomes: { "trailing-dot": accepts } },
  {
    guard: "manifest-nested",
    outcomes: { "manifest-nested": accepts, "manifest-nested-case": accepts },
  },
  {
    guard: "duplicate-name",
    outcomes: {
      "case-duplicate": accepts,
      "two-package-json": fallback(/does not carry exactly one/),
    },
  },
  {
    guard: "truncated",
    outcomes: { truncated: fallback(/ends with 0 zero block/) },
  },
  { guard: "two-end-blocks", outcomes: { "one-zero-block": accepts } },
  { guard: "one-manifest", outcomes: { "zero-package-json": accepts } },
  {
    guard: "manifest-json",
    outcomes: {
      "manifest-not-json": fallback(/not a JSON object/),
      "manifest-bom": fallback(/not a JSON object/),
    },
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

/**
 * OTSK-672 N2: the exact set of mutants that must still inflate the real
 * 256 MiB gzip bomb. A 60s timeout cannot detect sharing silently breaking
 * (the old one-per-mutant path was about 42 inflates and still about 5s), so
 * the non-sharing set is asserted, not timed. The gzip-bomb mutant drops the
 * guard itself; the four manifest-* guards sit above it in the source (in
 * `parseManifest`), so dropping them changes `throughBombGuard`'s prefix and
 * is conservatively not shared.
 */
const BOMB_PATH_MUTANTS = [
  "gzip-bomb",
  "manifest-json",
  "manifest-object",
  "manifest-name-field",
  "manifest-version-field",
] as const;

/**
 * OTSK-672: this test was killed by bun's default 5000ms timeout at 5061.59ms
 * on CI (opum-ai/opum-tasks#84, source-gates job 153166247741) because the
 * 256 MiB gzip-bomb case used to be inflated once per mutant. Sharing the
 * clean bomb outcome (throughBombGuard above) leaves six 256 MiB inflates:
 * the clean control, the gzip-bomb mutant, and the four manifest-* mutants
 * (asserted against BOMB_PATH_MUTANTS below); the explicit 60s timeout is
 * margin over the measured CI runtime, not a substitute for that sharing.
 */
test("dropping each guard either accepts its case or changes the named refusal, and no guard escapes the matrix", async () => {
  // Coverage: the matrix and the source's markers are the same set, and every
  // crafted case names a guard that actually predicts it.
  const markers = [...readerSource.matchAll(/^\s*\/\/ GUARD:(\S+)\s*$/gmu)].map(
    (match) => match[1],
  );
  expect(new Set(markers)).toEqual(new Set(MUTATIONS.map((m) => m.guard)));
  const byGuard = new Map(MUTATIONS.map((m) => [m.guard, m.outcomes]));
  for (const c of ALL_CASES) {
    const outcomes = byGuard.get(c.guard);
    expect(outcomes, `${c.label} names guard ${c.guard}`).toBeDefined();
    expect(
      Object.keys(outcomes ?? {}),
      `${c.label} is predicted under its own guard`,
    ).toContain(c.label);
  }

  // Clean controls: with every guard in place, each case refuses for its own
  // reason and the benign archive is accepted. Capture the gzip-bomb refusal
  // once: its outcome is shared with every mutant whose source through the
  // gzip-bomb guard is unchanged (OTSK-672).
  let cleanBombMessage: string | undefined;
  for (const c of ALL_CASES) {
    if (c.label === BOMB_LABEL) {
      try {
        readPackedManifest(c.bytes, c.label);
      } catch (caught) {
        cleanBombMessage =
          caught instanceof Error ? caught.message : String(caught);
      }
      expect(cleanBombMessage, c.label).toMatch(c.reason);
      continue;
    }
    expect(() => readPackedManifest(c.bytes, c.label), c.label).toThrow(
      c.reason,
    );
  }
  expect(cleanBombMessage, BOMB_LABEL).toBeDefined();
  expect(() => readPackedManifest(validArchive())).not.toThrow();

  const cleanBombSource = throughBombGuard(readerSource);
  const bombPathMutants: string[] = [];
  for (const { guard, outcomes } of MUTATIONS) {
    const mutantSource = dropGuard(readerSource, guard);
    const sharesBombPath = throughBombGuard(mutantSource) === cleanBombSource;
    if (!sharesBombPath) bombPathMutants.push(guard);
    const mutant = await importMutant(mutantSource);
    for (const c of ALL_CASES) {
      let refused = false;
      let message = "";
      let returned = false;
      if (sharesBombPath && c.label === BOMB_LABEL) {
        // The mutant's code through the gzip-bomb guard is byte-identical to
        // the clean reader, so the bomb throws at the same guard before any
        // mutated line is reached; share the clean outcome instead of
        // inflating 256 MiB again for every guard in the matrix.
        refused = true;
        message = cleanBombMessage ?? "";
      } else {
        try {
          mutant.readPackedManifest(c.bytes, c.label);
          returned = true;
        } catch (caught) {
          refused = true;
          message = caught instanceof Error ? caught.message : String(caught);
        }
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
  // OTSK-672 N2: sharing is a set invariant, not a timing one; assert the exact
  // mutants that still take the real bomb.
  expect(bombPathMutants.sort()).toEqual([...BOMB_PATH_MUTANTS].sort());
}, 60_000);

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

let launcherPack: Promise<Buffer> | null = null;
let repoVersion: Promise<string> | null = null;
/** This repository's own launcher version, read from its real package.json. */
function repoLauncherVersion(): Promise<string> {
  if (repoVersion === null) {
    repoVersion = readFile(
      join(import.meta.dir, "..", "package.json"),
      "utf8",
    ).then((text) => (JSON.parse(text) as { version: string }).version);
  }
  return repoVersion;
}
/**
 * A REAL `npm pack --ignore-scripts` of this repository's own launcher: its
 * manifest and its declared `files`, so this is the archive the bundle builder
 * packs, not a stand-in for it. Cached, because the oracle reads the same bytes.
 * The tarball name npm pack derives comes from that real manifest, so the
 * expected name reads it too and never from the VERSION constant the synthetic
 * fixtures use -- a version bump must not break this test.
 */
function packedLauncher(): Promise<Buffer> {
  if (launcherPack === null) {
    launcherPack = (async () => {
      const root = await mkdtemp(join(tmpdir(), "otsk645-launcher-"));
      try {
        const directory = join(root, "launcher");
        await mkdir(join(directory, "bin"), { recursive: true });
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
        return await npmPack(
          directory,
          into,
          tarballName(LAUNCHER_NAME, await repoLauncherVersion()),
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    })();
  }
  return launcherPack;
}

test("a REAL npm pack of this repository's launcher is accepted, every member under the 100-byte name field (OTSK-667)", async () => {
  const bytes = await packedLauncher();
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
  expect(manifest.version).toBe(await repoLauncherVersion());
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

let longPrefixPack: Promise<Buffer> | null = null;
/**
 * A REAL `npm pack` whose package-relative path exceeds the 100-byte name
 * field while its basename fits, so npm emits a ustar prefix and NO pax.
 * Cached: the oracle reads the same bytes, so the accept control and the
 * oracle proof cover one measured artifact rather than two.
 */
function packedLongPrefix(): Promise<Buffer> {
  if (longPrefixPack === null) {
    longPrefixPack = (async () => {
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
        return await npmPack(
          directory,
          into,
          `long-prefix-probe-${VERSION}.tgz`,
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    })();
  }
  return longPrefixPack;
}

test("a real npm pack of a path over 100 bytes whose basename fits uses the ustar prefix, and is accepted", async () => {
  const bytes = await packedLongPrefix();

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
}, 60000);

// --- the node-tar ORACLE: what npm's reader actually sees --------------------------------------

/**
 * The release path's pinned npm (DEC-331 G2), whose bundled node-tar is what
 * npm reads a tarball with. Fetched once, verified against the same integrity
 * the release run pins, and its tar version asserted, so the oracle cannot
 * silently follow a different reader.
 */
const NPM_VERSION = "12.2.3";
const NPM_PIN =
  "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==";
const TAR_VERSION = "7.5.22";
const REAL_NODE = spawnSync("bash", ["-c", "command -v node"], {
  encoding: "utf8",
}).stdout.trim();

let oracleRoot: string | null = null;
async function ensureNpmRoot(): Promise<string> {
  if (oracleRoot !== null) return oracleRoot;
  const response = await fetch(
    `https://registry.npmjs.org/npm/-/npm-${NPM_VERSION}.tgz`,
  );
  if (!response.ok)
    throw new Error(`could not fetch npm ${NPM_VERSION} (${response.status})`);
  const tgz = Buffer.from(await response.arrayBuffer());
  if (`sha512-${createHash("sha512").update(tgz).digest("base64")}` !== NPM_PIN)
    throw new Error(`the fetched npm ${NPM_VERSION} is not the pinned bytes`);
  const dir = await mkdtemp(join(tmpdir(), "otsk645-oracle-"));
  const tgzPath = join(dir, "npm.tgz");
  await writeFile(tgzPath, tgz);
  const installed = join(dir, "npm");
  await mkdir(installed, { recursive: true });
  const extract = spawnSync(
    "/usr/bin/tar",
    ["-xzf", tgzPath, "--strip-components=1", "-C", installed],
    { encoding: "utf8" },
  );
  if (extract.status !== 0)
    throw new Error(`could not extract npm ${NPM_VERSION}: ${extract.stderr}`);
  const bundled = JSON.parse(
    await readFile(
      join(installed, "node_modules", "tar", "package.json"),
      "utf8",
    ),
  ) as { version: string };
  expect(
    bundled.version,
    `the pinned npm ${NPM_VERSION} bundles node-tar ${TAR_VERSION}`,
  ).toBe(TAR_VERSION);
  oracleRoot = installed;
  return installed;
}

afterAll(async () => {
  if (oracleRoot !== null)
    await rm(oracleRoot, { recursive: true, force: true });
});

// The oracle is a separate script run by the probed Node, never tar imported
// into the `bun test` process: a verdict read through Bun's tar is not a
// verdict about the Node that npm actually uses.
const ORACLE_PROBE = fileURLToPath(
  new URL("./fixtures/otsk645-tar-oracle.cjs", import.meta.url),
);

type OracleResult = {
  ok: boolean;
  warnings: Array<{ code: string; message: string }>;
  entries: Array<{ path: string; size: number }>;
  error?: string;
  /** Reported by the probe itself, so the proof names the runtime it ran under. */
  nodeVersion: string;
  execPath: string;
  tarVersion: string;
  /** Defined only under Bun; undefined proves the probe ran on Node. */
  bun?: string;
};

/** Run node-tar from the pinned npm tree over `bytes`; strict rejects on any warning. */
async function runOracle(
  bytes: Buffer,
  installed: string,
  strict: boolean,
): Promise<OracleResult> {
  const dir = await mkdtemp(join(tmpdir(), "otsk645-oracle-run-"));
  try {
    const file = join(dir, "x.tgz");
    await writeFile(file, bytes);
    const run = spawnSync(
      REAL_NODE,
      [ORACLE_PROBE, file, installed, strict ? "strict" : "lenient"],
      { encoding: "utf8", env: { ...process.env, HOME: dir } },
    );
    const last = (run.stdout || "").trim().split("\n").pop() ?? "";
    let parsed: OracleResult;
    try {
      parsed = JSON.parse(last) as OracleResult;
    } catch {
      throw new Error(`the node-tar oracle failed: ${run.stdout}${run.stderr}`);
    }
    // The probe reports the runtime it ACTUALLY loaded, and EVERY call is
    // asserted against it: a run under Bun (process.versions.bun set), or one
    // that resolved a different tar or a different Node, is not this proof.
    expect(
      parsed.bun,
      `the node-tar oracle ran under Bun: ${JSON.stringify(parsed)}`,
    ).toBeUndefined();
    expect(
      parsed.tarVersion,
      `the node-tar oracle loaded node-tar ${parsed.tarVersion}, not ${TAR_VERSION}`,
    ).toBe(TAR_VERSION);
    expect(
      realpathSync(parsed.execPath),
      `the node-tar oracle ran under ${parsed.execPath}, not ${REAL_NODE}`,
    ).toBe(realpathSync(REAL_NODE));
    return parsed;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("node-tar reads the real packs and every accepted fixture exactly as the reader does, with zero warnings", async () => {
  const installed = await ensureNpmRoot();
  expect(REAL_NODE).not.toBe("");
  const fixtures: Array<[string, Buffer]> = [
    ...ACCEPTED,
    ["real npm pack", await packedLauncher()],
    ["real npm pack with a ustar prefix", await packedLongPrefix()],
  ];
  let runtimeProved = false;
  for (const [label, bytes] of fixtures) {
    const reader = readPackedEntries(bytes, label);
    const seen = await runOracle(bytes, installed, true);
    if (!runtimeProved) {
      runtimeProved = true;
      // The probe reports the runtime, execPath and tar version it ACTUALLY
      // loaded; runOracle asserts those on every call, not Bun's emulated
      // process.version and not a constant compared to itself. Here name the
      // runtime once in the log and pin the Node major.
      console.log(
        `node-tar oracle: ${seen.nodeVersion} at ${seen.execPath}, node-tar ${seen.tarVersion} from npm ${NPM_VERSION}`,
      );
      const major = Number(seen.nodeVersion.slice(1).split(".")[0]);
      // CI's source-gates job sets up Node 24, so assert that exact major there.
      // Locally the host's default node varies, so assert only the engines floor
      // this repository declares (package.json "node": ">=18").
      if (process.env.CI) {
        console.log(
          `node-tar oracle runtime gate: CI, asserting Node major 24 (saw ${seen.nodeVersion})`,
        );
        expect(
          major,
          `the oracle ran under Node ${seen.nodeVersion}, not Node 24 (CI)`,
        ).toBe(24);
      } else {
        console.log(
          `node-tar oracle runtime gate: not CI, asserting engines floor 18 (saw ${seen.nodeVersion})`,
        );
        expect(
          major,
          `the oracle ran under Node ${seen.nodeVersion}, below the engines floor 18`,
        ).toBeGreaterThanOrEqual(18);
      }
    }
    expect(seen.ok, `${label}: ${JSON.stringify(seen)}`).toBe(true);
    expect(seen.warnings, label).toEqual([]);
    expect(seen.entries, label).toEqual(
      reader.entries.map((entry) => ({ path: entry.name, size: entry.size })),
    );
  }
}, 120000);

test("strict mode rejects a warning: a hidden shape fails the oracle when strict", async () => {
  const installed = await ensureNpmRoot();
  const c = HIDDEN_CASES.find((item) => item.label === "hidden-linkname");
  if (c === undefined)
    throw new Error("HIDDEN_CASES has no hidden-linkname case");
  // The same bytes pass LENIENTLY with the warning the attack depends on, and
  // must not resolve in strict mode: that is what makes "a warning rejects" a
  // real assertion rather than a claim about the bytes.
  const lenient = await runOracle(c.bytes, installed, false);
  expect(lenient.ok, `${c.label}: ${JSON.stringify(lenient)}`).toBe(true);
  expect(
    lenient.warnings.some((warning) => warning.code === "TAR_ENTRY_INVALID"),
    `${c.label}: ${JSON.stringify(lenient)}`,
  ).toBe(true);
  const strict = await runOracle(c.bytes, installed, true);
  expect(strict.ok, `${c.label}: ${JSON.stringify(strict)}`).toBe(false);
  expect(strict.error).toMatch(/linkpath forbidden/);
}, 120000);

test("the string-prefix guard is a true bypass: node-tar composes a NUL-then-newline prefix as a different path", async () => {
  const installed = await ensureNpmRoot();
  const bytes = packed(
    tarEntry({
      name: "package.json",
      prefix: "package\0\n/sub",
      body: MANIFEST(),
    }),
    endBlocks(),
  );
  expect(() => readPackedManifest(bytes, "prefix-nul-newline")).toThrow(
    /non-NUL byte after its first NUL/,
  );
  // Lenient: node-tar's decString drops the NUL and only the non-newline run
  // after it, so it composes a path that STARTS with "package\n/sub" and keeps
  // the rest of the prefix field's NUL padding. It never sees the manifest at
  // the "package/package.json" this reader would compose without its guard.
  const seen = await runOracle(bytes, installed, false);
  const entry = seen.entries.find((item) =>
    item.path.endsWith("/package.json"),
  );
  expect(entry, JSON.stringify(seen)).toBeDefined();
  expect(entry?.path.startsWith("package\n/sub"), entry?.path).toBe(true);
  expect(entry?.path).not.toBe("package/package.json");
}, 120000);

test("each hidden-manifest shape is refused by the reader, and node-tar proves it would extract the hidden manifest", async () => {
  const installed = await ensureNpmRoot();
  for (const c of HIDDEN_CASES) {
    expect(() => readPackedManifest(c.bytes, c.label), c.label).toThrow(
      c.reason,
    );
    // Lenient, because the attack is node-tar's: it warns, skips the outer
    // header and parses the body, and the entry list proves it.
    const seen = await runOracle(c.bytes, installed, false);
    const manifests = seen.entries.filter(
      (entry) => entry.path === "package/package.json",
    );
    expect(
      manifests.length,
      `${c.label}: node-tar should see the real and the hidden manifest (${JSON.stringify(seen)})`,
    ).toBeGreaterThanOrEqual(2);
  }
}, 120000);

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
  const digests: string[] = [];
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
    digests.push(
      `${createHash("sha256").update(bytes).digest("hex")}  ${row.filename}`,
    );
  }
  // The real builder writes sha256.txt beside the tarballs, so every fixture
  // bundle carries it exactly as a producer's tarballs directory would.
  await writeFile(
    join(bundle, "tarballs", "sha256.txt"),
    `${digests.join("\n")}\n`,
  );
  return { root, bundle };
}

test("the receipt binds exactly the eight pinned names; a renamed or extra package refuses (OTSK-667 second review)", () => {
  expect(receiptTarballs(metadataFixture()).map((row) => row.name)).toEqual([
    ...CANDIDATE_NAMES,
  ]);
  // N6: a release-shaped version with a leading zero is not X.
  expect(() => receiptTarballs(metadataFixture({ version: "01.0.0" }))).toThrow(
    /is not a release version/,
  );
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

test("an unlisted file in the artifact refuses rather than shipping unbound", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    // ACCEPT control: the eight named tarballs plus the builder's sha256.txt,
    // and nothing else, pass generateReceipt and verifyReceipt.
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    expect(receipt.tarballs).toHaveLength(8);
    await expect(verifyReceipt({ bundle, receipt })).resolves.toBeDefined();
    await writeFile(join(bundle, "tarballs", "opum-ai-tasks-9.9.9.tgz"), "x\n");
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false }),
    ).rejects.toThrow("candidate/tarballs holds");
    // N5: every directory entry is compared, so a file that is not a tarball
    // refuses too rather than sitting beside the receipt.
    await rm(join(bundle, "tarballs", "opum-ai-tasks-9.9.9.tgz"));
    await writeFile(join(bundle, "tarballs", "NOTES.txt"), "x\n");
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false }),
    ).rejects.toThrow("candidate/tarballs holds");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verifyReceipt accepts the stored artifact without sha256.txt, and nothing else (B2)", async () => {
  const { root, bundle } = await bundleFixture();
  try {
    const receipt = await generateReceipt({
      bundle,
      environment: ENV,
      write: false,
    });
    // release.yml's candidate-tarballs artifact uploads candidate/tarballs/*.tgz
    // only, so the documented `--verify` step on the stored artifact sees the
    // receipt's eight rows and no builder sha256.txt. generateReceipt still
    // requires the builder's file; verifyReceipt accepts either shape.
    await rm(join(bundle, "tarballs", "sha256.txt"));
    await expect(
      generateReceipt({ bundle, environment: ENV, write: false }),
    ).rejects.toThrow("candidate/tarballs holds");
    await expect(verifyReceipt({ bundle, receipt })).resolves.toBeDefined();
    // Nothing else is allowed beside the receipt's rows: an extra tarball or
    // any other file still refuses.
    await writeFile(join(bundle, "tarballs", "opum-ai-tasks-9.9.9.tgz"), "x\n");
    await expect(verifyReceipt({ bundle, receipt })).rejects.toThrow(
      /the bundle holds/,
    );
    await rm(join(bundle, "tarballs", "opum-ai-tasks-9.9.9.tgz"));
    await writeFile(join(bundle, "tarballs", "NOTES.txt"), "x\n");
    await expect(verifyReceipt({ bundle, receipt })).rejects.toThrow(
      /the bundle holds/,
    );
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
    // N6: a release-shaped version with a leading zero is not the X contract
    // (1.0.0 never 01.0.0), so the tightened per-part regex refuses it.
    const leadingZero = JSON.parse(JSON.stringify(receipt));
    for (const row of leadingZero.tarballs) row.version = "01.0.0";
    await expect(
      verifyReceipt({ bundle, receipt: leadingZero }),
    ).rejects.toThrow(/exactly one release version X/);
    // The consumer-side counterpart of "nothing unbound ships": an extra .tgz
    // beside a receipt that names exactly the pinned eight refuses, and (N5)
    // so does any other extra directory entry because every entry is compared.
    await writeFile(join(bundle, "tarballs", "opum-ai-tasks-9.9.9.tgz"), "x\n");
    await expect(verifyReceipt({ bundle, receipt })).rejects.toThrow(
      /the bundle holds/,
    );
    await rm(join(bundle, "tarballs", "opum-ai-tasks-9.9.9.tgz"));
    await writeFile(join(bundle, "tarballs", "NOTES.txt"), "x\n");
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

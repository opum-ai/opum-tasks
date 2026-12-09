// OTSK-605 (DEC-325 option A): the seven reservation stubs that give the first
// 1.0.0 promotion a plain prior `latest` to record.
//
// A package's FIRST publish sets `latest` whatever dist-tag is used, so staging
// 1.0.0-rc.N onto a name with no prior release leaves an rc on `latest`;
// scripts/promote-release.mjs then refuses that prior, because a promotion
// records a plain X.Y.Z release. Publishing 0.0.0 first leaves `latest` on a
// plain release, and the existing promotion path needs no change (DEC-325).
//
// This script packages the committed stub sources and prints the operator's
// commands. It publishes nothing: every publish is tier 3, run first-party by
// the operator. It also writes nothing into the repository; tarballs are build
// artefacts and are never committed.
//
// Each stub is packed TWICE and the two tarballs are compared, so the hashes
// printed here describe a reproducible artefact rather than one run. The
// reservation is checked before packing: name, version 0.0.0, no dependencies
// on the launcher, and no stray package pulled into a reserved name.
//
// Usage:
//   node scripts/pack-first-publication-stubs.mjs               # fresh temp dir
//   node scripts/pack-first-publication-stubs.mjs --out <dir>   # keep the tarballs
//
// The procedure the operator follows on 18 December, with the six platform
// lines marked pending opum-doc confirmation of DEC-325 scope, is
// docs/runbooks/first-publication-stubs.md.

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { REQUIRED_PLATFORMS } from "./qualification/native-execution-receipt.mjs";
import { REGISTRY_PINS } from "./qualification/registry-visibility.mjs";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const stubsRoot = join(root, "release", "first-publication", "stubs");

const LAUNCHER = "@opum-ai/tasks";
const LAUNCHER_DIRECTORY = "tasks";
const RESERVED_VERSION = "0.0.0";
const LAUNCHER_NOTICE = "not released yet; install @opum-ai/quest";
const PLATFORM_NOTICE =
  "not released yet; not installable on its own - install @opum-ai/quest";

/** Platforms, then the launcher: the order scripts/publish-release.mjs stages in. */
const STUB_DIRECTORIES = Object.freeze([
  ...REQUIRED_PLATFORMS.map((platform) => `tasks-${platform}`),
  LAUNCHER_DIRECTORY,
]);

const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;

/** A shell word, quoted only when it needs to be. */
function shellWord(value) {
  return /^[A-Za-z0-9_./:=@+-]+$/.test(value)
    ? value
    : `'${value.replaceAll("'", `'\\''`)}'`;
}

function commandLine(executable, args) {
  return [executable, ...args.map(shellWord)].join(" ");
}

function publishArgs(tarball) {
  return [
    "publish",
    tarball,
    "--access",
    "public",
    "--tag",
    "latest",
    ...REGISTRY_PINS,
  ];
}

function deprecateArgs(name, notice) {
  return ["deprecate", `${name}@${RESERVED_VERSION}`, notice, ...REGISTRY_PINS];
}

/**
 * Reads one stub's package.json and refuses anything a reserved name must not
 * carry: a different version, dependencies that would pull other packages in,
 * or a name that is not the one its directory is meant to reserve.
 */
async function readStub(directory) {
  const path = join(stubsRoot, directory, "package.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  const expected =
    directory === LAUNCHER_DIRECTORY ? LAUNCHER : `@opum-ai/${directory}`;
  if (manifest.name !== expected)
    throw new Error(
      `${directory}: package name is ${JSON.stringify(manifest.name)}, expected ${JSON.stringify(expected)}`,
    );
  if (manifest.version !== RESERVED_VERSION)
    throw new Error(
      `${directory}: version is ${JSON.stringify(manifest.version)}, expected ${JSON.stringify(RESERVED_VERSION)}`,
    );
  for (const field of ["dependencies", "optionalDependencies"])
    if (manifest[field] && Object.keys(manifest[field]).length > 0)
      throw new Error(
        `${directory}: ${field} must be absent on a reservation stub, found ${JSON.stringify(manifest[field])}`,
      );
  if (directory === LAUNCHER_DIRECTORY) {
    const bin = manifest.bin?.["opum-tasks"];
    if (typeof bin !== "string")
      throw new Error(`${directory}: no opum-tasks bin is declared`);
    if (!existsSync(join(stubsRoot, directory, bin)))
      throw new Error(`${directory}: declared bin ${bin} does not exist`);
  }
  return {
    directory,
    name: manifest.name,
    version: manifest.version,
    notice:
      directory === LAUNCHER_DIRECTORY ? LAUNCHER_NOTICE : PLATFORM_NOTICE,
  };
}

/** Packs one stub into `destination` and returns its tarball and npm's own digest. */
async function pack(stub, destination) {
  const { stdout } = await execFile(
    "npm",
    [
      "pack",
      join(stubsRoot, stub.directory),
      "--pack-destination",
      destination,
      "--ignore-scripts",
      "--json",
    ],
    { cwd: root, maxBuffer: 8 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout);
  if (parsed?.error)
    throw new Error(
      `${stub.name}: npm pack failed: ${parsed.error.summary ?? parsed.error.code}`,
    );
  // npm 12 answers with an object keyed by package name; older versions with
  // an array. Accept both rather than assume the version.
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
  const entry =
    entries.find((candidate) => candidate?.name === stub.name) ?? entries[0];
  if (!entry?.filename)
    throw new Error(`${stub.name}: npm pack reported no filename`);
  // mkdtemp can hand back a symlinked path, and a tarball written through it
  // must be read back through the same resolved root.
  const tarball = join(await realpath(destination), entry.filename);
  if (!existsSync(tarball))
    throw new Error(
      `${stub.name}: npm pack reported ${entry.filename} but no tarball is at ${tarball}`,
    );
  return { tarball, integrity: entry.integrity };
}

async function sha512(tarball) {
  const digest = createHash("sha512")
    .update(await readFile(tarball))
    .digest();
  return {
    hex: digest.toString("hex"),
    integrity: `sha512-${digest.toString("base64")}`,
  };
}

async function main() {
  const outFlag = process.argv.indexOf("--out");
  const requestedOut = outFlag === -1 ? null : process.argv[outFlag + 1];
  if (outFlag !== -1 && !requestedOut) {
    process.stderr.write("--out needs a directory\n");
    return 1;
  }

  const stubs = [];
  for (const directory of STUB_DIRECTORIES)
    stubs.push(await readStub(directory));

  const scratch = await mkdtemp(
    join(tmpdir(), "opum-tasks-first-publication-"),
  );
  const out = requestedOut
    ? resolve(root, requestedOut)
    : join(scratch, "tarballs");
  await mkdir(out, { recursive: true });
  const first = await mkdtemp(join(scratch, "pack-a-"));
  const second = await mkdtemp(join(scratch, "pack-b-"));

  const packed = [];
  const problems = [];
  try {
    for (const stub of stubs) {
      const runA = await pack(stub, first);
      const runB = await pack(stub, second);
      const digestA = await sha512(runA.tarball);
      const digestB = await sha512(runB.tarball);
      if (!SHA512_BASE64.test(digestA.integrity.slice("sha512-".length)))
        problems.push(
          `${stub.name}: ${digestA.integrity} is not a sha512 integrity`,
        );
      // The hash this script computes and the hash npm reports must name the
      // same bytes; a disagreement means one of them read something else.
      if (digestA.integrity !== runA.integrity)
        problems.push(
          `${stub.name}: computed ${digestA.integrity} but npm reported ${runA.integrity}`,
        );
      if (digestA.integrity !== digestB.integrity)
        problems.push(
          `${stub.name}: two packs disagreed (${digestA.integrity} vs ${digestB.integrity}); the tarball is not reproducible`,
        );
      const destination = join(
        out,
        runA.tarball.slice(runA.tarball.lastIndexOf("/") + 1),
      );
      packed.push({
        ...stub,
        tarball: destination,
        source: runA.tarball,
        ...digestA,
      });
    }

    if (problems.length > 0) {
      process.stderr.write(`${problems.join("\n")}\n`);
      return 1;
    }

    // Copy each verified tarball to its destination before printing it.
    for (const entry of packed) await copyFile(entry.source, entry.tarball);

    const npmVersion = (
      await execFile("npm", ["--version"], { cwd: root })
    ).stdout.trim();
    process.stdout.write(
      [
        `Packed ${packed.length} reservation stubs; two runs agree on every sha512.`,
        `Measured with node ${process.version} and npm ${npmVersion}.`,
        "",
        ...packed.map(
          (entry) =>
            `${entry.name}@${entry.version}  ${entry.integrity}  ${entry.tarball}`,
        ),
        "",
        "# Operator commands. Every publish is tier 3: run them first-party.",
        "# The six platform lines are pending opum-doc confirmation of DEC-325 scope.",
        "",
        ...packed.map((entry) =>
          commandLine("npm", publishArgs(entry.tarball)),
        ),
        "",
        "# Then deprecate each reserved version with the notice it prints.",
        "",
        ...packed.map((entry) =>
          commandLine("npm", deprecateArgs(entry.name, entry.notice)),
        ),
        "",
        "# Verify anonymously: every name must read latest 0.0.0.",
        ...packed.map(
          (entry) =>
            `curl -fsS 'https://registry.npmjs.org/-/package/${entry.name.replace("/", "%2f")}/dist-tags'`,
        ),
        "",
      ].join("\n"),
    );
    return 0;
  } finally {
    // The duplicate pack directories go; the tarballs the commands name are
    // the output and stay where the operator can reach them.
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
    if (requestedOut) await rm(scratch, { recursive: true, force: true });
  }
}

process.exitCode = await main();

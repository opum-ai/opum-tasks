import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
// Every case here runs real `npm pack` over candidate fixtures; under a slow
// sandbox the default 5000ms cap trips before the packing work finishes.
setDefaultTimeout(60_000);

/**
 * Fleet finding 9: buildCandidateBundle runs a real host `npm pack`, which
 * inherits the environment and would write ~/.npm/_logs and _cacache under
 * npm's default cache. Point every child npm at a cache under tmpdir, and put
 * the environment back afterwards so a later test file inherits what we did.
 */
const npmCache = mkdtempSync(join(tmpdir(), "candidate-bundle-npm-cache-"));
const priorNpmCache = process.env.npm_config_cache;
const priorNotifier = process.env.npm_config_update_notifier;
process.env.npm_config_cache = npmCache;
process.env.npm_config_update_notifier = "false";
afterAll(async () => {
  if (priorNpmCache === undefined) delete process.env.npm_config_cache;
  else process.env.npm_config_cache = priorNpmCache;
  if (priorNotifier === undefined)
    delete process.env.npm_config_update_notifier;
  else process.env.npm_config_update_notifier = priorNotifier;
  await rm(npmCache, { recursive: true, force: true });
});

async function run(
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<string> {
  const { stdout } = await execFile(command, [...args], { cwd });
  return stdout;
}

import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  buildCandidateBundle,
  executableFor,
  REQUIRED_PLATFORMS,
} from "../../../scripts/build-candidate-bundle.mjs";
import {
  buildInputMarker,
  INPUT_FILES,
  MARKER_PREFIX,
} from "../../../scripts/build-input-digest.mjs";

/**
 * QCLI-135 follow-through. The bundle is how downstream qualification
 * exercises an unpublished build, so the failures worth testing are the ones
 * that would make a run report a product defect when the real problem was a
 * build that was never finished, or bytes that do not match their own manifest.
 */

const COMMIT = "a".repeat(40);

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A minimal repository tree: a root package plus six platform packages. */
async function fixture(
  options: {
    readonly omit?: string;
    readonly version?: string;
    readonly aliasVersion?: string;
    readonly aliasPin?: string;
  } = {},
): Promise<string> {
  const version = options.version ?? "9.9.9";
  const directory = await mkdtemp(join(tmpdir(), "quest-candidate-fixture-"));
  await mkdir(join(directory, "bin"), { recursive: true });
  await writeFile(
    join(directory, "bin", "opum-tasks.cjs"),
    "#!/usr/bin/env node\n",
  );
  await writeFile(join(directory, "LICENSE"), "MIT\n");
  await mkdir(join(directory, "src", "cli"), { recursive: true });
  await writeFile(join(directory, "src", "cli", "main.ts"), "// entry\n");
  for (const path of INPUT_FILES) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), "// input\n");
  }
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({
      name: "@opum-ai/tasks",
      version,
      packageManager: "bun@1.4.2",
      bin: { "opum-tasks": "./bin/opum-tasks.cjs" },
      files: ["bin/opum-tasks.cjs", "LICENSE"],
      taskPlatformPackages: { stale: "values" },
      optionalDependencies: Object.fromEntries(
        REQUIRED_PLATFORMS.map((platform) => [
          `@opum-ai/tasks-${platform}`,
          version,
        ]),
      ),
    }),
  );
  // OTSK-594: the alias is packed with the bundle, at the module's versions.
  const aliasDirectory = join(directory, "npm", "quest-alias");
  await mkdir(join(aliasDirectory, "bin"), { recursive: true });
  await writeFile(
    join(aliasDirectory, "bin", "quest.cjs"),
    "#!/usr/bin/env node\n",
  );
  await writeFile(join(aliasDirectory, "LICENSE"), "MIT\n");
  await writeFile(
    join(aliasDirectory, "package.json"),
    JSON.stringify({
      name: "@opum-ai/quest",
      version: options.aliasVersion ?? version,
      publishConfig: { access: "public" },
      bin: { quest: "./bin/quest.cjs" },
      files: ["bin/quest.cjs", "LICENSE"],
      dependencies: { "@opum-ai/tasks": options.aliasPin ?? version },
    }),
  );
  for (const platform of REQUIRED_PLATFORMS) {
    if (platform === options.omit) continue;
    const packageDirectory = join(directory, "npm", `tasks-${platform}`);
    await mkdir(join(packageDirectory, "bin"), { recursive: true });
    const bytes = `binary for ${platform}`;
    await writeFile(
      join(packageDirectory, "bin", executableFor(platform)),
      bytes,
    );
    await writeFile(join(packageDirectory, "LICENSE"), "MIT\n");
    await writeFile(
      join(packageDirectory, "package.json"),
      JSON.stringify({
        name: `@opum-ai/tasks-${platform}`,
        version,
        files: [`bin/${executableFor(platform)}`],
        taskBinarySha256: sha256(bytes),
      }),
    );
  }
  return directory;
}

async function commitAll(directory: string, message: string): Promise<string> {
  await run("git", ["add", "-A"], directory);
  await run("git", ["commit", "-qm", message], directory);
  return (await run("git", ["rev-parse", "HEAD"], directory)).trim();
}

/**
 * A fixture that is also a Git repository with everything committed, so the
 * comparison against the committed blobs (QCLI-419) has a repository to run
 * in. It needs one: outside a repository `git diff` runs in --no-index mode
 * and exits 1 for an inaccessible path, which reads as "rebuilt".
 */
async function commitFixture(directory: string): Promise<string> {
  await run("git", ["init", "-q"], directory);
  await run("git", ["config", "user.email", "t@example.com"], directory);
  await run("git", ["config", "user.name", "t"], directory);
  await run("git", ["add", "src", "package.json", ...INPUT_FILES], directory);
  await run("git", ["commit", "-qm", "fixture inputs"], directory);
  const inputsCommit = (
    await run("git", ["rev-parse", "HEAD"], directory)
  ).trim();
  const marker = buildInputMarker({
    directory,
    commit: inputsCommit,
  });
  const rootPackagePath = join(directory, "package.json");
  const rootPackage = JSON.parse(await readFile(rootPackagePath, "utf8"));
  const checksums: Record<string, string> = {};
  for (const platform of REQUIRED_PLATFORMS) {
    const packageDirectory = join(directory, "npm", `tasks-${platform}`);
    const bytes = `binary for ${platform}\n${marker}\n`;
    await writeFile(
      join(packageDirectory, "bin", executableFor(platform)),
      bytes,
    );
    const manifestPath = join(packageDirectory, "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(
      manifestPath,
      JSON.stringify({ ...manifest, taskBinarySha256: sha256(bytes) }),
    );
    checksums[`@opum-ai/tasks-${platform}`] = sha256(bytes);
  }
  rootPackage.taskPlatformPackages = checksums;
  await writeFile(rootPackagePath, `${JSON.stringify(rootPackage, null, 2)}\n`);
  await run("git", ["add", "-A"], directory);
  await run("git", ["commit", "-qm", "fixture programs"], directory);
  return (await run("git", ["rev-parse", "HEAD"], directory)).trim();
}

async function writeProgram(
  directory: string,
  platform: string,
  bytes: string,
): Promise<void> {
  await writeFile(
    join(directory, "npm", `tasks-${platform}`, "bin", executableFor(platform)),
    bytes,
  );
  const manifestPath = join(
    directory,
    "npm",
    `tasks-${platform}`,
    "package.json",
  );
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(
    manifestPath,
    JSON.stringify({ ...manifest, taskBinarySha256: sha256(bytes) }),
  );
  const rootPackagePath = join(directory, "package.json");
  const rootPackage = JSON.parse(await readFile(rootPackagePath, "utf8"));
  await writeFile(
    rootPackagePath,
    `${JSON.stringify(
      {
        ...rootPackage,
        taskPlatformPackages: {
          ...rootPackage.taskPlatformPackages,
          [`@opum-ai/tasks-${platform}`]: sha256(bytes),
        },
      },
      null,
      2,
    )}\n`,
  );
}

test("the bundle matches the consumer's contract exactly", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const commit = await commitFixture(directory);
    // Committed artifacts are the release-ref shape since QCLI-419: off a
    // release ref they refuse, because nothing rebuilt them for this source.
    const built = await buildCandidateBundle({
      commit,
      out,
      directory,
      releaseRef: true,
    });

    // Every field opum-cli-e2e reads. sourceCommit is required and it throws
    // before recording a row if absent, so a wrong shape here costs a whole run.
    const metadata = JSON.parse(
      await readFile(join(out, "evidence", "package-metadata.json"), "utf8"),
    );
    expect(metadata.sourceCommit).toBe(commit);
    expect(metadata.version).toBe("9.9.9");
    expect(metadata.packages.map((row: { name: string }) => row.name)).toEqual(
      REQUIRED_PLATFORMS.map((platform) => `@opum-ai/tasks-${platform}`),
    );
    for (const row of metadata.packages)
      expect(row.name).toMatch(/^@opum-ai\/tasks-(.+)$/);

    // The root tarball's filename is matched by name downstream. Since
    // QCLI-399 (Article 3 clause 5, ODOC-302) the STAGED launcher is X-rc.N,
    // and the X launcher sits apart in final/: it is never staged.
    const names = built.digests.map(
      (row: { filename: string }) => row.filename,
    );
    expect(names).toContain("opum-ai-tasks-9.9.9-rc.1.tgz");
    expect(names).not.toContain("opum-ai-tasks-9.9.9.tgz");
    expect(built.rcVersion).toBe("9.9.9-rc.1");
    expect(metadata.launcher).toMatchObject({
      stagedVersion: "9.9.9-rc.1",
      stagedTarball: "opum-ai-tasks-9.9.9-rc.1.tgz",
      finalVersion: "9.9.9",
      finalTarball: "final/opum-ai-tasks-9.9.9.tgz",
    });
    const finalLines = (
      await readFile(join(out, "final", "sha256.txt"), "utf8")
    )
      .trim()
      .split("\n");
    expect(finalLines).toEqual([
      `${sha256(await readFile(join(out, "final", "opum-ai-tasks-9.9.9.tgz")))}  opum-ai-tasks-9.9.9.tgz`,
      `${sha256(await readFile(join(out, "final", "opum-ai-quest-9.9.9.tgz")))}  opum-ai-quest-9.9.9.tgz`,
    ]);
    // OTSK-594 / DEC-317 (a1) clause 1: the alias stages with the launcher.
    expect(names).toContain("opum-ai-quest-9.9.9-rc.1.tgz");
    expect(names).not.toContain("opum-ai-quest-9.9.9.tgz");
    expect(metadata.alias).toMatchObject({
      name: "@opum-ai/quest",
      stagedVersion: "9.9.9-rc.1",
      stagedTarball: "opum-ai-quest-9.9.9-rc.1.tgz",
      finalVersion: "9.9.9",
      finalTarball: "final/opum-ai-quest-9.9.9.tgz",
    });
    expect(metadata.alias.finalSha256).toBe(
      sha256(await readFile(join(out, "final", "opum-ai-quest-9.9.9.tgz"))),
    );
    expect(metadata.launcher.finalSha256).toBe(built.final.digest);

    // sha256.txt lines are '<digest>  <filename>' and must be true of the
    // bytes on disk, not merely internally consistent.
    const lines = (await readFile(join(out, "tarballs", "sha256.txt"), "utf8"))
      .trim()
      .split("\n");
    expect(lines.length).toBe(8);
    for (const line of lines) {
      const [digest, filename] = line.split("  ");
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(
        sha256(await readFile(join(out, "tarballs", filename as string))),
      ).toBe(digest);
    }

    // OTSK-630 PR 2 review finding 3: the producer's expected-member map
    // covers every tarball it packed, the alias included, so the credential
    // job's member check has the same list to compare against. release.yml's
    // own check iterates the STAGE PLAN, not this map's keys, so the alias
    // entry cannot change what that job checks.
    const members = JSON.parse(
      await readFile(join(out, "evidence", "tarball-members.json"), "utf8"),
    );
    expect(Object.keys(members).sort()).toEqual([...names].sort());
    expect(Object.keys(members)).toContain("opum-ai-quest-9.9.9-rc.1.tgz");
    for (const filename of Object.keys(members)) {
      const listed = (
        await readFile(join(out, "tarballs", "sha256.txt"), "utf8")
      ).includes(`  ${filename}`);
      expect(listed, filename).toBe(true);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("a five-platform build refuses rather than producing a bundle", async () => {
  // Downstream this would surface as a coverage failure that reads like a
  // product defect. It is a build that was never finished, so it fails here.
  const directory = await fixture({ omit: "win32-arm64" });
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    await expect(
      buildCandidateBundle({ commit: COMMIT, out, directory }),
    ).rejects.toThrow(/missing: win32-arm64/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("a binary that disagrees with its own manifest never reaches a bundle", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    await writeFile(
      join(directory, "npm", "tasks-linux-x64", "bin", "opum-tasks"),
      "swapped after the manifest was written",
    );
    await expect(
      buildCandidateBundle({ commit: COMMIT, out, directory }),
    ).rejects.toThrow(/does not match its own manifest/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("a platform package left at the previous version is refused", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const path = join(directory, "npm", "tasks-darwin-x64", "package.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...manifest, version: "9.9.8" }));
    await expect(
      buildCandidateBundle({ commit: COMMIT, out, directory }),
    ).rejects.toThrow(/version 9\.9\.8, root is 9\.9\.9/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("the packed root carries re-derived digests, and the working tree is left untouched", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    // A repository plus releaseRef for the same reasons as the contract test
    // above (QCLI-419).
    const commit = await commitFixture(directory);
    const before = await readFile(join(directory, "package.json"), "utf8");
    await buildCandidateBundle({
      commit,
      out,
      directory,
      releaseRef: true,
    });

    // The digests must be re-derived from the binaries actually present, or a
    // bundle assembled from separately-built artifacts advertises the previous
    // release's values.
    // Both launchers: the staged rc and the X that reaches latest.
    for (const [packed, version] of [
      [join(out, "tarballs", "opum-ai-tasks-9.9.9-rc.1.tgz"), "9.9.9-rc.1"],
      [join(out, "final", "opum-ai-tasks-9.9.9.tgz"), "9.9.9"],
    ] as const) {
      const extracted = join(out, `root-${version}`);
      await mkdir(extracted, { recursive: true });
      await execFile("tar", ["xzf", packed, "-C", extracted]);
      const shipped = JSON.parse(
        await readFile(join(extracted, "package", "package.json"), "utf8"),
      );
      expect(shipped.version).toBe(version);
      for (const platform of REQUIRED_PLATFORMS) {
        expect(shipped.taskPlatformPackages[`@opum-ai/tasks-${platform}`]).toBe(
          sha256(
            await readFile(
              join(
                directory,
                "npm",
                `tasks-${platform}`,
                "bin",
                executableFor(platform),
              ),
            ),
          ),
        );
        // The rc launcher pins the platforms at exactly X, not at the rc.
        expect(shipped.optionalDependencies[`@opum-ai/tasks-${platform}`]).toBe(
          "9.9.9",
        );
      }
      expect(shipped.taskPlatformPackages.stale).toBeUndefined();
    }

    // And the repository is left exactly as it was found. A build step that
    // mutates the working tree eventually has that mutation swept into an
    // unrelated commit — which happened: a red-case test's tampered digest
    // reached dev inside another change and failed CI there.
    expect(await readFile(join(directory, "package.json"), "utf8")).toBe(
      before,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

/**
 * OTSK-707 review N1: in rebuild mode the committed checksum map may describe
 * earlier bytes, so packing must re-derive it from the programs actually
 * present. This fixture rebuilds linux-x64 in the working tree (its manifest
 * digest updated, the committed root map left stale), which is exactly the
 * branch-dispatch shape.
 */
async function staleMapRebuild(directory: string): Promise<{
  commit: string;
  rebuiltDigest: string;
}> {
  const commit = await commitFixture(directory);
  const marker = buildInputMarker({ directory, commit });
  const rebuilt = `binary for linux-x64 rebuilt\n${marker}\n`;
  const packageDirectory = join(directory, "npm", "tasks-linux-x64");
  await writeFile(join(packageDirectory, "bin", "opum-tasks"), rebuilt);
  const manifestPath = join(packageDirectory, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(
    manifestPath,
    JSON.stringify({ ...manifest, taskBinarySha256: sha256(rebuilt) }),
  );
  return { commit, rebuiltDigest: sha256(rebuilt) };
}

test("rebuild mode re-derives a stale committed checksum map into the packed root", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const { commit, rebuiltDigest } = await staleMapRebuild(directory);
    const committed = JSON.parse(
      await readFile(join(directory, "package.json"), "utf8"),
    ).taskPlatformPackages["@opum-ai/tasks-linux-x64"];
    expect(committed).not.toBe(rebuiltDigest);
    const built = await buildCandidateBundle({ commit, out, directory });
    expect(built.artifactProvenance).toBe("rebuilt");
    const extracted = join(out, "root-rebuild");
    await mkdir(extracted, { recursive: true });
    await execFile("tar", [
      "xzf",
      join(out, "tarballs", "opum-ai-tasks-9.9.9-rc.1.tgz"),
      "-C",
      extracted,
    ]);
    const shipped = JSON.parse(
      await readFile(join(extracted, "package", "package.json"), "utf8"),
    );
    expect(shipped.taskPlatformPackages["@opum-ai/tasks-linux-x64"]).toBe(
      rebuiltDigest,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);

test("a successful rebuild-mode pack restores the stale committed package.json", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const { commit, rebuiltDigest } = await staleMapRebuild(directory);
    const packagePath = join(directory, "package.json");
    const before = await readFile(packagePath, "utf8");
    expect(before).not.toContain(rebuiltDigest);
    await buildCandidateBundle({ commit, out, directory });
    expect(await readFile(packagePath, "utf8")).toBe(before);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);

test("DEC-317 (a13) Q1: candidate mode packs the launcher and alias at exactly X", async () => {
  // The qualifying candidate's bytes must be the bytes that ship, so N never
  // appears in a package version; it identifies the run through the receipt.
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const commit = await commitFixture(directory);
    const built = await buildCandidateBundle({
      commit,
      out,
      directory,
      fromCommitted: true,
      candidate: true,
    });
    expect(built.rcVersion).toBe("9.9.9");
    const metadata = JSON.parse(
      await readFile(join(out, "evidence", "package-metadata.json"), "utf8"),
    );
    expect(metadata.launcher.stagedVersion).toBe("9.9.9");
    expect(metadata.launcher.stagedTarball).toBe("opum-ai-tasks-9.9.9.tgz");
    expect(metadata.alias.stagedVersion).toBe("9.9.9");
    expect(metadata.alias.stagedTarball).toBe("opum-ai-quest-9.9.9.tgz");
    const files = (await readdir(join(out, "tarballs"))).filter((name) =>
      name.endsWith(".tgz"),
    );
    expect(files).toHaveLength(8);
    expect(files.every((name) => name.includes("-9.9.9.tgz"))).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}, 60000);

test("DEC-317 (a13) Q1: candidate mode refuses a release ref", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const commit = await commitFixture(directory);
    await expect(
      buildCandidateBundle({
        commit,
        out,
        directory,
        candidate: true,
        releaseRef: true,
      }),
    ).rejects.toThrow("refusing candidate mode on a release ref");
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("DEC-317 (a13): fromCommitted packs the committed artifacts at a branch head and refuses a rebuilt one", async () => {
  // The pack-only release mode packs what a dispatched branch commits. It
  // shares the tag path's provenance rule: a committed set is the bytes the
  // commit carries (allowed), and a rebuilt set is not (refused). It is the
  // explicit caller statement, so the off-a-release-ref mirror refusal below
  // does not apply to it.
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const commit = await commitFixture(directory);
    const built = await buildCandidateBundle({
      commit,
      out,
      directory,
      fromCommitted: true,
    });
    expect(built.artifactProvenance).toBe("committed");
    expect(built.rcVersion).toBe("9.9.9-rc.1");

    // Rebuild one platform's binary, updating its own manifest digest so the
    // provenance comparison is what refuses — not the manifest check.
    const binary = join(
      directory,
      "npm",
      "tasks-linux-x64",
      "bin",
      "opum-tasks",
    );
    const bytes = "a rebuild that is not the committed blob";
    await writeFile(binary, bytes);
    const manifestPath = join(
      directory,
      "npm",
      "tasks-linux-x64",
      "package.json",
    );
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(
      manifestPath,
      JSON.stringify({ ...manifest, taskBinarySha256: sha256(bytes) }),
    );
    await expect(
      buildCandidateBundle({ commit, out, directory, fromCommitted: true }),
    ).rejects.toThrow(/rebuilt artifacts.*linux-x64/s);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("a pack failure during bundle assembly leaves the root package.json untouched", async () => {
  // QCLI-420: the mutation window (re-derived digests, then a version swap per
  // launcher) used to restore package.json only on the success path, so a throw
  // from packing left the tree rewritten with version X-rc.N and re-derived
  // digests. npm always ships a package's `bin` files, so removing the root
  // launcher makes the packed root tarball omit package/bin/opum-tasks.cjs and
  // pack() throw. That file is at the root, not under npm/tasks-<platform>/, so
  // the QCLI-419 rebuilt check is unaffected and releaseRef: true reaches
  // packing (off a release ref committed platform artifacts refuse earlier).
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const commit = await commitFixture(directory);
    await rm(join(directory, "bin", "opum-tasks.cjs"));
    // The pre-run state the function must restore to.
    const before = await readFile(join(directory, "package.json"), "utf8");
    await expect(
      buildCandidateBundle({ commit, out, directory, releaseRef: true }),
    ).rejects.toThrow(/does not contain package\/bin\/opum-tasks\.cjs/);
    expect(await readFile(join(directory, "package.json"), "utf8")).toBe(
      before,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("a tarball-name mismatch during bundle assembly leaves the root package.json untouched", async () => {
  // The other throw inside the mutation window: packLauncher writes the root
  // package.json with its packed version, then the archive npm produces must be
  // named tarballName("@opum-ai/tasks", version). A different root `name` makes
  // npm name the archive after it instead, so packLauncher throws after the
  // rewrite — the failure path QCLI-420 moved into a finally.
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const packagePath = join(directory, "package.json");
    const manifest = JSON.parse(await readFile(packagePath, "utf8"));
    await writeFile(
      packagePath,
      JSON.stringify({ ...manifest, name: "@opum-ai/tasks-demo" }),
    );
    const commit = await commitFixture(directory);
    // Captured after the mutation, so it is the pre-run state the function must
    // restore to.
    const before = await readFile(packagePath, "utf8");
    await expect(
      buildCandidateBundle({ commit, out, directory, releaseRef: true }),
    ).rejects.toThrow(/root archive is .*expected/);
    expect(await readFile(packagePath, "utf8")).toBe(before);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("a bundle without a real source commit is refused", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    await expect(
      buildCandidateBundle({ commit: "not-a-commit", out, directory }),
    ).rejects.toThrow(/not a 40-hex commit id/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("a source commit that does not resolve refuses before any artifact is tied to it", async () => {
  // Two measured shapes, found reviewing QCLI-419. A directory with no
  // repository behind it: `git diff` switches to --no-index mode and reports
  // every path as a difference, which read as "rebuilt" and built a bundle
  // anyway. And a 40-hex commit the repository does not have: it contributed
  // nothing to `rebuilt`, so the refusal named committed artifacts rather
  // than the real cause.
  const checked = await fixture();
  const unchecked = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    await commitFixture(checked);
    await expect(
      buildCandidateBundle({ commit: COMMIT, out, directory: checked }),
    ).rejects.toThrow(/does not resolve to a commit/);
    await expect(
      buildCandidateBundle({ commit: COMMIT, out, directory: unchecked }),
    ).rejects.toThrow(/does not resolve to a commit/);
  } finally {
    await rm(checked, { recursive: true, force: true });
    await rm(unchecked, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("a bundle refuses committed platform artifacts off a release ref, and refuses rebuilds on one", async () => {
  // Bun's --compile output is not byte-reproducible, so a bundle assembled
  // from fresh builds names a commit whose bytes it does not contain. That
  // happened, and was caught downstream by digest comparison rather than here.
  // The mirror image is the measured QCLI-419 defect: off a release ref
  // nothing rebuilt the platform packages, so they are bytes the tree already
  // carried — an earlier release's build — and a laptop run stamped them with
  // the current sourceCommit and called them "committed".
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const commit = await commitFixture(directory);

    // The violating shape: committed artifacts, no release ref. It refuses
    // BEFORE packing, so nothing is written: not the metadata, and not the
    // root package.json rewrite the packing path performs below the check.
    const before = await readFile(join(directory, "package.json"), "utf8");
    await expect(
      buildCandidateBundle({ commit, out, directory }),
    ).rejects.toThrow(/committed platform artifacts/);
    await expect(
      readFile(join(out, "evidence", "package-metadata.json"), "utf8"),
    ).rejects.toThrow();
    expect(await readFile(join(directory, "package.json"), "utf8")).toBe(
      before,
    );

    // On a release ref the same committed bytes are the shape that ships.
    const committed = await buildCandidateBundle({
      commit,
      out,
      directory,
      releaseRef: true,
    });
    expect(committed.artifactProvenance).toBe("committed");
    const metadata = JSON.parse(
      await readFile(join(out, "evidence", "package-metadata.json"), "utf8"),
    );
    expect(metadata.sourceCommit).toBe(commit);
    expect(metadata.artifactProvenance).toBe("committed");
    expect(metadata.rebuiltPlatforms).toBeUndefined();

    // A real rebuild regenerates the manifest too, so the manifest check
    // cannot catch it. Only the comparison against the committed blob can.
    const bytes = `a genuinely rebuilt binary\n${buildInputMarker({
      directory,
      commit: "HEAD",
    })}\n`;
    await writeFile(
      join(directory, "npm", "tasks-linux-arm64", "bin", "opum-tasks"),
      bytes,
    );
    const manifestPath = join(
      directory,
      "npm",
      "tasks-linux-arm64",
      "package.json",
    );
    await writeFile(
      manifestPath,
      JSON.stringify({
        ...JSON.parse(await readFile(manifestPath, "utf8")),
        taskBinarySha256: sha256(bytes),
      }),
    );

    // Off a release ref this is the accepted shape: matrix-built artifacts.
    const rebuilt = await buildCandidateBundle({ commit, out, directory });
    expect(rebuilt.artifactProvenance).toBe("rebuilt");
    expect(
      JSON.parse(
        await readFile(join(out, "evidence", "package-metadata.json"), "utf8"),
      ).rebuiltPlatforms,
    ).toEqual(["linux-arm64"]);

    // On a release ref it is fatal: a release publishes the committed bytes,
    // so a bundle of rebuilds describes something else entirely.
    await expect(
      buildCandidateBundle({ commit, out, directory, releaseRef: true }),
    ).rejects.toThrow(/rebuilt artifacts.*linux-arm64/s);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
  // QCLI-466: this test builds several candidate bundles, which is far slower
  // than bun's 5000ms per-test default allows for under CI load. Measured in
  // CI (prepublication-qualification run 37689693005, 2026-10-07): it hit that
  // cap and was killed at 5000.80ms, while the heaviest siblings in this same
  // file ran ~2470ms; locally it runs ~3.4s. 60_000 -- the repo's slow-test
  // convention -- gives a wide margin over that measured CI floor, so the same
  // tree cannot pass source-gates on one run and fail on another.
}, 60_000);

// OTSK-594 / DEC-317 (a1) clause 1, both directions. A well-formed alias packs
// at X-rc.N pinning the module at X-rc.N, and at X pinning X; any alias that is
// not at the module's version, or pins a different one, refuses before a single
// byte is packed, and leaves its package.json as it found it.

async function packedAliasManifest(tarball: string) {
  const unpacked = await mkdtemp(join(tmpdir(), "quest-alias-unpack-"));
  try {
    await run("tar", ["-xzf", tarball, "-C", unpacked], unpacked);
    return JSON.parse(
      await readFile(join(unpacked, "package", "package.json"), "utf8"),
    );
  } finally {
    await rm(unpacked, { recursive: true, force: true });
  }
}

test("OTSK-594: the alias packs at the staged and final versions, pinning the module at each", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const commit = await commitFixture(directory);
    await buildCandidateBundle({ commit, out, directory, releaseRef: true });
    const staged = await packedAliasManifest(
      join(out, "tarballs", "opum-ai-quest-9.9.9-rc.1.tgz"),
    );
    expect(staged.version).toBe("9.9.9-rc.1");
    expect(staged.dependencies).toEqual({ "@opum-ai/tasks": "9.9.9-rc.1" });
    const final = await packedAliasManifest(
      join(out, "final", "opum-ai-quest-9.9.9.tgz"),
    );
    expect(final.version).toBe("9.9.9");
    expect(final.dependencies).toEqual({ "@opum-ai/tasks": "9.9.9" });
    // The source tree's alias is left exactly as it was.
    expect(
      JSON.parse(
        await readFile(
          join(directory, "npm", "quest-alias", "package.json"),
          "utf8",
        ),
      ),
    ).toMatchObject({
      version: "9.9.9",
      dependencies: { "@opum-ai/tasks": "9.9.9" },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

for (const [label, options, expected] of [
  [
    "an alias at another version",
    { aliasVersion: "9.9.8" },
    "declares version",
  ],
  [
    "an alias pinning another module version",
    { aliasPin: "9.9.8" },
    "pins @opum-ai/tasks",
  ],
  ["an alias pinning a range", { aliasPin: "^9.9.9" }, "pins @opum-ai/tasks"],
] as const) {
  test(`OTSK-594: ${label} refuses the bundle and leaves the tree untouched`, async () => {
    const directory = await fixture(options);
    const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
    try {
      const commit = await commitFixture(directory);
      const before = await readFile(
        join(directory, "npm", "quest-alias", "package.json"),
        "utf8",
      );
      await expect(
        buildCandidateBundle({ commit, out, directory, releaseRef: true }),
      ).rejects.toThrow(expected);
      expect(
        await readFile(
          join(directory, "npm", "quest-alias", "package.json"),
          "utf8",
        ),
      ).toBe(before);
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    }
  });
}

test("packing refuses one changed source line without a rebuild, and writes nothing", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    await commitFixture(directory);
    await writeFile(
      join(directory, "src", "cli", "main.ts"),
      "// entry changed\n",
    );
    const commit = await commitAll(directory, "changed source");
    await expect(
      buildCandidateBundle({ commit, out, directory, releaseRef: true }),
    ).rejects.toThrow(
      /refusing to pack: 6 of 6 platform programs do not report the build digest/,
    );
    expect(await readdir(out)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);

test("packing refuses one old program among six, and names only that one", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    await commitFixture(directory);
    const otherMarker = `${MARKER_PREFIX}${"0".repeat(64)}`;
    await writeProgram(
      directory,
      "win32-x64",
      `binary for win32-x64 built from other inputs\n${otherMarker}\n`,
    );
    const commit = await commitAll(directory, "one old program");
    let message = "";
    try {
      await buildCandidateBundle({ commit, out, directory, releaseRef: true });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("refusing to pack: 1 of 6 platform programs");
    expect(message).toContain("win32-x64: was built from other inputs");
    for (const platform of REQUIRED_PLATFORMS)
      if (platform !== "win32-x64")
        expect(message).not.toContain(`${platform}:`);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);

test("packing refuses a program that reports no build digest", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    await commitFixture(directory);
    await writeProgram(
      directory,
      "darwin-x64",
      "a program with no digest at all\n",
    );
    const commit = await commitAll(directory, "program without a digest");
    await expect(
      buildCandidateBundle({ commit, out, directory, releaseRef: true }),
    ).rejects.toThrow(/darwin-x64: reports no build digest/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);

test("packing accepts an unchanged tree, also after the commit that adds the checksums", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  const rebuildOut = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const commit = await commitFixture(directory);
    const committed = await buildCandidateBundle({
      commit,
      out,
      directory,
      fromCommitted: true,
      candidate: true,
    });
    expect(committed.artifactProvenance).toBe("committed");

    // A rebuild off a branch carries different program bytes from the commit,
    // but the same digest of the inputs, and is accepted.
    const marker = buildInputMarker({ directory, commit });
    await writeProgram(
      directory,
      "linux-x64",
      `binary for linux-x64 rebuilt\n${marker}\n`,
    );
    const rebuilt = await buildCandidateBundle({
      commit,
      out: rebuildOut,
      directory,
    });
    expect(rebuilt.artifactProvenance).toBe("rebuilt");
    expect(
      JSON.parse(
        await readFile(
          join(rebuildOut, "evidence", "package-metadata.json"),
          "utf8",
        ),
      ).rebuiltPlatforms,
    ).toEqual(["linux-x64"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
    await rm(rebuildOut, { recursive: true, force: true });
  }
}, 60_000);

test("packing committed programs refuses a changed checksum in the map, and names it", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    await commitFixture(directory);
    const packagePath = join(directory, "package.json");
    const original = JSON.parse(await readFile(packagePath, "utf8"));

    await writeFile(
      packagePath,
      `${JSON.stringify(
        {
          ...original,
          taskPlatformPackages: {
            ...original.taskPlatformPackages,
            "@opum-ai/tasks-linux-x64": "0".repeat(64),
          },
        },
        null,
        2,
      )}\n`,
    );
    const changed = await commitAll(directory, "changed checksum");
    await expect(
      buildCandidateBundle({
        commit: changed,
        out,
        directory,
        fromCommitted: true,
        candidate: true,
      }),
    ).rejects.toThrow(
      /refusing to pack: the checksums in package\.json at [0-9a-f]{7} do not match the programs: @opum-ai\/tasks-linux-x64/,
    );

    const missingMap = { ...original.taskPlatformPackages };
    delete missingMap["@opum-ai/tasks-win32-x64"];
    await writeFile(
      packagePath,
      `${JSON.stringify(
        { ...original, taskPlatformPackages: missingMap },
        null,
        2,
      )}\n`,
    );
    const missing = await commitAll(directory, "missing checksum");
    await expect(
      buildCandidateBundle({
        commit: missing,
        out,
        directory,
        fromCommitted: true,
        candidate: true,
      }),
    ).rejects.toThrow(
      /refusing to pack: the checksums in package\.json at [0-9a-f]{7} do not match the programs: @opum-ai\/tasks-win32-x64/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);

test("packing refuses any other changed package.json field without a rebuild", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    await commitFixture(directory);
    const packagePath = join(directory, "package.json");
    const manifest = JSON.parse(await readFile(packagePath, "utf8"));
    await writeFile(
      packagePath,
      `${JSON.stringify(
        { ...manifest, description: "changed after the build" },
        null,
        2,
      )}\n`,
    );
    const commit = await commitAll(directory, "changed description");
    await expect(
      buildCandidateBundle({
        commit,
        out,
        directory,
        fromCommitted: true,
        candidate: true,
      }),
    ).rejects.toThrow(
      /refusing to pack: 6 of 6 platform programs do not report the build digest/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);

test("packing committed programs refuses a package.json that differs from the commit", async () => {
  const directory = await fixture();
  const out = await mkdtemp(join(tmpdir(), "quest-candidate-out-"));
  try {
    const commit = await commitFixture(directory);
    const packagePath = join(directory, "package.json");
    const manifest = JSON.parse(await readFile(packagePath, "utf8"));
    await writeFile(
      packagePath,
      `${JSON.stringify({ ...manifest, description: "uncommitted" }, null, 2)}\n`,
    );
    await expect(
      buildCandidateBundle({
        commit,
        out,
        directory,
        fromCommitted: true,
        candidate: true,
      }),
    ).rejects.toThrow(
      /refusing to pack: package\.json on disk is not the one committed at [0-9a-f]{7}/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);

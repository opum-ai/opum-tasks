import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registryHoldsTarball } from "../scripts/qualification/bundle-integrity.mjs";

/**
 * OTSK-623 PR B2 / AC1 (ODOC-664, opum-ai/opum-doc#2321, DEC-331 (a5)).
 * `release-provenance.mjs --post` is retired; the G3 attestation read in
 * release-verify.yml is the commit binding. The tag-peel refusals (AC3) stay
 * untouched.
 */

const root = join(import.meta.dir, "..");
const read = (path: string) => readFile(join(root, path), "utf8");

test("release-verify has no --post step and no E2E_RECEIPT_READ_TOKEN", async () => {
  const verify = await read(".github/workflows/release-verify.yml");
  expect(verify).not.toContain("release-provenance.mjs");
  expect(verify).not.toContain("E2E_RECEIPT_READ_TOKEN");
  // The other reader is release.yml's gate job's receipt step; it stays.
  expect(await read(".github/workflows/release.yml")).toContain(
    "E2E_RECEIPT_READ_TOKEN",
  );
});

test("the G3 commit binding is present and binds the proven SHA", async () => {
  const verify = await read(".github/workflows/release-verify.yml");
  expect(verify).toContain("require-attestations.mjs");
  expect(verify).toContain('--source-repo "${GITHUB_REPOSITORY}"');
  expect(verify).toContain('--source-commit "${PROVEN_SHA}"');
  expect(verify).toContain("PROVEN_SHA: ${{ steps.staging.outputs.sha }}");
});

test("pair-receipt no longer reads or compares npm's gitHead", async () => {
  const pair = await read("scripts/qualification/pair-receipt.mjs");
  expect(pair).not.toContain("observed.gitHead");
  expect(pair).not.toContain("gitHead = view.gitHead");
  // The tag-peel refusal (the AC3 binding on the promotion side) stays.
  expect(pair).toContain(
    "!observed.commit || quest.commit !== observed.commit",
  );
});

test("release-provenance.mjs keeps --pre and refuses --post", () => {
  const script = join(
    root,
    "scripts",
    "qualification",
    "release-provenance.mjs",
  );
  const pre = spawnSync(process.execPath, [script, "--pre"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GITHUB_REF: "", GITHUB_SHA: "" },
  });
  // No tag ref: --pre refuses at its first check, but not as a retired mode.
  expect(pre.status).toBe(1);
  expect(pre.stderr).toContain("Not dispatched against a tag");
  const post = spawnSync(process.execPath, [script, "--post"], {
    cwd: root,
    encoding: "utf8",
  });
  expect(post.status).toBe(2);
  expect(post.stderr).toContain("--post was retired");
});

test("the orphaned tarball-route module and its test are gone", async () => {
  for (const path of [
    "scripts/qualification/provenance-tarball-route.mjs",
    "scripts/qualification/provenance-tarball-route.d.mts",
    "test/qcli555-provenance-tarball-route.test.ts",
  ]) {
    expect(await Bun.file(join(root, path)).exists()).toBe(false);
  }
  // No importer remains anywhere in the release scripts.
  for (const path of [
    "scripts/qualification/release-provenance.mjs",
    "scripts/qualification/pair-receipt.mjs",
    "scripts/publish-release.mjs",
    "scripts/promote-release.mjs",
  ]) {
    expect(await read(path)).not.toContain("provenance-tarball-route");
  }
});

test("registryHoldsTarball refuses an empty read and is unreadable on a non-zero exit", async () => {
  // Ported from the deleted qcli555 suite: this function is still live in
  // bundle-integrity, require-live-tarball, promote-release and publish-release.
  const dir = await mkdtemp(join(await realpath(tmpdir()), "otsk623-b2-"));
  try {
    const file = join(dir, "t.tgz");
    await writeFile(file, Buffer.from("tarball-bytes"));
    // Empty stdout: the served integrity is empty, never a match.
    const empty = await registryHoldsTarball("@opum-ai/tasks", "1.0.0", file, {
      execFile: async () => ({ stdout: "\n", stderr: "" }),
    });
    expect(empty.ok).toBe(false);
    expect(empty.actual).toBe("");
    // Non-zero exit: actual is null, not a guessed value.
    const failed = await registryHoldsTarball("@opum-ai/tasks", "1.0.0", file, {
      execFile: async () => {
        throw Object.assign(new Error("npm view failed"), { code: 1 });
      },
    });
    expect(failed.ok).toBe(false);
    expect(failed.actual).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the AC3 tag-peel refusals still exist", async () => {
  const [release, verify, pair, publish] = await Promise.all([
    read(".github/workflows/release.yml"),
    read(".github/workflows/release-verify.yml"),
    read("scripts/qualification/pair-receipt.mjs"),
    read("scripts/publish-release.mjs"),
  ]);
  // release.yml:86 -- tag peel equals the dispatched commit.
  expect(release).toContain('[ "$sha" != "${GITHUB_SHA}" ]');
  // release-verify.yml:107-113 -- the run's head_sha equals the tag peel.
  expect(verify).toContain('--head-sha "$tag_sha"');
  // release-verify.yml:141 -- the proven sha equals the dispatched commit.
  expect(verify).toContain('[ "$PROVEN_SHA" = "$DISPATCHED_SHA" ]');
  // promote-release.mjs -> pair-receipt.mjs:96-99 -- receipt commit == peel.
  expect(pair).toContain(
    "!observed.commit || quest.commit !== observed.commit",
  );
  // publish-release.mjs:255-258 -- qualification run head equals the peel.
  expect(publish).toContain("run.head_sha !== commit");
});

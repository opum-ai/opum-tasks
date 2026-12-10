import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertFileList,
  pack,
  readStub,
  STUB_DIRECTORIES,
  type Stub,
} from "../scripts/pack-first-publication-stubs.mjs";

/**
 * Fleet finding 9: pack() runs a real host `npm pack`, which inherits the
 * environment, and nothing in this file names npm, so a string sweep misses
 * it. Point the child npm at a cache under tmpdir rather than ~/.npm, and put
 * the environment back afterwards.
 */
const npmCache = mkdtempSync(join(tmpdir(), "otsk605-npm-cache-"));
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

/**
 * OTSK-605, from the Opus security review of opum-ai/opum-tasks#28 (F2): the
 * packer must refuse a stub that carries a lifecycle `scripts` hook or a file
 * the reservation does not name, so the hash it prints describes the reviewed
 * bytes and nothing else. The control cases below go RED on purpose; the
 * committed stubs must stay GREEN.
 */

/** Writes one fixture stub root and returns it. */
async function fixtureRoot(
  directory: string,
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opum-tasks-stub-fixture-"));
  await mkdir(join(root, directory), { recursive: true });
  for (const [name, contents] of Object.entries(files))
    await writeFile(join(root, directory, name), contents);
  return root;
}

const PLATFORM_MANIFEST = JSON.stringify({
  name: "@opum-ai/tasks-linux-x64",
  version: "0.0.0",
});

test("the committed stubs pass the reservation checks and pack to exactly their expected files", async () => {
  const destination = await mkdtemp(join(tmpdir(), "opum-tasks-stub-green-"));
  try {
    for (const directory of STUB_DIRECTORIES) {
      const stub = await readStub(directory);
      const packed = await pack(stub, destination);
      expect([...packed.files].sort()).toEqual([...stub.expectedFiles].sort());
      expect(packed.integrity.startsWith("sha512-")).toBe(true);
    }
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}, 180_000);

test("a stub declaring a lifecycle script is refused before anything is packed", async () => {
  const root = await fixtureRoot("tasks-linux-x64", {
    "package.json": JSON.stringify({
      name: "@opum-ai/tasks-linux-x64",
      version: "0.0.0",
      scripts: { postinstall: "echo not-a-stub" },
    }),
    "README.md": "# fixture\n",
  });
  try {
    await expect(
      readStub("tasks-linux-x64", { stubRoot: root }),
    ).rejects.toThrow(/scripts must be absent/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an empty scripts object is refused too: the key itself is the defect", async () => {
  const root = await fixtureRoot("tasks-linux-x64", {
    "package.json": JSON.stringify({
      name: "@opum-ai/tasks-linux-x64",
      version: "0.0.0",
      scripts: {},
    }),
    "README.md": "# fixture\n",
  });
  try {
    await expect(
      readStub("tasks-linux-x64", { stubRoot: root }),
    ).rejects.toThrow(/scripts must be absent/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a stub carrying an extra file is refused when it is packed", async () => {
  const root = await fixtureRoot("tasks-linux-x64", {
    "package.json": PLATFORM_MANIFEST,
    "README.md": "# fixture\n",
    "extra.txt": "must not ship\n",
  });
  const destination = await mkdtemp(join(tmpdir(), "opum-tasks-stub-red-"));
  try {
    const stub = await readStub("tasks-linux-x64", { stubRoot: root });
    await expect(pack(stub, destination)).rejects.toThrow(/expected exactly/);
  } finally {
    await rm(destination, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("the file-list assertion names the file it did not expect", () => {
  const stub: Stub = {
    directory: "tasks-linux-x64",
    path: "/fixture",
    name: "@opum-ai/tasks-linux-x64",
    version: "0.0.0",
    notice: "not released yet",
    expectedFiles: ["README.md", "package.json"],
  };
  expect(() =>
    assertFileList(stub, ["README.md", "package.json", "extra.txt"]),
  ).toThrow(/extra\.txt/);
});

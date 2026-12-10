import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { link, symlink } from "node:fs/promises";
import * as fsNamespace from "node:fs";
import * as fsPromisesNamespace from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  HOST_BINARIES,
  hostBinaryProblems,
  MIN_HOST_BINARY_BYTES,
} from "./preload-symlink-guard";

/**
 * test/preload-symlink-guard.ts (bunfig.toml) is the mechanical half of the
 * 2026-12-10 rule. RED: a link to the host node, the incident's shape. GREEN:
 * in-temp targets (absolute, relative and dangling) and a repository target.
 * Every red also asserts the link was not created, so a preload that failed to
 * install fails the test instead of passing it.
 */
const repository = join(import.meta.dir, "..");
const hostNode = realpathSync(Bun.which("node") ?? process.execPath);

const created: string[] = [];
function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), "symlink-guard-"));
  created.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of created) {
    rmSync(directory, { recursive: true, force: true });
  }
  created.length = 0;
});

test("red: a link to the host node is refused and never created", () => {
  // Precondition, independent of the guard: the node binary is outside both
  // allowed roots, so the guard has a reason to refuse it.
  expect(hostNode.startsWith(`${realpathSync(tmpdir())}${sep}`)).toBe(false);
  expect(hostNode.startsWith(`${realpathSync(repository)}${sep}`)).toBe(false);
  const link = join(temporary(), "node");
  expect(() => symlinkSync(hostNode, link)).toThrow(/outside/);
  expect(existsSync(link)).toBe(false);
});

test("red: the promise API refuses the same target", async () => {
  const link = join(temporary(), "node-async");
  await expect(symlink(hostNode, link)).rejects.toThrow(/outside/);
  expect(existsSync(link)).toBe(false);
});

test("green: in-temp targets still link, absolute and relative", () => {
  const directory = temporary();
  const target = join(directory, "target.txt");
  writeFileSync(target, "x");
  const absolute = join(directory, "absolute");
  symlinkSync(target, absolute);
  expect(lstatSync(absolute).isSymbolicLink()).toBe(true);
  const relative = join(directory, "relative");
  symlinkSync("target.txt", relative);
  expect(lstatSync(relative).isSymbolicLink()).toBe(true);
});

test("green: a dangling target inside the temp tree still links", () => {
  // mkdtemp's unresolved spelling is the macOS /var -> /private/var case.
  const directory = temporary();
  const link = join(directory, "dangling.json");
  symlinkSync(join(directory, "not-created.json"), link);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
});

test("green: a target inside this repository still links", () => {
  const link = join(temporary(), "package.json");
  symlinkSync(join(repository, "package.json"), link);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
});

test(
  "red: a hard link to the host node is refused and never created",
  async () => {
    const hard = join(temporary(), "node-hard");
    expect(() => linkSync(hostNode, hard)).toThrow(/outside/);
    expect(existsSync(hard)).toBe(false);
    const asyncHard = join(temporary(), "node-hard-async");
    await expect(link(hostNode, asyncHard)).rejects.toThrow(/outside/);
    expect(existsSync(asyncHard)).toBe(false);
  },
);

test("green: an in-temp hard link still links", () => {
  const directory = temporary();
  const target = join(directory, "target.txt");
  writeFileSync(target, "x");
  const hard = join(directory, "hard");
  linkSync(target, hard);
  expect(lstatSync(hard).ino).toBe(lstatSync(target).ino);
});

test("red: a host binary under 4 KiB is refused by name", () => {
  const stub = join(temporary(), "node");
  writeFileSync(stub, "#!/bin/sh\nexit 0\n");
  const digest = createHash("sha256")
    .update("#!/bin/sh\nexit 0\n")
    .digest("hex");
  const problems = hostBinaryProblems([
    { label: "the host node binary", file: stub, digest },
  ]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(stub);
  expect(problems[0]).toContain(String(MIN_HOST_BINARY_BYTES));
});

test("red: a host binary rewritten during a test is refused by name", () => {
  const copy = join(temporary(), "bun");
  writeFileSync(copy, "original bytes");
  const digest = createHash("sha256").update("original bytes").digest("hex");
  writeFileSync(copy, "replacement bytes");
  const problems = hostBinaryProblems([
    { label: "the bun running this suite", file: copy, digest },
  ]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(copy);
  expect(problems[0]).toContain("host toolchain");
});

test(
  "red: the patch is visible through every import style the fixtures use",
  async () => {
    const directory = temporary();
    // Named imports of node:fs and node:fs/promises cover every other case in
    // this file. These are the namespace styles, which Bun could bind without
    // seeing the patched exports -- if it does, this test fails loudly rather
    // than leaving the guard silently uninstalled.
    expect(() =>
      fsNamespace.symlinkSync(hostNode, join(directory, "ns-symlink")),
    ).toThrow(/outside/);
    expect(() =>
      fsNamespace.linkSync(hostNode, join(directory, "ns-link")),
    ).toThrow(/outside/);
    await expect(
      fsPromisesNamespace.symlink(hostNode, join(directory, "ns-asymlink")),
    ).rejects.toThrow(/outside/);
    await expect(
      fsPromisesNamespace.link(hostNode, join(directory, "ns-alink")),
    ).rejects.toThrow(/outside/);
    expect(existsSync(join(directory, "ns-symlink"))).toBe(false);
    expect(existsSync(join(directory, "ns-link"))).toBe(false);
  },
);

test("green: the preload recorded the node and bun this run depends on", () => {
  expect(HOST_BINARIES).toHaveLength(2);
  expect(HOST_BINARIES.map((entry) => entry.file)).toContain(hostNode);
  expect(hostBinaryProblems(HOST_BINARIES)).toEqual([]);
});

import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlink as symlinkCallback,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { link, symlink } from "node:fs/promises";
import * as fsNamespace from "node:fs";
import * as fsPromisesNamespace from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  collectHostBinaries,
  containedIn,
  hostBinaryBaseline,
  hostBinaryPerTestProblems,
  hostBinaryProblems,
  LINK_GUARD_MARKER,
  linkRefusal,
  MIN_HOST_BINARY_BYTES,
  movedFrom,
  realOrResolved,
  resolvedTarget,
  sha256OfFile,
} from "./host-binary-guard";

/**
 * test/preload-symlink-guard.ts (bunfig.toml) is the mechanical half of the
 * 2026-12-10 rule. RED: a link to the host node, the incident's shape. GREEN:
 * in-temp targets (absolute, relative and dangling) and a repository target.
 * Every red also asserts the link was not created, so a preload that failed to
 * install fails the test instead of passing it.
 *
 * This file NEVER imports the preload. It cannot: a direct import would run
 * the preload's own patch, so the "the preload is installed" assertion below
 * would pass with bunfig's entry missing. The data it checks lives in
 * test/host-binary-guard.ts, which installs nothing, and the proof that the
 * preload ran is the marker it sets plus a probe run with no preload at all.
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

test("green: bunfig installs the guard preload, and this run loaded it", () => {
  // The marker is set by the preload itself. This file does not import it, so
  // it is evidence the preload ran rather than evidence this file can run.
  expect(
    (globalThis as unknown as Record<symbol, unknown>)[LINK_GUARD_MARKER],
  ).toBe(true);
  const config = readFileSync(join(repository, "bunfig.toml"), "utf8");
  expect(config).toContain('"./test/preload-symlink-guard.ts"');
});

test.skipIf(process.platform === "win32")(
  "red: without the preload the probe fails, so the guard is load-bearing",
  () => {
    const directory = realpathSync(
      mkdtempSync(join(tmpdir(), "link-guard-probe-")),
    );
    try {
      // Its own config, with no preload: bun loads the nearest bunfig.toml to
      // the cwd, so nothing here installs the guard.
      writeFileSync(join(directory, "bunfig.toml"), "[test]\n", {
        flag: "wx",
      });
      writeFileSync(
        join(directory, "probe.test.ts"),
        [
          'import { expect, test } from "bun:test";',
          'import { mkdtempSync, symlinkSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          'test("guard", () => {',
          '  const dir = mkdtempSync(join(tmpdir(), "probe-"));',
          "  expect(() =>",
          '    symlinkSync(process.env.PROBE_HOST_NODE as string, join(dir, "node")),',
          "  ).toThrow(/outside/);",
          "});",
          "",
        ].join("\n"),
        { flag: "wx" },
      );
      const result = Bun.spawnSync(
        [process.execPath, "test", "./probe.test.ts"],
        {
          cwd: directory,
          env: { ...process.env, PROBE_HOST_NODE: hostNode },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(
        result.exitCode,
        String(result.stderr ?? result.stdout ?? ""),
      ).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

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

test("red: the callback symlink refuses through its callback", async () => {
  const directory = temporary();
  const link = join(directory, "node-callback");
  const error = await new Promise<Error | null>((settle) => {
    symlinkCallback(hostNode, link, (caught) => settle(caught));
  });
  expect(error).toBeInstanceOf(Error);
  expect(error?.message).toMatch(/outside/);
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

test("green: the callback symlink takes the optional type argument", async () => {
  const directory = temporary();
  const target = join(directory, "target.txt");
  writeFileSync(target, "x");
  const link = join(directory, "callback-ok");
  const error = await new Promise<Error | null | undefined>((settle) => {
    symlinkCallback(target, link, "file", (caught) => settle(caught));
  });
  // Node reports success with no argument at all.
  expect(error ?? null).toBeNull();
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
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

test("red: a hard link to the host node is refused and never created", async () => {
  const hard = join(temporary(), "node-hard");
  expect(() => linkSync(hostNode, hard)).toThrow(/outside/);
  expect(existsSync(hard)).toBe(false);
  const asyncHard = join(temporary(), "node-hard-async");
  await expect(link(hostNode, asyncHard)).rejects.toThrow(/outside/);
  expect(existsSync(asyncHard)).toBe(false);
});

test("green: an in-temp hard link still links", () => {
  const directory = temporary();
  const target = join(directory, "target.txt");
  writeFileSync(target, "x");
  const hard = join(directory, "hard");
  linkSync(target, hard);
  expect(lstatSync(hard).ino).toBe(lstatSync(target).ino);
});

test("red: a relative SYMLINK target is relative to the link, a HARD link's to the cwd", () => {
  // Same text, same link path, two styles: the symlink resolves inside the
  // temp tree and is allowed; the hard link resolves against process.cwd()
  // (this repository) and lands outside both roots, so it is refused. Sharing
  // one resolution between the styles would pass either one by accident.
  const directory = temporary();
  const nested = join(directory, "a", "b");
  mkdirSync(nested, { recursive: true });
  const link = join(nested, "host");
  const temporaryRoot = realpathSync(tmpdir());
  expect(
    linkRefusal("../../../host", link, "symlink", temporaryRoot, repository),
  ).toBeNull();
  expect(
    linkRefusal("../../../host", link, "hardlink", temporaryRoot, repository),
  ).toContain("outside");
});

test("red: a host binary under 4 KiB is refused by name", () => {
  const stub = join(temporary(), "node");
  writeFileSync(stub, "#!/bin/sh\nexit 0\n");
  const digest = createHash("sha256")
    .update("#!/bin/sh\nexit 0\n")
    .digest("hex");
  const problems = hostBinaryProblems([
    { label: "the bun running this suite", file: stub, link: stub, digest },
  ]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(stub);
  expect(problems[0]).toContain(String(MIN_HOST_BINARY_BYTES));
});

test("red: a host binary rewritten during a test is refused by name", () => {
  const copy = join(temporary(), "bun-copy");
  const originalBytes = "x".repeat(MIN_HOST_BINARY_BYTES + 1);
  writeFileSync(copy, originalBytes);
  const digest = createHash("sha256").update(originalBytes).digest("hex");
  writeFileSync(copy, "y".repeat(originalBytes.length));
  const problems = hostBinaryProblems([
    { label: "the bun running this suite", file: copy, link: copy, digest },
  ]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(copy);
  expect(problems[0]).toContain("host toolchain");
});

test("red: the moved filter notices an mtime-only and an inode-only change", () => {
  const copy = join(temporary(), "moved-copy");
  writeFileSync(copy, "x".repeat(MIN_HOST_BINARY_BYTES + 1));
  const entry = hostBinaryBaseline({
    label: "a copy",
    file: copy,
    link: copy,
    digest: sha256OfFile(copy),
  });
  const stat = statSync(copy);
  expect(movedFrom(entry, { ...stat }, { ...stat })).toBe(false);
  // mtime alone, with every other field identical.
  expect(movedFrom(entry, { ...stat, mtimeMs: stat.mtimeMs + 1 }, stat)).toBe(
    true,
  );
  // inode alone (a replace whose bytes and times were restored).
  expect(movedFrom(entry, { ...stat, ino: stat.ino + 1 }, stat)).toBe(true);
  // the unresolved PATH link moved, while the resolved file did not.
  expect(movedFrom(entry, stat, { ...stat, ino: stat.ino + 1 })).toBe(true);
});

test("green: the preload gives child npm an isolated cache and disables the notifier", () => {
  // Finding 9's regression control. This file never imports the preload, so a
  // missing bunfig entry fails here rather than passing on a direct import.
  // NB3: the cache must be CONTAINED IN tmpdir, not merely present — an
  // inherited ~/.npm from the developer's shell satisfies truthiness while
  // defeating the rule, which is why the preload now sets it unconditionally.
  const cache = process.env.npm_config_cache;
  expect(cache).toBeTruthy();
  expect(
    containedIn(realpathSync(tmpdir()), realpathSync(cache as string)),
  ).toBe(true);
  expect(process.env.npm_config_update_notifier).toBe("false");
});

/**
 * The preload's afterEach hook, matched over source text with `//` comments
 * stripped FIRST: a commented-out call satisfies a raw substring check while
 * doing nothing (OTSK-639, NB5 from the round-3 review).
 */
function preloadHookChecksPerTest(source: string): boolean {
  const start = source.indexOf("afterEach(");
  if (start === -1) return false;
  const end = source.indexOf("\n});", start);
  if (end === -1) return false;
  const hook = source.slice(start, end).replace(/\/\/[^\n]*/g, "");
  return (
    hook.includes("hostBinaryPerTestProblems(baseline)") &&
    hook.includes("throw new Error(problems.join")
  );
}

test("green: the preload removes the npm cache directory it creates", () => {
  // OTSK-639: the mkdtemp directory must not outlive the process. A child run
  // records the path the preload set and exits; the parent then observes that
  // exact directory gone, so the run leaves no opum-tasks-npm-cache-* behind.
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "preload-cache-probe-")),
  );
  try {
    writeFileSync(
      join(directory, "bunfig.toml"),
      `[test]\npreload = ["${join(import.meta.dir, "preload-symlink-guard.ts")}"]\n`,
      { flag: "wx" },
    );
    writeFileSync(
      join(directory, "probe.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        'import { writeFileSync } from "node:fs";',
        'test("records the cache directory", () => {',
        "  const cache = process.env.npm_config_cache as string;",
        '  expect(cache).toContain("opum-tasks-npm-cache-");',
        "  writeFileSync(process.env.PROBE_OUT as string, cache);",
        "});",
        "",
      ].join("\n"),
      { flag: "wx" },
    );
    const out = join(directory, "cache-path.txt");
    const result = Bun.spawnSync(
      [process.execPath, "test", "./probe.test.ts"],
      {
        cwd: directory,
        env: { ...process.env, PROBE_OUT: out },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode, String(result.stderr ?? result.stdout ?? "")).toBe(
      0,
    );
    const cachePath = readFileSync(out, "utf8");
    expect(cachePath).toContain("opum-tasks-npm-cache-");
    expect(existsSync(cachePath)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("green: the preload re-checks the host binaries after every test", () => {
  // NB5: the afterEach hook is what turns the load-time baseline into a
  // per-test refusal. Importing the preload here would install the patch under
  // test, so this asserts on its source: an `afterEach` whose body calls
  // hostBinaryPerTestProblems(baseline) and throws on any problem.
  const source = readFileSync(
    join(import.meta.dir, "preload-symlink-guard.ts"),
    "utf8",
  );
  expect(preloadHookChecksPerTest(source)).toBe(true);
});

test("red: a commented-out per-test check no longer satisfies the source assertion", () => {
  // NB5's red: the same source with the call commented out must fail, so the
  // assertion cannot be satisfied by a hook that checks nothing.
  const source = readFileSync(
    join(import.meta.dir, "preload-symlink-guard.ts"),
    "utf8",
  );
  const commented = source.replace(
    "  const problems = hostBinaryPerTestProblems(baseline);",
    "  // const problems = hostBinaryPerTestProblems(baseline);",
  );
  expect(commented).not.toBe(source);
  expect(preloadHookChecksPerTest(commented)).toBe(false);
});

test("red: a swapped PATH symlink cannot pass on the resolved file alone", () => {
  const directory = realpathSync(temporary());
  const real = join(directory, "host-binary");
  const stub = join(directory, "stub");
  writeFileSync(real, "x".repeat(MIN_HOST_BINARY_BYTES + 1));
  // The incident's 27-byte exit-0 shape.
  writeFileSync(stub, "#!/bin/sh\nexit 0\n");
  const link = join(directory, "node");
  symlinkSync(real, link);
  const entry = hostBinaryBaseline({
    label: "a host binary",
    file: realpathSync(real),
    link,
    digest: sha256OfFile(realpathSync(real)),
  });
  expect(hostBinaryPerTestProblems([entry])).toEqual([]);
  // Swap the LINK to the stub. The recorded real file is untouched, so a check
  // that re-hashed only entry.file would pass while every later spawn ran the
  // stub; the combined check resolves the link instead.
  rmSync(link);
  symlinkSync(stub, link);
  const problems = hostBinaryPerTestProblems([entry]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(realpathSync(stub));
  expect(problems[0]).toContain("replaced the host toolchain");
});

test("red: a relative symlink target resolves through a symlinked directory", () => {
  const directory = realpathSync(temporary());
  const realDirectory = join(directory, "elsewhere", "real");
  const sub = join(directory, "sub");
  mkdirSync(realDirectory, { recursive: true });
  mkdirSync(sub, { recursive: true });
  const linkedDirectory = join(sub, "sym");
  symlinkSync(realDirectory, linkedDirectory);
  const link = join(linkedDirectory, "link");
  // The kernel resolves the link's directory physically, so `../x` is
  // <dir>/elsewhere/x. A lexical resolve cancels `sym` and names <dir>/sub/x.
  expect(resolvedTarget("../x", link, "symlink")).toBe(
    realOrResolved(join(directory, "elsewhere", "x")),
  );
  expect(resolvedTarget("../x", link, "symlink")).not.toBe(
    resolve(linkedDirectory, "../x"),
  );
});

test.skipIf(process.platform === "win32")(
  "red: an INTERIOR .. in a symlink target resolves the way the kernel does",
  () => {
    // This red is POSIX semantics. win32 resolves junctions differently, and
    // resolveLikeKernel's win32 branch deliberately returns realOrResolved, so
    // the assertion does not describe that platform; symlinkSync may also need
    // privileges there. The 1.0.0 tag runs this suite on the win32
    // immutable-candidates legs, and a red there could block the paired
    // release, so this ONE test skips on win32. It is not skipped everywhere:
    // ubuntu source-gates runs it on every PR (and darwin runs it here).
    // OTSK-639, NB4: the test above covers a LEADING ../x target. Here the `..`
    // sits inside the path, and the kernel's own answer is MEASURED rather than
    // assumed: every candidate is a real file with distinct content, and the
    // path is opened through the symlinks. Measured on darwin, 2026-12-11, with
    // `a` and `s` symlinks to `real`:
    //   open("<base>/a/../b")     -> "<dir>/b"    (the symlink is followed first)
    //   realpath("<base>/a/../b") -> "<base>/b"   (lexical: realpath is NOT the
    //                                              kernel for an interior `..`)
    // The same holds for s/x/../b. A lexical resolve names "<base>/b" for both,
    // so an implementation that normalizes the target fails the kernel assertion
    // below on EVERY platform -- which is why this test carries no platform skip.
    const directory = realpathSync(temporary());
    const real = join(directory, "real");
    const base = join(directory, "base");
    mkdirSync(join(real, "x"), { recursive: true });
    mkdirSync(base, { recursive: true });
    symlinkSync(real, join(base, "a"));
    symlinkSync(real, join(base, "s"));
    writeFileSync(join(directory, "b"), "kernel-parent");
    writeFileSync(join(real, "b"), "kernel-target-parent");
    writeFileSync(join(base, "b"), "lexical-sibling");
    const kernelAnswer = (target: string): string => {
      // Never join(): join normalizes and would open the lexical path instead.
      const content = readFileSync(`${base}/${target}`, "utf8");
      if (content === "kernel-parent") return join(directory, "b");
      if (content === "kernel-target-parent") return join(real, "b");
      return join(base, "b");
    };
    for (const target of ["a/../b", "s/x/../b"]) {
      expect(
        resolvedTarget(target, join(base, "link"), "symlink"),
        `the kernel reads ${base}/${target} as ${kernelAnswer(target)}`,
      ).toBe(realOrResolved(kernelAnswer(target)));
    }
    // The red proper: the lexical answer names a DIFFERENT file for both
    // targets, so the old normalize-the-target resolve() fails the loop above.
    for (const target of ["a/../b", "s/x/../b"]) {
      expect(
        resolvedTarget(target, join(base, "link"), "symlink"),
        `a lexical resolve names ${resolve(base, target)} for ${target}`,
      ).not.toBe(resolve(base, target));
    }
  },
);

test("green: the guard hashes the node and bun this run depends on", () => {
  const entries = collectHostBinaries();
  expect(entries.map((entry) => entry.file)).toContain(hostNode);
  expect(hostBinaryProblems(entries)).toEqual([]);
});

test("red: a non-win32 host with no node on PATH is refused, not noticed", () => {
  // opum-doc's review of f024dcc (carried into OTSK-639): opum-core throws on
  // non-win32, while this guard only noticed, on every platform. A host that
  // lost node is the incident's own damage, so the run must not certify it.
  expect(() =>
    collectHostBinaries({
      which: () => null,
      execPath: "/nonexistent/bun",
      platform: "darwin",
      notice: () => {},
    }),
  ).toThrow(/no node on PATH/);
});

test("green: on win32 a missing node is a notice, and the bun is still recorded", () => {
  // The Windows tag legs install bun but no node; a preload that fails to load
  // there blocks the release, so win32 keeps the notice.
  const notices: string[] = [];
  const entries = collectHostBinaries({
    which: () => null,
    execPath: "/nonexistent/bun",
    platform: "win32",
    notice: (message) => notices.push(message),
  });
  expect(entries).toEqual([]);
  expect(notices.length).toBeGreaterThanOrEqual(2);
});

test("red: the patch is visible through every import style the fixtures use", async () => {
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
});

import { expect, test } from "bun:test";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { load } from "js-yaml";
import {
  buildInputMarker,
  CARRY_BUILD_DIGEST_OPTION,
  INPUT_FILES,
  MARKER_PREFIX,
  markerForBuild,
  programProblem,
  readProgramMarker,
  workingTreeDrift,
} from "../scripts/build-input-digest.mjs";

const execFile = promisify(execFileCallback);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PACKAGE_JSON = {
  name: "@opum-ai/tasks",
  version: "9.9.9",
  description: "fixture",
  packageManager: "bun@1.4.2",
  scripts: { test: "true" },
  dependencies: { zod: "4.4.3" },
  taskPlatformPackages: { stale: "values" },
};

async function git(
  directory: string,
  args: readonly string[],
): Promise<string> {
  const { stdout } = await execFile("git", [...args], { cwd: directory });
  return stdout;
}

async function commitAll(directory: string, message: string): Promise<string> {
  await git(directory, ["add", "-A"]);
  await git(directory, ["commit", "-qm", message]);
  return (await git(directory, ["rev-parse", "HEAD"])).trim();
}

async function makeRepo(
  options: { packageJson?: Record<string, unknown> } = {},
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "build-digest-repo-"));
  await git(directory, ["init", "-q"]);
  await git(directory, ["config", "user.email", "t@example.com"]);
  await git(directory, ["config", "user.name", "t"]);
  await mkdir(join(directory, "src", "cli"), { recursive: true });
  await writeFile(
    join(directory, "src", "cli", "main.ts"),
    "// entry\n// second line\n",
  );
  for (const path of INPUT_FILES) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), "// input\n");
  }
  await writeFile(
    join(directory, "package.json"),
    `${JSON.stringify(options.packageJson ?? PACKAGE_JSON, null, 2)}\n`,
  );
  await commitAll(directory, "fixture");
  return directory;
}

test("every package.json key except taskPlatformPackages changes the digest", async () => {
  const repo = await makeRepo();
  try {
    const base = buildInputMarker({ directory: repo, commit: "HEAD" });
    for (const key of Object.keys(PACKAGE_JSON)) {
      if (key === "taskPlatformPackages") continue;
      const value = (PACKAGE_JSON as Record<string, unknown>)[key];
      let changed: unknown;
      if (key === "packageManager") changed = "bun@9.9.9";
      else if (typeof value === "string") changed = `${value}-changed`;
      else if (Array.isArray(value)) changed = [...value, "changed"];
      else if (value && typeof value === "object")
        changed = { ...(value as Record<string, unknown>), changed: true };
      else changed = `${String(value)}-changed`;
      await writeFile(
        join(repo, "package.json"),
        `${JSON.stringify({ ...PACKAGE_JSON, [key]: changed }, null, 2)}\n`,
      );
      const commit = await commitAll(repo, `changed ${key}`);
      expect(buildInputMarker({ directory: repo, commit }), key).not.toBe(base);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 60_000);

test("every named input file and any file under src changes the digest", async () => {
  const repo = await makeRepo();
  try {
    const literalInputs = [
      "bun.lock",
      "bunfig.toml",
      "scripts/build-input-digest.mjs",
      "scripts/build-platform-packages.mjs",
      "scripts/derive-build-version.ts",
      "tsconfig.json",
    ];
    expect([...literalInputs].sort()).toEqual([...INPUT_FILES].sort());
    let previousMarker = buildInputMarker({
      directory: repo,
      commit: "HEAD",
    });
    for (const path of literalInputs) {
      const full = join(repo, path);
      const previous = await readFile(full, "utf8");
      await writeFile(full, `${previous}// changed ${path}\n`);
      const commit = await commitAll(repo, `changed ${path}`);
      const marker = buildInputMarker({ directory: repo, commit });
      expect(marker, path).not.toBe(previousMarker);
      previousMarker = marker;
    }
    await writeFile(join(repo, "src", "cli", "main.ts"), "// entry changed\n");
    let commit = await commitAll(repo, "changed src file");
    let marker = buildInputMarker({ directory: repo, commit });
    expect(marker).not.toBe(previousMarker);
    previousMarker = marker;
    await writeFile(join(repo, "src", "added.ts"), "// added\n");
    commit = await commitAll(repo, "added src file");
    marker = buildInputMarker({ directory: repo, commit });
    expect(marker).not.toBe(previousMarker);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 60_000);

test("another Bun version changes the digest", async () => {
  const repo = await makeRepo();
  try {
    const pin = buildInputMarker({ directory: repo, commit: "HEAD" });
    const other = buildInputMarker({
      directory: repo,
      commit: "HEAD",
      bunVersion: "1.2.3-other",
    });
    expect(other).not.toBe(pin);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 60_000);

test("a CRLF checkout of the same commit gives no drift and the same digest", async () => {
  const repo = await makeRepo();
  const clone = join(
    tmpdir(),
    `build-digest-crlf-${process.pid}-${Date.now()}`,
  );
  try {
    const commit = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const expected = buildInputMarker({ directory: repo, commit });
    await execFile("git", [
      "-c",
      "core.autocrlf=true",
      "clone",
      "-q",
      repo,
      clone,
    ]);
    await git(clone, ["config", "core.autocrlf", "true"]);
    const main = await readFile(join(clone, "src", "cli", "main.ts"), "utf8");
    expect(main).toContain("\r\n");
    expect(workingTreeDrift({ directory: clone })).toEqual([]);
    expect(buildInputMarker({ directory: clone, commit })).toBe(expected);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(clone, { recursive: true, force: true });
  }
}, 60_000);

test("an edited, untracked or ignored file under src is drift", async () => {
  const repo = await makeRepo();
  try {
    await writeFile(join(repo, ".gitignore"), "src/ignored.ts\n");
    await commitAll(repo, "gitignore");
    expect(workingTreeDrift({ directory: repo })).toEqual([]);
    await writeFile(join(repo, "src", "cli", "main.ts"), "// edited\n");
    expect(workingTreeDrift({ directory: repo })).toContain("src/cli/main.ts");
    await git(repo, ["checkout", "--", "src/cli/main.ts"]);
    await writeFile(join(repo, "src", "untracked.ts"), "// untracked\n");
    expect(workingTreeDrift({ directory: repo })).toContain("src/untracked.ts");
    await rm(join(repo, "src", "untracked.ts"));
    await writeFile(join(repo, "src", "ignored.ts"), "// ignored\n");
    expect(workingTreeDrift({ directory: repo })).toContain("src/ignored.ts");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 60_000);

test("the build digest needs --carry-build-digest together with QUEST_RELEASE_BUILD=1", async () => {
  const repo = await makeRepo();
  try {
    const expected = buildInputMarker({ directory: repo, commit: "HEAD" });
    // Both signals: the marker is computed.
    expect(
      markerForBuild({
        directory: repo,
        bunVersion: "1.4.2",
        carryBuildDigest: true,
        releaseBuild: true,
      }),
    ).toBe(expected);
    // The option without the release variable is an error.
    expect(() =>
      markerForBuild({
        directory: repo,
        bunVersion: "1.4.2",
        carryBuildDigest: true,
        releaseBuild: false,
      }),
    ).toThrow(/--carry-build-digest.*QUEST_RELEASE_BUILD=1/);
    // The release variable without the option carries no marker, and says so.
    const warnings: string[] = [];
    expect(
      markerForBuild({
        directory: repo,
        bunVersion: "1.4.2",
        carryBuildDigest: false,
        releaseBuild: true,
        warn: (message: string) => warnings.push(message),
      }),
    ).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("reports no build digest");
    expect(warnings[0]).toContain("cannot be packed");
    // QUEST_BUN_TARGETS_DIR (a foreign runtime) cannot carry the digest either.
    expect(() =>
      markerForBuild({
        directory: repo,
        bunVersion: "1.4.2",
        carryBuildDigest: true,
        releaseBuild: true,
        foreignRuntime: true,
      }),
    ).toThrow(/--carry-build-digest.*QUEST_BUN_TARGETS_DIR/);
    const foreignWarnings: string[] = [];
    expect(
      markerForBuild({
        directory: repo,
        bunVersion: "1.4.2",
        carryBuildDigest: false,
        releaseBuild: false,
        foreignRuntime: true,
        warn: (message: string) => foreignWarnings.push(message),
      }),
    ).toBeNull();
    expect(foreignWarnings[0]).toContain("QUEST_BUN_TARGETS_DIR");
    expect(foreignWarnings[0]).toContain("cannot be packed");
    // A compiler named by npm_execpath that is not the running Bun cannot
    // carry the digest: the digest records the running Bun's version.
    expect(() =>
      markerForBuild({
        directory: repo,
        bunVersion: "1.4.2",
        carryBuildDigest: true,
        releaseBuild: true,
        foreignCompiler: true,
      }),
    ).toThrow(
      /--carry-build-digest.*npm_execpath.*another program.*running Bun/,
    );

    await writeFile(join(repo, "src", "cli", "main.ts"), "// dirty\n");
    expect(() =>
      markerForBuild({
        directory: repo,
        bunVersion: "1.4.2",
        carryBuildDigest: true,
        releaseBuild: true,
      }),
    ).toThrow(
      /refusing a release build: the working tree differs from HEAD in src\/cli\/main\.ts/,
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 60_000);

test("a marker is read from 8-bit and from UTF-16 bytes", () => {
  const marker = `${MARKER_PREFIX}${"a".repeat(64)}`;
  const eight = Buffer.from(`prefix ${marker} suffix`, "latin1");
  expect(readProgramMarker(eight)).toEqual({ marker, problem: null });
  const sixteen = Buffer.from(`prefix ${marker} suffix`, "utf16le");
  expect(readProgramMarker(sixteen)).toEqual({ marker, problem: null });
});

test("a bare or quoted prefix reports no build digest", () => {
  for (const suffix of ["", '"', "'"]) {
    const bytes = Buffer.from(`prefix ${MARKER_PREFIX}${suffix}`, "latin1");
    expect(readProgramMarker(bytes), JSON.stringify(suffix)).toEqual({
      marker: null,
      problem: "reports no build digest",
    });
  }
  const sixteen = Buffer.from(`prefix ${MARKER_PREFIX}`, "utf16le");
  expect(readProgramMarker(sixteen)).toEqual({
    marker: null,
    problem: "reports no build digest",
  });
});

test("a documentation mention of the prefix beside one marker is ignored", () => {
  const marker = `${MARKER_PREFIX}${"a".repeat(64)}`;
  const mentions = [
    `help names ${MARKER_PREFIX} followed by 64 hex digits`,
    `help names (${MARKER_PREFIX}\` followed by 64 hex digits)`,
    `guide names \`${MARKER_PREFIX}\` followed by 64 hex digits`,
    `guide names \`${MARKER_PREFIX}\\\` followed by 64 hex digits`,
  ];
  for (const mention of mentions) {
    const bytes = Buffer.from(`${mention}\n${marker}\n`, "latin1");
    expect(readProgramMarker(bytes), mention).toEqual({
      marker,
      problem: null,
    });
    expect(programProblem({ bytes, expected: marker }), mention).toBeNull();
  }
  const sixteen = Buffer.from(
    `help names (${MARKER_PREFIX}\` followed by 64 hex digits)\n${marker}\n`,
    "utf16le",
  );
  expect(readProgramMarker(sixteen)).toEqual({ marker, problem: null });
});

test("two markers are refused, also one of each encoding", () => {
  const first = `${MARKER_PREFIX}${"a".repeat(64)}`;
  const second = `${MARKER_PREFIX}${"b".repeat(64)}`;
  for (const bytes of [
    Buffer.from(`${first} ${second}`, "latin1"),
    Buffer.from(`${first} ${first}`, "latin1"),
    Buffer.from(`${first} ${second}`, "utf16le"),
    Buffer.from(`${first} ${first}`, "utf16le"),
  ]) {
    expect(readProgramMarker(bytes).problem).toContain(
      "carries 2 build digests",
    );
    expect(programProblem({ bytes, expected: first })).toContain(
      "carries 2 build digests",
    );
  }
  const mixed = Buffer.concat([
    Buffer.from(`${first} `, "latin1"),
    Buffer.from(second, "utf16le"),
  ]);
  expect(readProgramMarker(mixed).problem).toContain("carries 2 build digests");
  expect(programProblem({ bytes: mixed, expected: first })).toContain(
    "carries 2 build digests",
  );
});

test("a cut or split marker is refused", () => {
  const valid = `${MARKER_PREFIX}${"c".repeat(64)}`;
  const cut = Buffer.from(`prefix ${MARKER_PREFIX}${"a".repeat(32)}`, "latin1");
  expect(readProgramMarker(cut).problem).toBe(
    "carries a malformed build digest",
  );
  expect(programProblem({ bytes: cut, expected: valid })).toBe(
    "carries a malformed build digest",
  );
  const split = Buffer.from(
    `prefix ${MARKER_PREFIX}${"a".repeat(32)}\n${"b".repeat(32)}\n`,
    "latin1",
  );
  expect(readProgramMarker(split).problem).toBe(
    "carries a malformed build digest",
  );
  expect(programProblem({ bytes: split, expected: valid })).toBe(
    "carries a malformed build digest",
  );
  const cutSixteen = Buffer.from(
    `prefix ${MARKER_PREFIX}${"a".repeat(32)}`,
    "utf16le",
  );
  expect(readProgramMarker(cutSixteen).problem).toBe(
    "carries a malformed build digest",
  );
});

test("a marker without 64 hex characters is refused", () => {
  const valid = `${MARKER_PREFIX}${"c".repeat(64)}`;
  const short = Buffer.from(`prefix ${MARKER_PREFIX}abc\n`, "latin1");
  expect(readProgramMarker(short).problem).toContain("malformed build digest");
  expect(programProblem({ bytes: short, expected: valid })).toContain(
    "malformed build digest",
  );
  const nonHex = Buffer.from(
    `prefix ${MARKER_PREFIX}${"g".repeat(64)}\n`,
    "latin1",
  );
  expect(readProgramMarker(nonHex).problem).toContain("malformed build digest");
  expect(programProblem({ bytes: nonHex, expected: valid })).toContain(
    "malformed build digest",
  );
  const shortSixteen = Buffer.from(`prefix ${MARKER_PREFIX}abc\n`, "utf16le");
  expect(readProgramMarker(shortSixteen)).toEqual({
    marker: null,
    problem: "carries a malformed build digest",
  });
});

test("a malformed marker beside a good one is refused", () => {
  const good = `${MARKER_PREFIX}${"a".repeat(64)}`;
  for (const damaged of [
    `prefix ${MARKER_PREFIX}abc\n`,
    `${MARKER_PREFIX}${"c".repeat(32)}\n`,
    `${MARKER_PREFIX}${"g".repeat(64)}\n`,
  ]) {
    for (const bytes of [
      Buffer.from(`${good}\n${damaged}`, "latin1"),
      Buffer.from(`${damaged}\n${good}`, "latin1"),
    ]) {
      expect(readProgramMarker(bytes), damaged).toEqual({
        marker: null,
        problem: "carries a malformed build digest",
      });
      expect(programProblem({ bytes, expected: good }), damaged).toBe(
        "carries a malformed build digest",
      );
    }
  }
  const mixed = Buffer.concat([
    Buffer.from(`${good}\n`, "latin1"),
    Buffer.from(`${MARKER_PREFIX}abc\n`, "utf16le"),
  ]);
  expect(readProgramMarker(mixed)).toEqual({
    marker: null,
    problem: "carries a malformed build digest",
  });
  const sixteen = Buffer.from(`${good}\n${MARKER_PREFIX}abc\n`, "utf16le");
  expect(readProgramMarker(sixteen)).toEqual({
    marker: null,
    problem: "carries a malformed build digest",
  });
});

test("prefix followed by abc beside a good marker is refused", () => {
  const good = `${MARKER_PREFIX}${"a".repeat(64)}`;
  const bytes = Buffer.from(`${good}\n${MARKER_PREFIX}abc\n`, "latin1");
  expect(readProgramMarker(bytes)).toEqual({
    marker: null,
    problem: "carries a malformed build digest",
  });
  expect(programProblem({ bytes, expected: good })).toBe(
    "carries a malformed build digest",
  );
});

test("a program that prints another marker than it carries is refused", () => {
  const carried = `${MARKER_PREFIX}${"a".repeat(64)}`;
  const printed = `${MARKER_PREFIX}${"b".repeat(64)}`;
  const bytes = Buffer.from(`binary\n${carried}\n`, "latin1");
  expect(programProblem({ bytes, expected: carried, printed })).toContain(
    `prints ${printed} but carries ${carried}`,
  );
  expect(
    programProblem({ bytes, expected: carried, printed: carried }),
  ).toBeNull();
});

test("an input that is a symbolic link is refused", async () => {
  const repo = await makeRepo();
  try {
    const target = join(repo, "tsconfig.json");
    await rm(target);
    await symlink("package.json", target);
    const commit = await commitAll(repo, "symlink input");
    expect(() => buildInputMarker({ directory: repo, commit })).toThrow(
      /a build input is not a regular file/,
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 60_000);

test("no source file imports from outside src", async () => {
  const srcRoot = join(repoRoot, "src");
  const files: string[] = [];
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
        files.push(full);
    }
  }
  await walk(srcRoot);
  expect(files.length).toBeGreaterThan(0);
  const outside: string[] = [];
  for (const file of files) {
    const source = (await readFile(file, "utf8")).replace(/^#!.*\n/, "\n");
    const loader = file.endsWith(".tsx") ? "tsx" : "ts";
    const imports = new Bun.Transpiler({ loader }).scanImports(source);
    for (const imported of imports) {
      if (!imported.path.startsWith(".")) continue;
      const target = resolve(dirname(file), imported.path);
      const rel = relative(srcRoot, target);
      if (rel.startsWith("..") || rel === "")
        outside.push(`${relative(repoRoot, file)} -> ${imported.path}`);
    }
  }
  expect(outside).toEqual([]);
}, 60_000);

test("the native job compares the printed marker with the bytes", async () => {
  const source = await readFile(
    join(repoRoot, "scripts", "qualification", "prepublish.mjs"),
    "utf8",
  );
  expect(source).toMatch(/if\s*\(requestedTarget\)\s*\{/);
  expect(source).toMatch(
    /programProblem\(\s*\{[\s\S]*?bytes:\s*await readFile\(quest\)[\s\S]*?printed:\s*manifest\.data\?\.buildInputs\s*\?\?\s*null/,
  );
  expect(source).toMatch(
    /expected:\s*buildInputMarker\(\s*\{\s*directory:\s*root,\s*commit:\s*"HEAD"\s*\},?\s*\)/,
  );
  expect(source).toContain("candidate program ${problem}");
  expect(source).toContain('record("candidate_build_inputs", "passed"');
});

test("the real build script embeds the digest only with --carry-build-digest and QUEST_RELEASE_BUILD=1", async () => {
  const repo = await mkdtemp(join(tmpdir(), "build-digest-real-"));
  const failureOf = async (
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ): Promise<string> => {
    try {
      await execFile(process.execPath, args, {
        cwd: repo,
        env,
        maxBuffer: 64 * 1024 * 1024,
      });
      return "";
    } catch (error) {
      const failed = error as {
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      return `${failed.stdout ?? ""}${failed.stderr ?? ""}${failed.message ?? ""}`;
    }
  };
  try {
    await cp(join(repoRoot, "src"), join(repo, "src"), { recursive: true });
    for (const path of [...INPUT_FILES, "package.json", "LICENSE"]) {
      const target = join(repo, path);
      await mkdir(dirname(target), { recursive: true });
      await cp(join(repoRoot, path), target);
    }
    await git(repo, ["init", "-q"]);
    await git(repo, ["config", "user.email", "t@example.com"]);
    await git(repo, ["config", "user.name", "t"]);
    const commit = await commitAll(repo, "real fixture");
    await symlink(
      join(repoRoot, "node_modules"),
      join(repo, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const target = `${process.platform}-${process.arch}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      npm_execpath: process.execPath,
      QUEST_BUN_TARGET: target,
    };
    delete env.QUEST_RELEASE_BUILD;
    delete env.QUEST_BUN_TARGETS_DIR;
    const script = "scripts/build-platform-packages.mjs";
    const binary = join(
      repo,
      "npm",
      `tasks-${target}`,
      "bin",
      process.platform === "win32" ? "opum-tasks.exe" : "opum-tasks",
    );
    const expected = buildInputMarker({
      directory: repo,
      commit,
      bunVersion: Bun.version,
    });

    // Both: the option together with QUEST_RELEASE_BUILD=1 carries the marker.
    const started = performance.now();
    await execFile(process.execPath, [script, CARRY_BUILD_DIGEST_OPTION], {
      cwd: repo,
      env: { ...env, QUEST_RELEASE_BUILD: "1" },
      maxBuffer: 64 * 1024 * 1024,
    });
    const buildMs = performance.now() - started;
    const bytes = await readFile(binary);
    const { marker: found, problem } = readProgramMarker(bytes);
    expect(problem).toBeNull();
    const { stdout } = await execFile(binary, ["manifest", "--json"], {
      cwd: repo,
      env: {
        ...process.env,
        OPUM_TASKS_AGENT_PLUGINS: "off",
        OPUM_TASKS_TASK_STORE: repo,
      },
      maxBuffer: 32 * 1024 * 1024,
    });
    const manifest = JSON.parse(stdout);
    expect(manifest.data?.buildInputs).toBe(expected);
    expect(found).toBe(expected);

    // The option without the release variable is an error with clear text.
    const missingRelease = await failureOf(
      [script, CARRY_BUILD_DIGEST_OPTION],
      env,
    );
    expect(missingRelease).toMatch(
      /--carry-build-digest without QUEST_RELEASE_BUILD=1/,
    );

    // The release variable without the option carries no marker, and packing
    // refuses it for reporting no build digest.
    const releaseOnly = await execFile(process.execPath, [script], {
      cwd: repo,
      env: { ...env, QUEST_RELEASE_BUILD: "1" },
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(`${releaseOnly.stdout}${releaseOnly.stderr}`).toContain(
      "reports no build digest and cannot be packed",
    );
    const noMarkerBytes = await readFile(binary);
    expect(readProgramMarker(noMarkerBytes)).toEqual({
      marker: null,
      problem: "reports no build digest",
    });
    expect(programProblem({ bytes: noMarkerBytes, expected })).toBe(
      "reports no build digest",
    );
    const { stdout: noDigestOut } = await execFile(
      binary,
      ["manifest", "--json"],
      {
        cwd: repo,
        env: {
          ...process.env,
          OPUM_TASKS_AGENT_PLUGINS: "off",
          OPUM_TASKS_TASK_STORE: repo,
        },
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    expect(JSON.parse(noDigestOut).data?.buildInputs).toBeNull();

    // The option also refuses a foreign Bun runtime.
    const foreign = await failureOf([script, CARRY_BUILD_DIGEST_OPTION], {
      ...env,
      QUEST_RELEASE_BUILD: "1",
      QUEST_BUN_TARGETS_DIR: join(repo, "targets"),
    });
    expect(foreign).toMatch(/--carry-build-digest with QUEST_BUN_TARGETS_DIR/);

    // A compiler named by npm_execpath that is not the running Bun refuses
    // the digest, because the digest records the running Bun's version.
    const otherBun = join(repo, "other-bun");
    await writeFile(
      otherBun,
      process.platform === "win32"
        ? "@echo off\r\nexit /b 7\r\n"
        : "#!/bin/sh\nexit 7\n",
    );
    if (process.platform !== "win32") await chmod(otherBun, 0o755);
    const foreignCompiler = await failureOf(
      [script, CARRY_BUILD_DIGEST_OPTION],
      {
        ...env,
        QUEST_RELEASE_BUILD: "1",
        npm_execpath: otherBun,
      },
    );
    expect(foreignCompiler).toMatch(
      /--carry-build-digest.*npm_execpath.*another program.*running Bun/,
    );

    // A source line changed without a commit refuses a release build.
    await writeFile(join(repo, "src", "cli", "main.ts"), "// changed\n");
    const failure = await failureOf([script, CARRY_BUILD_DIGEST_OPTION], {
      ...env,
      QUEST_RELEASE_BUILD: "1",
    });
    expect(failure).toMatch(
      /refusing a release build: the working tree differs from HEAD in src\/cli\/main\.ts/,
    );
    console.log(`T18 real compile: ${Math.round(buildMs)} ms`);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 120_000);

test("every workflow release build step carries the option right after a frozen install", async () => {
  interface Step {
    name?: string;
    uses?: string;
    run?: string;
    env?: Record<string, unknown>;
    with?: Record<string, unknown>;
    "continue-on-error"?: unknown;
    if?: unknown;
  }
  interface Job {
    env?: Record<string, unknown>;
    steps?: Step[];
  }
  interface Workflow {
    env?: Record<string, unknown>;
    jobs?: Record<string, Job>;
  }
  const installLine = "bun install --frozen-lockfile --linker=isolated";
  const buildLine = `bun run build:packages -- ${CARRY_BUILD_DIGEST_OPTION}`;
  const buildCondition =
    "${{ !(startsWith(github.ref, 'refs/tags/v') || (github.event_name == 'workflow_dispatch' && inputs.committed_programs == true)) }}";
  // The repository pins its tool setup actions by commit. Any other owner or
  // ref is not the setup the repository uses.
  const setupActions = new Set([
    "actions/setup-node@2028fbc5c25fe9cf00d9f06a71cc4710d4507903",
    "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
  ]);
  const workflowsDir = join(repoRoot, ".github", "workflows");
  const files = (await readdir(workflowsDir))
    .filter((file) => /\.ya?ml$/.test(file))
    .sort();
  const releaseBuilds: string[] = [];
  const violations: string[] = [];
  for (const file of files) {
    const parsed = load(
      await readFile(join(workflowsDir, file), "utf8"),
    ) as Workflow | null;
    if (!parsed || typeof parsed !== "object")
      throw new Error(`${file} did not parse as a YAML mapping`);
    const workflowEnv = parsed.env ?? {};
    const workflowSetsRelease = Object.hasOwn(
      workflowEnv,
      "QUEST_RELEASE_BUILD",
    );
    for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
      const jobLabel = `${file} :: ${jobName}`;
      const jobEnv = { ...workflowEnv, ...(job.env ?? {}) };
      const steps = job.steps ?? [];
      const mentionsReleaseBuild =
        workflowSetsRelease ||
        Object.hasOwn(job.env ?? {}, "QUEST_RELEASE_BUILD") ||
        JSON.stringify(job).includes("QUEST_RELEASE_BUILD");
      if (!mentionsReleaseBuild) continue;
      if (workflowSetsRelease)
        violations.push(
          `${jobLabel} inherits QUEST_RELEASE_BUILD from workflow env`,
        );
      if (Object.hasOwn(job.env ?? {}, "QUEST_RELEASE_BUILD"))
        violations.push(`${jobLabel} sets QUEST_RELEASE_BUILD at job level`);
      let checkedSteps = 0;
      for (const [index, step] of steps.entries()) {
        const label = `${file} :: ${jobName} :: step ${index + 1}`;
        const run = typeof step.run === "string" ? step.run : "";
        const stepEnv = step.env ?? {};
        const inline = run.includes("QUEST_RELEASE_BUILD");
        const stepSetsRelease = Object.hasOwn(stepEnv, "QUEST_RELEASE_BUILD");
        const value = { ...jobEnv, ...stepEnv }.QUEST_RELEASE_BUILD;
        if (!stepSetsRelease && !inline && value === undefined) continue;
        checkedSteps += 1;
        releaseBuilds.push(label);
        if (inline)
          violations.push(`${label} sets QUEST_RELEASE_BUILD inline in run`);
        if (!stepSetsRelease)
          violations.push(
            `${label} does not set QUEST_RELEASE_BUILD in the step env`,
          );
        if (value !== "1")
          violations.push(
            `${label} sets QUEST_RELEASE_BUILD to ${JSON.stringify(value ?? null)}, not "1"`,
          );
        if (run.trim() !== buildLine)
          violations.push(`${label} run is not exactly: ${buildLine}`);
        if (Object.hasOwn(step, "continue-on-error"))
          violations.push(
            `${label} sets continue-on-error to ${JSON.stringify(step["continue-on-error"])}`,
          );
        if (step.if !== buildCondition)
          violations.push(
            `${label} if is ${JSON.stringify(step.if ?? null)}, not ${JSON.stringify(buildCondition)}`,
          );
        const previous = index > 0 ? steps[index - 1] : undefined;
        if (!previous || typeof previous.run !== "string")
          violations.push(`${label} has no install step before it`);
        else {
          const installLabel = `${file} :: ${jobName} :: step ${index}`;
          if (previous.run.trim() !== installLine)
            violations.push(
              `${label} is not immediately after the line: ${installLine}`,
            );
          if (Object.hasOwn(previous, "continue-on-error"))
            violations.push(
              `${installLabel} sets continue-on-error to ${JSON.stringify(previous["continue-on-error"])}`,
            );
          if (previous.if !== undefined)
            violations.push(
              `${installLabel} has if: ${JSON.stringify(previous.if)}`,
            );
        }
        let hasCheckout = false;
        for (let before = 0; before < index - 1; before += 1) {
          const earlier = steps[before];
          const earlierLabel = `${file} :: ${jobName} :: step ${before + 1}`;
          const earlierRun =
            typeof earlier.run === "string" ? earlier.run.trim() : "";
          const uses = typeof earlier.uses === "string" ? earlier.uses : "";
          if (earlierRun !== "")
            violations.push(`${earlierLabel} runs before the install`);
          if (/^actions\/checkout@/.test(uses)) hasCheckout = true;
          else if (!setupActions.has(uses))
            violations.push(
              `${earlierLabel} is not a checkout or a pinned setup action the repository uses before the install (uses: ${JSON.stringify(earlier.uses ?? null)})`,
            );
        }
        if (!hasCheckout)
          violations.push(`${label} has no checkout before the install`);
      }
      if (checkedSteps === 0)
        violations.push(
          `${jobLabel} mentions QUEST_RELEASE_BUILD without a checked release build step`,
        );
      for (const [index, step] of steps.entries()) {
        const label = `${file} :: ${jobName} :: step ${index + 1}`;
        const uses = typeof step.uses === "string" ? step.uses : "";
        if (!/cache/i.test(uses)) continue;
        const path = step.with?.path;
        const paths = Array.isArray(path)
          ? path.map(String)
          : [String(path ?? "")];
        if (paths.some((entry) => entry.includes("node_modules")))
          violations.push(`${label} caches node_modules`);
      }
    }
  }
  expect(releaseBuilds.length).toBeGreaterThan(0);
  expect(violations).toEqual([]);
});

async function checkPackagesFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "check-packages-fixture-"));
  const scriptsDirectory = join(root, "scripts");
  await mkdir(scriptsDirectory, { recursive: true });
  for (const name of [
    "check-package-artifacts.mjs",
    "build-input-digest.mjs",
    "release-binary-probe.mjs",
    "npm-package-directories.mjs",
    "quest-alias-package.mjs",
  ])
    await cp(join(repoRoot, "scripts", name), join(scriptsDirectory, name));
  const version = "9.9.9";
  const repository = "git+https://github.com/opum-ai/opum-tasks.git";
  const platforms: ReadonlyArray<readonly [string, string]> = [
    ["darwin", "arm64"],
    ["darwin", "x64"],
    ["linux", "arm64"],
    ["linux", "x64"],
    ["win32", "arm64"],
    ["win32", "x64"],
  ];
  const checksums: Record<string, string> = {};
  const optionalDependencies: Record<string, string> = {};
  for (const [os, cpu] of platforms) {
    const platform = `${os}-${cpu}`;
    const directory = join(root, "npm", `tasks-${platform}`);
    await mkdir(join(directory, "bin"), { recursive: true });
    const executable = os === "win32" ? "opum-tasks.exe" : "opum-tasks";
    const bytes = `fixture binary for ${platform}\n`;
    await writeFile(join(directory, "bin", executable), bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    checksums[`@opum-ai/tasks-${platform}`] = digest;
    optionalDependencies[`@opum-ai/tasks-${platform}`] = version;
    await writeFile(
      join(directory, "package.json"),
      `${JSON.stringify({
        name: `@opum-ai/tasks-${platform}`,
        version,
        files: [`bin/${executable}`],
        license: "MIT",
        repository: { url: repository },
        os: [os],
        cpu: [cpu],
        taskBinarySha256: digest,
      })}\n`,
    );
    await writeFile(join(directory, "LICENSE"), "MIT\n");
  }
  const aliasDirectory = join(root, "npm", "quest-alias");
  await mkdir(join(aliasDirectory, "bin"), { recursive: true });
  await writeFile(
    join(aliasDirectory, "package.json"),
    `${JSON.stringify({
      name: "@opum-ai/quest",
      version,
      publishConfig: { access: "public" },
      bin: { quest: "./bin/quest.cjs" },
      files: ["bin/quest.cjs"],
      dependencies: { "@opum-ai/tasks": version },
    })}\n`,
  );
  await writeFile(
    join(aliasDirectory, "bin", "quest.cjs"),
    "#!/usr/bin/env node\n",
  );
  await mkdir(join(root, "bin"), { recursive: true });
  await writeFile(join(root, "bin", "opum-tasks.cjs"), "#!/usr/bin/env node\n");
  await writeFile(join(root, "LICENSE"), "MIT\n");
  await writeFile(join(root, "README.md"), "# Opum Tasks\n\nFixture.\n");
  await writeFile(
    join(root, "package.json"),
    `${JSON.stringify({
      name: "@opum-ai/tasks",
      version,
      bin: { "opum-tasks": "./bin/opum-tasks.cjs" },
      files: ["bin/opum-tasks.cjs", "README.md", "LICENSE"],
      engines: { node: ">=18" },
      license: "MIT",
      repository: { url: repository },
      optionalDependencies,
      taskPlatformPackages: checksums,
    })}\n`,
  );
  return root;
}

test("check:packages fails in source-gates when the build digest cannot be computed", async () => {
  const root = await checkPackagesFixture();
  try {
    const script = join(root, "scripts", "check-package-artifacts.mjs");
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.QUEST_QUALIFICATION_SOURCE;
    delete env.QUEST_QUALIFICATION_TARGET;
    delete env.QUEST_RELEASE_BINARY_PROBE;
    // Outside source-gates the same state stays an informational line.
    const outside = await execFile(process.execPath, [script], {
      cwd: root,
      env,
      maxBuffer: 32 * 1024 * 1024,
    });
    expect(outside.stdout).toContain("Build digest: not computed");
    // In source-gates it fails instead of staying green.
    let failure = "";
    try {
      await execFile(process.execPath, [script], {
        cwd: root,
        env: { ...env, QUEST_QUALIFICATION_SOURCE: "1" },
        maxBuffer: 32 * 1024 * 1024,
      });
    } catch (error) {
      const failed = error as {
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      failure = `${failed.stdout ?? ""}${failed.stderr ?? ""}${failed.message ?? ""}`;
    }
    expect(failure).toContain("Build digest: not computed in source-gates");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

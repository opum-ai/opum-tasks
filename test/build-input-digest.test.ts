import { expect, test } from "bun:test";
import { execFile as execFileCallback } from "node:child_process";
import {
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
import {
  buildInputMarker,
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

test("a release build refuses drift; a development build embeds nothing and warns", async () => {
  const repo = await makeRepo();
  try {
    await writeFile(join(repo, "src", "cli", "main.ts"), "// dirty\n");
    expect(() =>
      markerForBuild({
        directory: repo,
        bunVersion: "1.4.2",
        releaseBuild: true,
      }),
    ).toThrow(
      /refusing a release build: the working tree differs from HEAD in src\/cli\/main\.ts/,
    );
    const warnings: string[] = [];
    const marker = markerForBuild({
      directory: repo,
      bunVersion: "1.4.2",
      releaseBuild: false,
      warn: (message: string) => warnings.push(message),
    });
    expect(marker).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("reports no build digest");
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

test("two markers are refused, also one of each encoding", () => {
  const first = `${MARKER_PREFIX}${"a".repeat(64)}`;
  const second = `${MARKER_PREFIX}${"b".repeat(64)}`;
  const twoEight = Buffer.from(`${first} ${second}`, "latin1");
  expect(readProgramMarker(twoEight).problem).toContain(
    "carries 2 build digests",
  );
  expect(programProblem({ bytes: twoEight, expected: first })).toContain(
    "carries 2 build digests",
  );
  const mixed = Buffer.concat([
    Buffer.from(`${first} `, "latin1"),
    Buffer.from(second, "utf16le"),
  ]);
  expect(readProgramMarker(mixed).problem).toContain("carries 2 build digests");
  expect(programProblem({ bytes: mixed, expected: first })).toContain(
    "carries 2 build digests",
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

test("the real build script compiles a program that prints the one marker it carries", async () => {
  const repo = await mkdtemp(join(tmpdir(), "build-digest-real-"));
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
      QUEST_RELEASE_BUILD: "1",
    };
    delete env.QUEST_BUN_TARGETS_DIR;
    const started = performance.now();
    await execFile(process.execPath, ["scripts/build-platform-packages.mjs"], {
      cwd: repo,
      env,
      maxBuffer: 64 * 1024 * 1024,
    });
    const buildMs = performance.now() - started;
    const binary = join(
      repo,
      "npm",
      `tasks-${target}`,
      "bin",
      process.platform === "win32" ? "opum-tasks.exe" : "opum-tasks",
    );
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
    const printed = manifest.data?.buildInputs;
    const expected = buildInputMarker({
      directory: repo,
      commit,
      bunVersion: Bun.version,
    });
    expect(printed).toBe(expected);
    expect(found).toBe(expected);

    // A source line changed without a commit refuses a release build.
    await writeFile(join(repo, "src", "cli", "main.ts"), "// changed\n");
    let failure = "";
    try {
      await execFile(
        process.execPath,
        ["scripts/build-platform-packages.mjs"],
        {
          cwd: repo,
          env,
          maxBuffer: 64 * 1024 * 1024,
        },
      );
    } catch (error) {
      const failed = error as {
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      failure = `${failed.stdout ?? ""}${failed.stderr ?? ""}${failed.message ?? ""}`;
    }
    expect(failure).toMatch(
      /refusing a release build: the working tree differs from HEAD in src\/cli\/main\.ts/,
    );
    console.log(`T18 real compile: ${Math.round(buildMs)} ms`);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 120_000);

import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { findProgram, planStart } from "../src/ports/process/start-program.ts";

const roots: string[] = [];
const originalCwd = process.cwd();
const windows = process.platform === "win32";
const delimiter = windows ? ";" : ":";

async function tempDir(prefix = "otsk721-"): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  roots.push(path);
  return path;
}

async function executable(path: string, body: string): Promise<void> {
  await writeFile(path, body);
  if (!windows) await chmod(path, 0o755);
}

afterEach(async () => {
  if (process.cwd() !== originalCwd) process.chdir(originalCwd);
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const ARGUMENTS = [
  "with space",
  'say "hi"',
  "a&b",
  "a%b",
  "a^b",
  "a|b",
  "",
  "line\nbreak",
] as const;

test("findProgram skips empty, dot and relative PATH entries and accepts an absolute current folder", async () => {
  const root = await realpath(await tempDir());
  const empty = await tempDir();
  const name = windows ? "tool.CMD" : "tool";
  await executable(join(root, name), "#!/bin/sh\n");
  process.chdir(root);
  const envBase = windows ? { PATHEXT: ".CMD" } : {};
  expect(findProgram("tool", { PATH: "", ...envBase })).toBeNull();
  expect(findProgram("tool", { PATH: ".", ...envBase })).toBeNull();
  expect(
    findProgram("tool", { PATH: join("some", "relative"), ...envBase }),
  ).toBeNull();
  expect(
    findProgram("tool", { PATH: `${delimiter}${empty}`, ...envBase }),
  ).toBeNull();
  const found = findProgram("tool", { PATH: process.cwd(), ...envBase });
  expect(found?.toLowerCase()).toBe(join(root, name).toLowerCase());
});

test("Windows reads any spelling of PATH, prefers PATH, and strips quotes around an entry", async () => {
  const first = await tempDir();
  const second = await tempDir();
  await writeFile(join(first, "pick.CMD"), "");
  await writeFile(join(second, "other.CMD"), "");
  const quoted = findProgram("pick", {
    platform: "win32",
    PATH: `"${first}"`,
    PATHEXT: ".CMD",
  });
  expect(quoted?.toLowerCase()).toBe(join(first, "pick.CMD").toLowerCase());
  const capital = findProgram("pick", {
    platform: "win32",
    Path: first,
    PathExt: ".CMD",
  });
  expect(capital?.toLowerCase()).toBe(join(first, "pick.CMD").toLowerCase());
  const lower = findProgram("pick", {
    platform: "win32",
    path: first,
    pathExt: ".CMD",
  });
  expect(lower?.toLowerCase()).toBe(join(first, "pick.CMD").toLowerCase());
  const preferred = findProgram("pick", {
    platform: "win32",
    Path: second,
    PATH: first,
    PATHEXT: ".CMD",
  });
  expect(preferred?.toLowerCase()).toBe(join(first, "pick.CMD").toLowerCase());
  expect(
    findProgram("other", {
      platform: "win32",
      Path: second,
      PATH: first,
      PATHEXT: ".CMD",
    }),
  ).toBeNull();
});

test("Windows tries PATHEXT in order and never accepts a name without an extension", async () => {
  const dir = await tempDir();
  await writeFile(join(dir, "tool.CMD"), "");
  await writeFile(join(dir, "tool.EXE"), "");
  await writeFile(join(dir, "tool.BAT"), "");
  const base = { platform: "win32" as const, PATH: dir };
  expect(
    findProgram("tool", { ...base, PATHEXT: ".CMD;.EXE" })?.toLowerCase(),
  ).toBe(join(dir, "tool.CMD").toLowerCase());
  expect(
    findProgram("tool", { ...base, PATHEXT: ".EXE;.CMD" })?.toLowerCase(),
  ).toBe(join(dir, "tool.EXE").toLowerCase());
  expect(findProgram("tool", base)?.toLowerCase()).toBe(
    join(dir, "tool.EXE").toLowerCase(),
  );
  const bare = await tempDir();
  await writeFile(join(bare, "solo"), "");
  expect(
    findProgram("solo", {
      platform: "win32",
      PATH: bare,
      PATHEXT: ".CMD",
    }),
  ).toBeNull();
});

test("a missing program throws ENOENT with Bun's message text", async () => {
  const empty = await tempDir();
  let caught: unknown;
  try {
    planStart("otsk721-definitely-missing", ["x"], { PATH: empty });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as { code?: unknown }).code).toBe("ENOENT");
  expect((caught as Error).message).toBe(
    'Executable not found in $PATH: "otsk721-definitely-missing"',
  );
});

test("a path command is made absolute against the given cwd", async () => {
  const root = await tempDir();
  const name = windows ? "tool.CMD" : "tool";
  await executable(join(root, name), "#!/bin/sh\n");
  const planned = planStart(join("bin", name), ["a"], { cwd: root });
  expect(planned.argv).toEqual([join(root, "bin", name), "a"]);
});

const NEW_SHIM_BODY = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*
`;

const OLD_SHIM_BODY = String.raw`@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\..\pkg\cli.js" %*
) ELSE (
  node  "%~dp0\..\pkg\cli.js" %*
)
`;

test("the Node program is found for cmd-shim's body and the arguments arrive whole", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(dir, "node_modules", "pkg", "cli.js"), "");
  await writeFile(join(dir, "node.exe"), "");
  await writeFile(join(dir, "tool.cmd"), NEW_SHIM_BODY);
  const planned = planStart(join(dir, "tool.cmd"), ARGUMENTS, {
    platform: "win32",
  });
  expect(planned.argv).toEqual([
    join(dir, "node.exe"),
    join(dir, "node_modules", "pkg", "cli.js"),
    ...ARGUMENTS,
  ]);
  expect(planned.windowsVerbatimArguments).toBeUndefined();
});

test("the Node program is found for the %~dp0 body form and from PATH when not beside the shim", async () => {
  const root = await tempDir();
  const bin = join(root, "bin");
  const nodeDir = join(root, "node-bin");
  await mkdir(bin, { recursive: true });
  await mkdir(join(root, "pkg"), { recursive: true });
  await mkdir(nodeDir, { recursive: true });
  await writeFile(join(root, "pkg", "cli.js"), "");
  await writeFile(join(nodeDir, "node.exe"), "");
  await writeFile(join(bin, "tool.cmd"), OLD_SHIM_BODY);
  const planned = planStart(join(bin, "tool.cmd"), ["a b", ""], {
    platform: "win32",
    PATH: `${bin};${nodeDir}`,
    PATHEXT: ".cmd;.exe",
  });
  expect(planned.argv).toEqual([
    join(nodeDir, "node.exe"),
    join(root, "pkg", "cli.js"),
    "a b",
    "",
  ]);
});

test("the Node program is found for npm.cmd", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, "node_modules", "npm", "bin"), { recursive: true });
  await writeFile(join(dir, "node_modules", "npm", "bin", "npm-cli.js"), "");
  await writeFile(join(dir, "node.exe"), "");
  await writeFile(join(dir, "npm.cmd"), "@ECHO off\r\n");
  const planned = planStart(join(dir, "npm.cmd"), ["--version"], {
    platform: "win32",
  });
  expect(planned.argv).toEqual([
    join(dir, "node.exe"),
    join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    "--version",
  ]);
});

test("a command file with no Node program refuses arguments that are not all plain", async () => {
  const dir = await tempDir();
  const shim = join(dir, "plain.cmd");
  await writeFile(shim, "@ECHO off\r\necho plain\r\n");
  for (const argument of ARGUMENTS) {
    expect(() =>
      planStart(shim, [argument], {
        platform: "win32",
        PATH: "",
        PATHEXT: ".cmd",
        SystemRoot: "C:\\Windows",
      }),
    ).toThrow(/Nothing was started/);
  }
  const planned = planStart(shim, ["plain", "--flag=1"], {
    platform: "win32",
    PATH: "",
    PATHEXT: ".cmd",
    SystemRoot: "C:\\Windows",
  });
  expect(planned.argv.slice(1, 4)).toEqual(["/d", "/s", "/c"]);
  expect(planned.argv[0]).toBe("C:\\Windows\\System32\\cmd.exe");
  expect(planned.windowsVerbatimArguments).toBe(true);
});

test("planStart sets NoDefaultCurrentDirectoryInExePath and extends the caller's environment", async () => {
  const dir = await tempDir();
  const bin = join(dir, "bin");
  await mkdir(bin);
  const name = windows ? "tool.CMD" : "tool";
  await executable(join(bin, name), "#!/bin/sh\n");
  const outside = "OTS721_UNRELATED_PROCESS_VALUE";
  const previous = process.env[outside];
  process.env[outside] = "from-process";
  try {
    const given = {
      PATH: bin,
      OTS721_CUSTOM: "kept",
      ...(windows ? { PATHEXT: ".CMD" } : {}),
    };
    const planned = planStart("tool", ["x"], given);
    expect(planned.env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(planned.env.OTS721_CUSTOM).toBe("kept");
    expect(planned.env.PATH).toBe(bin);
    expect(planned.env[outside]).toBeUndefined();
    const fromProcess = planStart(join(bin, name), [], undefined);
    expect(fromProcess.env[outside]).toBe("from-process");
    expect(fromProcess.env.NoDefaultCurrentDirectoryInExePath).toBe("1");
  } finally {
    if (previous === undefined) delete process.env[outside];
    else process.env[outside] = previous;
  }
});

test.skipIf(windows)(
  "a real start skips a same-named program in the current folder behind an empty PATH entry",
  async () => {
    const root = await realpath(await tempDir());
    const cwd = join(root, "cwd");
    const bin = join(root, "bin");
    await mkdir(cwd);
    await mkdir(bin);
    await executable(join(cwd, "otsk721-probe"), "#!/bin/sh\necho cwd\n");
    await executable(join(bin, "otsk721-probe"), "#!/bin/sh\necho path\n");
    process.chdir(cwd);
    const env = {
      ...process.env,
      PATH: `:${bin}${delimiter}${process.env.PATH ?? ""}`,
    };
    const planned = planStart("otsk721-probe", [], env);
    expect(planned.argv[0]).toBe(join(bin, "otsk721-probe"));
    const child = Bun.spawn(planned.argv, {
      stdout: "pipe",
      stderr: "pipe",
      env: planned.env,
      ...(planned.windowsVerbatimArguments
        ? { windowsVerbatimArguments: true }
        : {}),
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, stderr).toBe(0);
    expect(stdout.trim()).toBe("path");
  },
);

test.skipIf(!windows)(
  "a real Windows start runs a cmd-shim program and its arguments arrive whole",
  async () => {
    const root = await tempDir();
    const bin = join(root, "bin");
    await mkdir(bin);
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH");
    await writeFile(
      join(bin, "tool.js"),
      "process.stdout.write(JSON.stringify(process.argv.slice(2)))",
    );
    await writeFile(join(bin, "tool.cmd"), NEW_SHIM_BODY);
    const env = {
      ...process.env,
      PATH: `${bin};${process.env.PATH ?? process.env.Path ?? ""}`,
    };
    const planned = planStart("tool", ARGUMENTS, env);
    const child = Bun.spawn(planned.argv, {
      stdout: "pipe",
      stderr: "pipe",
      env: planned.env,
      ...(planned.windowsVerbatimArguments
        ? { windowsVerbatimArguments: true }
        : {}),
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual([...ARGUMENTS]);
  },
);

test.skipIf(!windows)(
  "a real Windows start does not use a same-named .exe in the current folder",
  async () => {
    const root = await tempDir();
    const decoy = join(root, "decoy");
    await mkdir(decoy);
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH");
    await copyFile(node, join(decoy, "git.exe"));
    process.chdir(decoy);
    const planned = planStart("git", ["--version"], { ...process.env });
    const child = Bun.spawn(planned.argv, {
      stdout: "pipe",
      stderr: "pipe",
      env: planned.env,
      ...(planned.windowsVerbatimArguments
        ? { windowsVerbatimArguments: true }
        : {}),
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, stderr).toBe(0);
    expect(stdout.trim()).toMatch(/^git version\b/);
  },
);

const repoRoot = resolve(import.meta.dir, "..");
const srcRoot = join(repoRoot, "src");
const plannerFile = join(srcRoot, "ports", "process", "start-program.ts");
const FORBIDDEN_CALL =
  /\bBun\.(?:spawnSync|spawn|which|\$)\s*\(|(?<![.\w$])(?:spawnSync|spawn|execFile|exec)\s*\(/g;
const IMPORTS_PLAN_START =
  /import\s*\{[^}]*\bplanStart\b[^}]*\}\s*from\s*["'][^"']*\/process\/start-program\.ts["']/s;

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(full)));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

function firstArgument(source: string, start: number): string {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return source.slice(start, i);
      depth--;
    } else if (ch === "," && depth === 0) {
      return source.slice(start, i);
    }
  }
  return source.slice(start);
}

test("every program start in src other than the planner comes from planStart", async () => {
  const files = await sourceFiles(srcRoot);
  expect(files.length).toBeGreaterThan(0);
  const problems: string[] = [];
  for (const file of files) {
    if (file === plannerFile) continue;
    const source = await readFile(file, "utf8");
    const importsPlanner = IMPORTS_PLAN_START.test(source);
    const pattern = new RegExp(FORBIDDEN_CALL.source, "g");
    for (const match of source.matchAll(pattern)) {
      const index = match.index ?? 0;
      const argument = firstArgument(source, index + match[0].length);
      if (importsPlanner && argument.includes(".argv")) continue;
      const line = source.slice(0, index).split("\n").length;
      problems.push(
        `${relative(repoRoot, file)}:${line}: ${argument.trim().slice(0, 80)}`,
      );
    }
  }
  expect(problems).toEqual([]);
});

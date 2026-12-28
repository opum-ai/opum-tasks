import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { findProgram, planStart } from "../src/ports/process/start-program.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  roots.push(dir);
  return dir;
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function windowsEnv(
  entries: readonly string[],
  extra: Record<string, string> = {},
): Record<string, string> {
  return { PATH: entries.join(";"), ...extra };
}

describe("findProgram: the PATH lookup", () => {
  test("skips empty, dot and relative entries and strips quotes around an entry", () => {
    const root = tempRoot("start-program-path-");
    const quoted = join(root, "quoted bin");
    mkdirSync(quoted);
    const tool = join(quoted, "tool.EXE");
    writeFileSync(tool, "");
    const env = windowsEnv(["", ".", "relative-bin", `"${quoted}"`]);
    expect(findProgram("tool", env, "win32")).toBe(tool);
  });

  test("reads PATH under Path and path, and PATH wins when several spellings are present", () => {
    const root = tempRoot("start-program-spellings-");
    const first = join(root, "first");
    const second = join(root, "second");
    mkdirSync(first);
    mkdirSync(second);
    const tool = join(second, "tool.EXE");
    writeFileSync(tool, "");
    expect(
      findProgram("tool", { PATH: first, Path: second }, "win32"),
    ).toBeNull();
    expect(findProgram("tool", { Path: second }, "win32")).toBe(tool);
    expect(findProgram("tool", { path: second }, "win32")).toBe(tool);
  });

  test("a dot entry is not read, and the start folder's programs are not looked up", () => {
    const root = tempRoot("start-program-cwd-");
    const tool = join(root, "tool.EXE");
    writeFileSync(tool, "");
    const previous = process.cwd();
    process.chdir(root);
    try {
      expect(findProgram("tool", windowsEnv(["."]), "win32")).toBeNull();
      expect(findProgram("tool", windowsEnv([root]), "win32")).toBe(tool);
      const here = { startFolder: root };
      expect(findProgram("tool", windowsEnv([root]), "win32", here)).toBeNull();
    } finally {
      process.chdir(previous);
    }
  });

  test("PATHEXT extensions are tried in order and a bare name without an extension is not a hit", () => {
    const root = tempRoot("start-program-pathext-");
    const exe = join(root, "tool.EXE");
    const cmd = join(root, "tool.CMD");
    writeFileSync(exe, "");
    writeFileSync(cmd, "");
    writeFileSync(join(root, "bare"), "");
    const env = windowsEnv([root]);
    expect(findProgram("tool", env, "win32")).toBe(exe);
    expect(findProgram("tool", { ...env, PATHEXT: ".CMD;.EXE" }, "win32")).toBe(
      cmd,
    );
    expect(
      findProgram("bare", { ...env, PATHEXT: ".EXE;.CMD" }, "win32"),
    ).toBeNull();
  });

  test("a kept answer is checked before it is returned", () => {
    const root = tempRoot("start-program-cache-");
    const tool = join(root, "tool.EXE");
    writeFileSync(tool, "");
    const env = windowsEnv([root]);
    expect(findProgram("tool", env, "win32")).toBe(tool);
    unlinkSync(tool);
    expect(findProgram("tool", env, "win32")).toBeNull();
  });

  test("a command not found on PATH throws ENOENT with Bun's own message", () => {
    const name = "opum-context-no-such-program-969";
    let thrown: unknown;
    try {
      planStart(name, [], { PATH: "" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as NodeJS.ErrnoException).code).toBe("ENOENT");
    expect((thrown as Error).message).toBe(
      `Executable not found in $PATH: "${name}"`,
    );
  });

  test.skipIf(process.platform === "win32")(
    "one real start: a program in the current folder with an empty leading PATH entry is not started",
    async () => {
      const root = tempRoot("start-program-real-");
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeExecutable(
        join(root, "same-name"),
        "#!/bin/sh\necho from-current-folder\n",
      );
      writeExecutable(join(bin, "same-name"), "#!/bin/sh\necho from-path\n");
      const previous = process.cwd();
      process.chdir(root);
      try {
        const plan = planStart("same-name", [], { PATH: `${delimiter}${bin}` });
        expect(plan.argv[0]).toBe(join(bin, "same-name"));
        const proc = Bun.spawn([...plan.argv], {
          cwd: root,
          env: plan.env,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, code] = await Promise.all([
          new Response(proc.stdout).text(),
          proc.exited,
        ]);
        expect(code).toBe(0);
        expect(stdout.trim()).toBe("from-path");
      } finally {
        process.chdir(previous);
      }
    },
  );
});

describe("planStart: Windows command files", () => {
  function newShimBody(reference: string): string {
    return [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${reference}" %*`,
      "",
    ].join("\r\n");
  }

  const oldShimBody = [
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\..\\pkg\\cli.js" %*',
    ") ELSE (",
    "  @SETLOCAL",
    "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
    '  node  "%~dp0\\..\\pkg\\cli.js" %*',
    ")",
    "",
  ].join("\r\n");

  test("finds the Node program in a new-form cmd-shim body", () => {
    const root = tempRoot("start-program-new-");
    const shimDir = join(root, "node_modules", ".bin");
    const pkgDir = join(root, "node_modules", "pkg");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    const entry = join(pkgDir, "cli.js");
    writeFileSync(entry, "// cli\n");
    const node = join(shimDir, "node.exe");
    writeFileSync(node, "");
    const shim = join(shimDir, "tool.cmd");
    writeFileSync(shim, newShimBody("..\\pkg\\cli.js"));
    const plan = planStart(shim, ["--flag"], {}, { platform: "win32" });
    expect(plan.argv).toEqual([node, entry, "--flag"]);
  });

  test("finds the Node program in an old-form cmd-shim body, using node from PATH", () => {
    const root = tempRoot("start-program-old-");
    const shimDir = join(root, "node_modules", ".bin");
    const pkgDir = join(root, "node_modules", "pkg");
    const nodeDir = join(root, "node-bin");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(nodeDir);
    const entry = join(pkgDir, "cli.js");
    writeFileSync(entry, "// cli\n");
    const node = join(nodeDir, "node.exe");
    writeFileSync(node, "");
    const shim = join(shimDir, "tool.cmd");
    writeFileSync(shim, oldShimBody);
    const plan = planStart(shim, ["--flag"], windowsEnv([nodeDir]), {
      platform: "win32",
    });
    expect(plan.argv).toEqual([node, entry, "--flag"]);
  });

  test("finds the Node program for npm.cmd", () => {
    const root = tempRoot("start-program-npm-");
    const npmBin = join(root, "node_modules", "npm", "bin");
    mkdirSync(npmBin, { recursive: true });
    const cli = join(npmBin, "npm-cli.js");
    writeFileSync(cli, "// npm\n");
    const node = join(root, "node.exe");
    writeFileSync(node, "");
    const shim = join(root, "npm.cmd");
    writeFileSync(
      shim,
      '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n',
    );
    const plan = planStart(shim, ["--version"], {}, { platform: "win32" });
    expect(plan.argv).toEqual([node, cli, "--version"]);
  });

  test("arguments arrive whole in the plan for a cmd-shim with a Node program", () => {
    const root = tempRoot("start-program-args-");
    const shimDir = join(root, "node_modules", ".bin");
    const pkgDir = join(root, "node_modules", "pkg");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "cli.js"), "// cli\n");
    writeFileSync(join(shimDir, "node.exe"), "");
    const shim = join(shimDir, "tool.cmd");
    writeFileSync(shim, newShimBody("..\\pkg\\cli.js"));
    const args = ["a b", 'a"b', "a&b", "a%b", "a^b", "a|b", "", "a\nb"];
    const plan = planStart(shim, args, {}, { platform: "win32" });
    expect(plan.argv.slice(2)).toEqual(args);
    expect(plan.windowsVerbatimArguments).toBeUndefined();
  });

  test("refuses a command file without a Node program when an argument is not plain, and starts nothing", () => {
    const root = tempRoot("start-program-refuse-");
    const shim = join(root, "plain.cmd");
    writeFileSync(shim, "@echo off\r\necho plain\r\n");
    for (const arg of [
      'a"b',
      "a&b",
      "a%b",
      "a^b",
      "a|b",
      "a\nb",
      "a!b",
      "a(b",
      "a<b",
      "a>b",
      "a;b",
      "a'b",
      "a*b",
      "ä",
    ]) {
      let thrown: unknown;
      try {
        planStart(shim, [arg], {}, { platform: "win32" });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(
        "Nothing was started. Install plain with npm",
      );
      expect((thrown as { code?: string }).code).toBe("START_REFUSED");
    }
  });

  test("follows yarn's global command file to the one that names the Node program", () => {
    const root = tempRoot("start-program-yarn-");
    const bin = join(root, "bin");
    const inner = join(root, "Data", "global", "node_modules", ".bin");
    const pkg = join(root, "Data", "global", "node_modules", "pkg");
    for (const dir of [bin, inner, pkg]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(pkg, "cli.js"), "// cli\n");
    writeFileSync(join(inner, "tool.cmd"), oldShimBody);
    writeFileSync(join(inner, "node.exe"), "");
    writeFileSync(
      join(bin, "tool.cmd"),
      '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\tool.cmd"   %*\r\n',
    );
    const plan = planStart(
      join(bin, "tool.cmd"),
      ['a" & b'],
      windowsEnv([bin]),
      {
        platform: "win32",
      },
    );
    expect(plan.argv).toEqual([
      join(inner, "node.exe"),
      join(pkg, "cli.js"),
      'a" & b',
    ]);
  });

  test("a command file that names itself is not followed for ever", () => {
    const root = tempRoot("start-program-self-");
    writeFileSync(join(root, "tool.cmd"), '@"%~dp0\\tool.cmd" %*\r\n');
    expect(() =>
      planStart(join(root, "tool.cmd"), ["a&b"], windowsEnv([root]), {
        platform: "win32",
      }),
    ).toThrow("Nothing was started");
  });

  test("finds the Node program that pnpm's command file names several folders up", () => {
    const root = tempRoot("start-program-pnpm-");
    const bin = join(root, "global", "v11", "x", "node_modules", ".bin");
    const pkg = join(root, "store", "links", "pkg", "bin");
    const nodeDir = join(root, "node");
    for (const dir of [bin, pkg, nodeDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(pkg, "tool.cjs"), "// cli\n");
    writeFileSync(join(nodeDir, "node.exe"), "");
    const target =
      "%~dp0\\..\\..\\..\\..\\..\\store\\links\\pkg\\bin\\tool.cjs";
    writeFileSync(
      join(bin, "tool.CMD"),
      [
        "@SETLOCAL",
        "@IF NOT DEFINED NODE_PATH (",
        '  @SET "NODE_PATH=D:\\g\\store\\links\\pkg\\node_modules"',
        ") ELSE (",
        '  @SET "NODE_PATH=D:\\g\\store\\links\\pkg\\node_modules;%NODE_PATH%"',
        ")",
        '@IF EXIST "%~dp0\\node.exe" (',
        `  "%~dp0\\node.exe"  "${target}" %*`,
        ") ELSE (",
        "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
        `  node  "${target}" %*`,
        ")",
        "",
      ].join("\r\n"),
    );
    const plan = planStart(
      join(bin, "tool.CMD"),
      ["a&b"],
      windowsEnv([nodeDir]),
      { platform: "win32" },
    );
    expect(plan.argv).toEqual([
      join(nodeDir, "node.exe"),
      join(pkg, "tool.cjs"),
      "a&b",
    ]);
  });

  test("Node is an .exe, never another command file", () => {
    const root = tempRoot("start-program-node-");
    const bin = join(root, "bin");
    mkdirSync(join(root, "pkg"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(root, "pkg", "cli.js"), "// cli\n");
    writeFileSync(join(bin, "tool.cmd"), oldShimBody);
    writeFileSync(join(bin, "node.cmd"), "@echo off\r\n");
    expect(() =>
      planStart(join(bin, "tool.cmd"), ["a"], windowsEnv([bin]), {
        platform: "win32",
      }),
    ).toThrow("it needs Node");
  });

  test("plans a command file without a Node program through an absolute cmd.exe when arguments are plain", () => {
    const root = tempRoot("start-program-cmd-");
    const shim = join(root, "plain.cmd");
    writeFileSync(shim, "@echo off\r\necho plain\r\n");
    const comspec = "C:\\Windows\\System32\\cmd.exe";
    const plan = planStart(
      shim,
      ["plain"],
      { ComSpec: comspec },
      { platform: "win32" },
    );
    expect(plan.argv[0]).toBe(comspec);
    expect(plan.argv.slice(1, 4)).toEqual(["/d", "/s", "/c"]);
    expect(plan.windowsVerbatimArguments).toBe(true);
    const fallback = planStart(shim, ["plain"], {}, { platform: "win32" });
    expect(fallback.argv[0]).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  test("sets NoDefaultCurrentDirectoryInExePath and keeps a caller's own environment", () => {
    const command = process.execPath;
    const folder = realpathSync.native(tempRoot("start-program-env-"));
    const env = { PATH: folder, KEEP_ME: "yes" };
    const plan = planStart(command, ["x"], env);
    expect(plan.env.KEEP_ME).toBe("yes");
    expect(plan.env.PATH).toBe(folder);
    expect(plan.env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(plan.env.HOME).toBeUndefined();
    expect(env).toEqual({ PATH: folder, KEEP_ME: "yes" });
    expect(plan.argv).toEqual([command, "x"]);
    const defaultPlan = planStart(command, []);
    expect(defaultPlan.env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    // Windows spells it Path; the variable is handed on under the name it has.
    const pathIn = (all: Record<string, string | undefined>) =>
      Object.keys(all).filter((name) => name.toLowerCase() === "path");
    expect(pathIn(defaultPlan.env)).toEqual(pathIn(process.env));
    expect(pathIn(defaultPlan.env)).toHaveLength(1);
  });

  test("the cmd.exe line keeps backslashes before the closing quote and an equals sign in the folder", () => {
    const root = tempRoot("start-program-line-");
    const folder = join(root, "a=b");
    mkdirSync(folder);
    writeFileSync(join(folder, "plain.cmd"), "@echo off\r\n");
    const line = (arg: string): string =>
      planStart(
        join(folder, "plain.cmd"),
        [arg],
        {},
        { platform: "win32" },
      ).argv.at(-1) ?? "";
    expect(line("x\\")).toContain(' ^^^"x\\\\^^^""');
    expect(line("x\\\\")).toContain(' ^^^"x\\\\\\\\^^^""');
    expect(line("x")).toContain("a^=b");
  });

  test.skipIf(process.platform !== "win32")(
    "a cmd-shim on PATH starts its Node program and every argument arrives whole",
    async () => {
      const root = tempRoot("start-program-win-");
      const bin = join(root, "bin");
      const pkg = join(bin, "node_modules", "pkg");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        join(pkg, "cli.js"),
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
      );
      writeFileSync(
        join(bin, "tool.cmd"),
        newShimBody("node_modules\\pkg\\cli.js"),
      );
      const pathKey =
        Object.keys(process.env).find((key) => key.toLowerCase() === "path") ??
        "PATH";
      const existing = process.env[pathKey] ?? "";
      const base = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => key.toLowerCase() !== "path",
        ),
      );
      const env = { ...base, PATH: `${bin}${delimiter}${existing}` };
      const args = ["a b", 'a"b', "a&b", "a%b", "a^b", "a|b", "", "a\nb"];
      const plan = planStart("tool", args, env);
      const proc = Bun.spawn([...plan.argv], {
        cwd: root,
        env: plan.env,
        stdout: "pipe",
        stderr: "pipe",
        ...(plan.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual(args);
    },
    30_000,
  );

  test.skipIf(process.platform !== "win32")(
    "a command file without a Node program gets every plain argument whole",
    () => {
      const root = join(
        tempRoot("start-program-win-plain-"),
        "a=b c,d;e %PATH% f^g(h)&i",
      );
      mkdirSync(root);
      writeFileSync(
        join(root, "print.js"),
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
      );
      writeFileSync(
        join(root, "tool.cmd"),
        '@"%PRINT_WITH%" "%~dp0print.js" %*\r\n',
      );
      const args = [
        "a b",
        "",
        "a,b",
        "a=b",
        "C:\\one two\\",
        "a\\",
        "b\\\\",
        "c\\\\\\",
        "x@1.0:y/z_-",
        "end",
      ];
      const env = { ...process.env, PRINT_WITH: findProgram("node.exe") ?? "" };
      const plan = planStart(join(root, "tool.cmd"), args, env);
      expect(plan.windowsVerbatimArguments).toBe(true);
      const result = Bun.spawnSync([...plan.argv], {
        env: plan.env,
        cwd: root,
        windowsVerbatimArguments: true,
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual(args);
    },
    30_000,
  );

  test.skipIf(process.platform !== "win32")(
    "a program in the current folder is not started by name",
    async () => {
      const node = findProgram("node");
      expect(node).not.toBeNull();
      const root = tempRoot("start-program-win-cwd-");
      copyFileSync(node as string, join(root, "git.exe"));
      const previous = process.cwd();
      process.chdir(root);
      try {
        const plan = planStart("git", ["--version"]);
        const proc = Bun.spawn([...plan.argv], {
          cwd: root,
          env: plan.env,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(code, stderr).toBe(0);
        expect(stdout.toLowerCase()).toContain("git version");
      } finally {
        process.chdir(previous);
      }
    },
    30_000,
  );
});

/**
 * Every start in src/ comes from planStart: a file may use Bun's or Node's start functions only in
 * the one form that passes a plan's argv, and nothing else in src/ may name them.
 */
describe("start-program source scan", () => {
  const SRC = join(import.meta.dir, "..", "src");
  const START_FILE = resolve(SRC, "ports", "process", "start-program.ts");
  const PLANNED = [
    /\bBun\.spawn(?:Sync)?\(\s*planned\.argv\s*[,)]/g,
    /(?<![.\w])spawnSync\(\s*planned\.argv\[0\]\s*\?\?\s*"git",\s*planned\.argv\.slice\(1\)/g,
    // The watcher of src/cli/lifeline.ts: a full path that findProgram gave.
    /(?<![.\w])spawnSync\(psCommand,/g,
  ];
  const PLAN = /\bplanned\s*(?::[^=;]+)?=(?!\s*planStart\()/g;

  function scan(text: string): { planned: number; other: string[] } {
    let planned = 0;
    let rest = text
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/typeof Bun\.spawn(?:Sync)?/g, "")
      .replace(/import \{ spawnSync \} from "node:child_process";/g, "");
    for (const form of PLANNED)
      rest = rest.replace(form, () => {
        planned += 1;
        return "";
      });
    const other = [
      ...(rest.match(
        /\bBun\s*\.\s*(?:spawn|spawnSync|which|\$)|\bBun\s*\[|=\s*Bun\s*[;,)]|child_process|(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(|\bfrom "b[u]n"/g,
      ) ?? []),
      ...(planned > 0 ? (rest.match(PLAN) ?? []) : []),
    ];
    return { planned, other };
  }

  test("the scan sees every way to start a program", () => {
    for (const text of [
      'Bun.spawn(["git"]);',
      'Bun.which("git");',
      "await Bun.$`git`;",
      "const run = Bun.spawnSync;",
      "const { spawn } = Bun;",
      'import { execFileSync as go } from "node:child_process"; go("git");',
      'import * as cp from "child_process"; cp.execSync("git");',
      'const cp = require("child_process");',
      'import { $ } from "BUN";'.toLowerCase(),
      'import { spawnSync } from "node:child_process";\nspawnSync("git", []);',
      'const planned = { argv: ["git"] }; Bun.spawn(planned.argv, {});',
      'Bun["spawn"](["git"]);',
      'globalThis.Bun.spawn(["git"]);',
      'const planned = planStart("git", []); Bun.spawn(["git", ...planned.argv.slice(1)]);',
      "const source = `import cp from 'node:child_process'`;",
    ])
      expect({ text, seen: scan(text).other.length > 0 }).toEqual({
        text,
        seen: true,
      });
    expect(
      scan(
        'const planned = planStart("git", []);\nBun.spawn(planned.argv, {});',
      ),
    ).toEqual({ planned: 1, other: [] });
  });

  test("no file other than the start file starts a program without planStart", () => {
    const files = readdirSync(SRC, {
      recursive: true,
      encoding: "utf8",
    }).filter((file) => file.endsWith(".ts"));
    const scanned = files.filter((file) => resolve(SRC, file) !== START_FILE);
    expect(scanned.length).toBe(files.length - 1);
    let planned = 0;
    const other: string[] = [];
    for (const file of scanned) {
      const result = scan(readFileSync(join(SRC, file), "utf8"));
      planned += result.planned;
      other.push(...result.other.map((call) => `${file}: ${call}`));
    }
    expect(other).toEqual([]);
    expect(planned).toBe(10);
  });
});

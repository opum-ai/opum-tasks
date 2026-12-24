import { accessSync, constants, readFileSync, statSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";

/** The environment a lookup and a plan read; every field is injectable. */
export interface StartEnvironment {
  readonly [name: string]: unknown;
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
}

/** A planned start, ready for Bun.spawn, Bun.spawnSync or spawnSync. */
export interface StartPlan {
  readonly argv: string[];
  readonly env: Record<string, string | undefined>;
  readonly windowsVerbatimArguments?: boolean;
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const CACHE_LIMIT = 64;
const foundPrograms = new Map<string, string>();

function platformOf(env: StartEnvironment): NodeJS.Platform {
  return env.platform ?? process.platform;
}

function cwdOf(env: StartEnvironment): string {
  return typeof env.cwd === "string" && env.cwd.length > 0
    ? env.cwd
    : process.cwd();
}

/**
 * Reads a variable under any spelling. The exact spelling wins when several
 * are present.
 */
function environmentValue(
  env: StartEnvironment,
  name: string,
): string | undefined {
  const direct = env[name];
  if (typeof direct === "string") return direct;
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== lower) continue;
    const value = env[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function isWindowsAbsolutePath(value: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  return /^\\\\[^\\/]+[\\/][^\\/]+/.test(value);
}

/**
 * A Windows PATH entry needs a drive root or a UNC server-and-share start. On a
 * POSIX host simulating win32, a host-absolute folder still addresses a real
 * temporary directory.
 */
function isAbsoluteFolder(entry: string, windows: boolean): boolean {
  if (!windows) return isAbsolute(entry);
  if (isWindowsAbsolutePath(entry)) return true;
  return process.platform !== "win32" && isAbsolute(entry);
}

function unquoteEntry(entry: string, windows: boolean): string {
  if (
    windows &&
    entry.length >= 2 &&
    entry.startsWith('"') &&
    entry.endsWith('"')
  )
    return entry.slice(1, -1);
  return entry;
}

function joinEntry(directory: string, file: string, windows: boolean): string {
  if (!windows) return join(directory, file);
  if (process.platform !== "win32" && isAbsolute(directory))
    return join(directory, file);
  return win32.join(directory, file);
}

function windowsExtensions(env: StartEnvironment): readonly string[] {
  const raw = environmentValue(env, "PATHEXT") ?? DEFAULT_PATHEXT;
  const extensions = raw.split(";").filter((extension) => extension.length > 0);
  return extensions.length > 0
    ? extensions
    : DEFAULT_PATHEXT.split(";").filter((extension) => extension.length > 0);
}

function suffixesFor(
  name: string,
  env: StartEnvironment,
  windows: boolean,
): readonly string[] {
  if (!windows) return [""];
  const extensions = windowsExtensions(env);
  const upper = name.toUpperCase();
  const hasExtension = extensions.some((extension) =>
    upper.endsWith(extension.toUpperCase()),
  );
  return hasExtension ? ["", ...extensions] : extensions;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(candidate: string, windows: boolean): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (!windows) accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function rememberProgram(key: string, program: string): void {
  if (foundPrograms.size >= CACHE_LIMIT) {
    const oldest = foundPrograms.keys().next().value;
    if (oldest !== undefined) foundPrograms.delete(oldest);
  }
  foundPrograms.set(key, program);
}

/** Finds a program on PATH and returns its absolute path, or null. */
export function findProgram(
  name: string,
  env?: StartEnvironment,
): string | null {
  const environment = env ?? (process.env as StartEnvironment);
  const windows = platformOf(environment) === "win32";
  const rawPath = environmentValue(environment, "PATH") ?? "";
  const rawPathExt = windows
    ? (environmentValue(environment, "PATHEXT") ?? DEFAULT_PATHEXT)
    : "";
  const key = `${windows ? "w" : "p"}\u0000${name}\u0000${rawPath}\u0000${rawPathExt}`;
  const kept = foundPrograms.get(key);
  if (kept !== undefined) {
    if (isExecutableFile(kept, windows)) return kept;
    foundPrograms.delete(key);
  }
  const suffixes = suffixesFor(name, environment, windows);
  const separator = windows ? ";" : ":";
  for (const rawEntry of rawPath.split(separator)) {
    const directory = unquoteEntry(rawEntry, windows);
    if (directory.length === 0 || !isAbsoluteFolder(directory, windows))
      continue;
    for (const suffix of suffixes) {
      const candidate = joinEntry(directory, `${name}${suffix}`, windows);
      if (isExecutableFile(candidate, windows)) {
        rememberProgram(key, candidate);
        return candidate;
      }
    }
  }
  return null;
}

function notFoundError(command: string): Error & { code: string } {
  const error = new Error(
    `Executable not found in $PATH: ${JSON.stringify(command)}`,
  ) as Error & { code: string };
  error.code = "ENOENT";
  return error;
}

/** The entry a cmd-shim body names, relative to the shim's folder, or null. */
function shimEntryReference(body: string): string | null {
  if (!/\bnode(?:\.exe)?\b/i.test(body)) return null;
  const match =
    /"%(?:~dp0|dp0%)\\?((?:[^"\r\n%]*\\)?(?:[^"\r\n%\\]+\.(?:c?js|mjs)|[^"\r\n%\\.]+))"[ \t]+%\*/i.exec(
      body,
    );
  return match?.[1] ?? null;
}

/** The Node program a `.cmd`/`.bat` shim names, or null when it names none. */
function resolveShimEntry(shimPath: string): string | null {
  const shimDir = dirname(shimPath);
  const npmTool = /^(npm|npx)\.cmd$/i.exec(basename(shimPath))?.[1];
  if (npmTool !== undefined) {
    const cli = join(
      shimDir,
      "node_modules",
      "npm",
      "bin",
      `${npmTool.toLowerCase()}-cli.js`,
    );
    if (isRegularFile(cli)) return cli;
  }
  let reference: string | null;
  try {
    reference = shimEntryReference(readFileSync(shimPath, "utf8"));
  } catch {
    return null;
  }
  if (reference === null) return null;
  const entry = join(shimDir, ...reference.split("\\"));
  const below = relative(dirname(shimDir), entry);
  if (below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below))
    return null;
  return isRegularFile(entry) ? entry : null;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
const CMD_SAFE_ARGUMENT = /^[A-Za-z0-9@._\/:=+-]+$/;

function escapeCommandToken(token: string): string {
  return win32.normalize(token).replace(CMD_META, "^$1");
}

function escapeArgumentToken(value: string, doubleEscape: boolean): string {
  let argument = `${value}`;
  argument = argument.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  argument = argument.replace(/(?=(\\+?)?)\1$/, "$1$1");
  argument = `"${argument}"`;
  argument = argument.replace(CMD_META, "^$1");
  if (doubleEscape) argument = argument.replace(CMD_META, "^$1");
  return argument;
}

function escapeForCmdShim(file: string, args: readonly string[]): string {
  const doubleEscape = /\.(?:bat|cmd)$/i.test(file);
  return [
    escapeCommandToken(file),
    ...args.map((argument) => escapeArgumentToken(argument, doubleEscape)),
  ].join(" ");
}

function commandIsAbsolute(value: string): boolean {
  if (isWindowsAbsolutePath(value)) return true;
  return process.platform !== "win32" && isAbsolute(value);
}

/** The cmd.exe to run by its absolute path. */
function resolveComspec(env: StartEnvironment): string {
  const explicit = environmentValue(env, "ComSpec");
  if (
    explicit !== undefined &&
    explicit.length > 0 &&
    commandIsAbsolute(explicit)
  )
    return explicit;
  const root =
    environmentValue(env, "SystemRoot") ||
    environmentValue(env, "windir") ||
    "C:\\Windows";
  return win32.join(root, "System32", "cmd.exe");
}

function buildChildEnvironment(
  env: StartEnvironment,
): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" || value === undefined) child[key] = value;
  }
  for (const key of Object.keys(child))
    if (key.toLowerCase() === "nodefaultcurrentdirectoryinexepath")
      delete child[key];
  child.NoDefaultCurrentDirectoryInExePath = "1";
  return child;
}

function absoluteCommandPath(
  command: string,
  cwd: string,
  windows: boolean,
): string {
  if (process.platform === "win32") return resolve(cwd, command);
  if (windows && isWindowsAbsolutePath(command)) return command;
  return resolve(cwd, command);
}

function isPathCommand(command: string): boolean {
  return command.includes("/") || command.includes("\\");
}

function nodeForShim(commandPath: string, env: StartEnvironment): string {
  const beside = join(dirname(commandPath), "node.exe");
  if (isRegularFile(beside)) return beside;
  const found = findProgram("node", env);
  if (found === null) throw notFoundError("node");
  return found;
}

/**
 * Plans one start, returning argv, the environment and the verbatim flag for
 * Bun.spawn, Bun.spawnSync or spawnSync. Programs are started by their full
 * path, and arguments arrive whole.
 */
export function planStart(
  command: string,
  args: readonly string[],
  env?: StartEnvironment,
): StartPlan {
  const environment = env ?? (process.env as StartEnvironment);
  const windows = platformOf(environment) === "win32";
  const cwd = cwdOf(environment);
  const childEnv = buildChildEnvironment(environment);

  let commandPath: string;
  if (isPathCommand(command)) {
    commandPath = absoluteCommandPath(command, cwd, windows);
  } else {
    const found = findProgram(command, environment);
    if (found === null) throw notFoundError(command);
    commandPath = found;
  }

  if (windows && /\.(?:cmd|bat)$/i.test(commandPath)) {
    const entry = resolveShimEntry(commandPath);
    if (entry !== null) {
      return {
        argv: [nodeForShim(commandPath, environment), entry, ...args],
        env: childEnv,
      };
    }
    if (!args.every((argument) => CMD_SAFE_ARGUMENT.test(argument)))
      throw new Error(
        `cannot start ${commandPath} with these arguments: the command file names no Node program, and the arguments are not all made of plain characters. Nothing was started.`,
      );
    return {
      argv: [
        resolveComspec(environment),
        "/d",
        "/s",
        "/c",
        `"${escapeForCmdShim(commandPath, args)}"`,
      ],
      env: childEnv,
      windowsVerbatimArguments: true,
    };
  }

  return { argv: [commandPath, ...args], env: childEnv };
}

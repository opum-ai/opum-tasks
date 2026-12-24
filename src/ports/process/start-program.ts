/**
 * adapters/start-program.ts — one lookup and one start plan for every program a command starts.
 *
 * Programs are started by their full path, and arguments arrive whole: a Windows command file that
 * names a Node program is started through that Node program, and any other command file runs through
 * cmd.exe only with arguments made of the plain character set below.
 */

import {
  accessSync,
  constants,
  lstatSync,
  readFileSync,
  statSync,
} from "node:fs";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  posix,
  resolve,
  win32,
} from "node:path";

/** The environment a lookup reads and a start receives. */
export type StartEnvironment = Record<string, string | undefined>;

/** How one program is started: the full argv, the environment, and the cmd.exe flag when used. */
export interface StartPlan {
  readonly argv: string[];
  readonly env: StartEnvironment;
  readonly windowsVerbatimArguments?: boolean;
}

/** Optional per-call settings; callers normally leave them unset. */
export interface StartOptions {
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const CMD_META = /([()\][%!^"`<>&|;, *?=])/g;
/** The only characters an argument may have when cmd.exe has to run a command file. */
const CMD_SAFE_ARGUMENT = /^[A-Za-z0-9 ._\-/\\:=,@]*$/;
/** Yarn's global command file names a second command file; more steps than this are not followed. */
const MAX_COMMAND_FILE_STEPS = 3;

const PROGRAM_CACHE = new Map<string, string>();
const MAX_CACHE_ENTRIES = 64;

function readEnv(env: StartEnvironment, name: string): string | undefined {
  const direct = env[name];
  if (typeof direct === "string") return direct;
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && typeof env[key] === "string")
      return env[key];
  }
  return undefined;
}

/** PATH under any spelling; PATH itself decides when several spellings are present. */
function pathValue(env: StartEnvironment): string | undefined {
  for (const key of ["PATH", "Path", "path"]) {
    const value = env[key];
    if (typeof value === "string") return value;
  }
  return readEnv(env, "PATH");
}

/** True only for a drive-rooted path (`C:\...`) or a UNC path (`\\server\share...`). */
function isStrictWindowsAbsolute(value: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value)
  );
}

function isAbsoluteFolder(entry: string, windows: boolean): boolean {
  if (windows) {
    if (isStrictWindowsAbsolute(entry)) return true;
    return process.platform !== "win32" && posix.isAbsolute(entry);
  }
  return posix.isAbsolute(entry);
}

function stripQuotes(entry: string): string {
  return entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')
    ? entry.slice(1, -1)
    : entry;
}

function pathDirectories(
  env: StartEnvironment,
  windows: boolean,
): readonly string[] {
  const raw = pathValue(env);
  if (raw === undefined) return [];
  const separator = windows ? ";" : delimiter;
  const directories: string[] = [];
  for (const part of raw.split(separator)) {
    const entry = windows ? stripQuotes(part) : part;
    if (entry === "" || entry === ".") continue;
    if (!isAbsoluteFolder(entry, windows)) continue;
    directories.push(entry);
  }
  return directories;
}

function windowsExtensions(env: StartEnvironment): readonly string[] {
  const raw = readEnv(env, "PATHEXT");
  return (raw ?? DEFAULT_PATHEXT)
    .split(";")
    .filter((extension) => extension.length > 0);
}

function matchingExtension(
  name: string,
  extensions: readonly string[],
): string | undefined {
  const upper = name.toUpperCase();
  return extensions.find((extension) =>
    upper.endsWith(extension.toUpperCase()),
  );
}

function suffixesFor(name: string, env: StartEnvironment): readonly string[] {
  const extensions = windowsExtensions(env);
  return matchingExtension(name, extensions) === undefined
    ? extensions
    : ["", ...extensions];
}

function isLinkOrFile(path: string): boolean {
  try {
    return !lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(candidate: string, windows: boolean): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (!windows) accessSync(candidate, constants.X_OK);
    return true;
  } catch (error) {
    // A program from the Windows store is a link that stat cannot follow, yet it starts.
    return (
      windows &&
      (error as NodeJS.ErrnoException).code !== "ENOENT" &&
      isLinkOrFile(candidate)
    );
  }
}

function remember(key: string, path: string): void {
  if (PROGRAM_CACHE.size >= MAX_CACHE_ENTRIES) {
    const oldest = PROGRAM_CACHE.keys().next().value;
    if (oldest !== undefined) PROGRAM_CACHE.delete(oldest);
  }
  PROGRAM_CACHE.set(key, path);
}

/**
 * Find a command on PATH and return its full path, or null. Only absolute PATH folders are read,
 * so the current folder counts only when it stands on PATH as an absolute path. On Windows the
 * PATHEXT extensions are tried in order and a name without an extension is never a hit.
 */
export function findProgram(
  name: string,
  env: StartEnvironment = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const windows = platform === "win32";
  const rawPath = pathValue(env) ?? "";
  const rawPathExt = windows
    ? (readEnv(env, "PATHEXT") ?? DEFAULT_PATHEXT)
    : "";
  const key = `${platform}\0${name}\0${rawPath}\0${rawPathExt}`;
  const cached = PROGRAM_CACHE.get(key);
  if (cached !== undefined) {
    if (isExecutableFile(cached, windows)) return cached;
    PROGRAM_CACHE.delete(key);
  }
  const suffixes = windows ? suffixesFor(name, env) : [""];
  for (const directory of pathDirectories(env, windows)) {
    for (const suffix of suffixes) {
      const candidate = join(directory, name + suffix);
      if (isExecutableFile(candidate, windows)) {
        remember(key, candidate);
        return candidate;
      }
    }
  }
  return null;
}

function executableNotFound(command: string): NodeJS.ErrnoException {
  const error = new Error(
    `Executable not found in $PATH: ${JSON.stringify(command)}`,
  ) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  return error;
}

const START_REFUSED = "START_REFUSED";

function startRefused(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = START_REFUSED;
  return error;
}

/** The sentence of a start that planStart refused, which says what to do; null for any other error. */
export function startRefusal(error: unknown): string | null {
  return error instanceof Error &&
    (error as NodeJS.ErrnoException).code === START_REFUSED
    ? error.message
    : null;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The quoted file that `body` starts with all its arguments, relative to the command file's folder. */
function namedFile(body: string, extension: string): string | null {
  const match = new RegExp(
    `"%(?:~dp0|dp0%)\\\\?([^"\\r\\n%]*${extension})"[ \\t]+%\\*`,
    "i",
  ).exec(body);
  return match?.[1] ?? null;
}

const NODE_ENTRY = '(?:\\.(?:c?js|mjs)|(?:^|\\\\)[^"\\r\\n%\\\\.]+)';

/** The Node program that a command file starts, and the command file that names it. */
interface NodeEntry {
  readonly entry: string;
  readonly commandFile: string;
}

/**
 * Read which Node program a command file starts. npm, pnpm and yarn name it relative to the command
 * file's own folder, and it is resolved from there, never from the current folder. Null when the
 * file names none or the named file does not exist.
 */
function resolveNodeEntry(commandPath: string): NodeEntry | null {
  let commandFile = commandPath;
  for (let step = 0; step < MAX_COMMAND_FILE_STEPS; step += 1) {
    const folder = dirname(commandFile);
    const npmTool = /^(npm|npx)\.cmd$/i.exec(basename(commandFile))?.[1];
    if (npmTool !== undefined) {
      const cli = join(
        folder,
        "node_modules",
        "npm",
        "bin",
        `${npmTool.toLowerCase()}-cli.js`,
      );
      if (isFile(cli)) return { entry: cli, commandFile };
    }
    let body: string;
    try {
      body = readFileSync(commandFile, "utf8");
    } catch {
      return null;
    }
    if (/\bnode(?:\.exe)?\b/i.test(body)) {
      const named = namedFile(body, NODE_ENTRY);
      if (named !== null) {
        const entry = join(folder, ...named.split("\\"));
        return isFile(entry) ? { entry, commandFile } : null;
      }
    }
    const next = namedFile(body, "\\.(?:cmd|bat)");
    if (next === null) return null;
    commandFile = join(folder, ...next.split("\\"));
  }
  return null;
}

/** `node.exe` beside the command file, as npm's own file does it, else the one on PATH. */
function nodeForEntry(
  commandFile: string,
  env: StartEnvironment,
): string | null {
  const beside = join(dirname(commandFile), "node.exe");
  return isFile(beside) ? beside : findProgram("node.exe", env, "win32");
}

function resolveComspec(env: StartEnvironment): string {
  const comspec = readEnv(env, "ComSpec");
  if (comspec !== undefined && isAbsoluteFolder(comspec, true)) return comspec;
  const rawRoot = readEnv(env, "SystemRoot") ?? readEnv(env, "windir");
  const root =
    rawRoot !== undefined && isStrictWindowsAbsolute(rawRoot)
      ? rawRoot
      : "C:\\Windows";
  return win32.join(root, "System32", "cmd.exe");
}

function escapeCommandToken(token: string): string {
  return win32.normalize(token).replace(CMD_META, "^$1");
}

function escapeArgumentToken(value: string, doubleEscape: boolean): string {
  let arg = `${value}`;
  arg = arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  arg = arg.replace(/(\\+)$/, "$1$1");
  arg = `"${arg}"`;
  arg = arg.replace(CMD_META, "^$1");
  if (doubleEscape) arg = arg.replace(CMD_META, "^$1");
  return arg;
}

function escapeForCmdShim(file: string, args: readonly string[]): string {
  const doubleEscape = /\.(?:bat|cmd)$/i.test(file);
  const tokens = [
    escapeCommandToken(file),
    ...args.map((arg) => escapeArgumentToken(arg, doubleEscape)),
  ];
  return tokens.join(" ");
}

function absoluteCommandPath(command: string, cwd: string): string {
  if (isAbsolute(command)) return command;
  if (process.platform !== "win32" && isStrictWindowsAbsolute(command))
    return command;
  return resolve(cwd, command);
}

/**
 * Plan one start for Bun.spawn or a synchronous spawn.
 *
 * A command without a slash or backslash is looked up with {@link findProgram} and a missing one
 * throws an Error with code `ENOENT` and Bun's own message. A command that is already a path is used
 * as it is, made absolute against the given cwd. The returned env is the given environment (or the
 * process's own) with `NoDefaultCurrentDirectoryInExePath=1` added.
 */
export function planStart(
  command: string,
  args: readonly string[],
  env?: StartEnvironment,
  options: StartOptions = {},
): StartPlan {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const baseEnv = env ?? process.env;
  const startEnv: StartEnvironment = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toLowerCase() !== "nodefaultcurrentdirectoryinexepath")
      startEnv[key] = value;
  }
  startEnv.NoDefaultCurrentDirectoryInExePath = "1";
  let commandPath: string;
  if (command.includes("/") || command.includes("\\")) {
    commandPath = absoluteCommandPath(command, options.cwd ?? process.cwd());
  } else {
    const found = findProgram(command, baseEnv, platform);
    if (found === null) throw executableNotFound(command);
    commandPath = found;
  }
  if (!windows || !/\.(?:cmd|bat)$/i.test(commandPath)) {
    return { argv: [commandPath, ...args], env: startEnv };
  }
  const named = resolveNodeEntry(commandPath);
  if (named !== null) {
    const node = nodeForEntry(named.commandFile, baseEnv);
    if (node === null) {
      throw startRefused(
        `cannot start ${commandPath}: it needs Node, and node.exe is neither beside it nor on PATH. Nothing was started. Install Node or put its folder on PATH.`,
      );
    }
    return { argv: [node, named.entry, ...args], env: startEnv };
  }
  if (!args.every((arg) => CMD_SAFE_ARGUMENT.test(arg))) {
    throw startRefused(
      `cannot start ${commandPath}: it names no Node program, and an argument has a character that would not arrive whole. Nothing was started. Install ${basename(commandPath).replace(/\.(?:cmd|bat)$/i, "")} with npm, pnpm, yarn or bun, or put its .exe on PATH.`,
    );
  }
  const comspec = resolveComspec(baseEnv);
  return {
    argv: [
      comspec,
      "/d",
      "/s",
      "/c",
      `"${escapeForCmdShim(commandPath, args)}"`,
    ],
    env: startEnv,
    windowsVerbatimArguments: true,
  };
}

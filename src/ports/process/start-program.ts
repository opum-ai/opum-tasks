/**
 * adapters/start-program.ts — one lookup and one start plan for every program a command starts.
 *
 * Programs are started by their full path, and arguments arrive whole: a Windows command file that
 * names a Node program is started through that Node program, and any other command file runs through
 * cmd.exe only with arguments made of the plain character set below.
 *
 * Programs are looked up outside the project: the nearest folder with `.git`, from the start folder
 * upwards and below home, or else the start folder itself. Started in home, above it or in the root
 * of a disk, only what lies directly in the start folder stays out. The `node_modules/.bin` of the
 * start folder and of every folder above it stays out too. Every step on the way to a program
 * counts, by its real path: linked folders, links and the files a command file names. Without a
 * start folder nothing starts. This program installed in the project may start Opum Context
 * installed there.
 */

import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  parse,
  posix,
  resolve,
  sep,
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

/** What the lookup reads besides the environment; the defaults are the real ones. */
export interface LookupPlace {
  /** The folder this program was started in. */
  readonly startFolder?: string;
  readonly home?: string;
  /** The file of the running program. */
  readonly self?: string;
}

/** Optional per-call settings; callers normally leave them unset. */
export interface StartOptions extends LookupPlace {
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const CMD_META = /([()\][%!^"`<>&|;, *?=])/g;
/** The only characters an argument may have when cmd.exe has to run a command file. */
const CMD_SAFE_ARGUMENT = /^[A-Za-z0-9 ._\-/\\:=,@]*$/;
/** Yarn's global command file names a second command file; more steps than this are not followed. */
const MAX_COMMAND_FILE_STEPS = 3;

/** The PATH as received, kept for our own programs and for hooks; no lookup reads it. */
const ORIGINAL_PATH = "OPUM_ORIGINAL_PATH";
const OUR_PROGRAM = /^(?:opum(?:-[a-z0-9-]+)?|lore|quest)$/;
/** The names under which Opum Context is started. */
const CONTEXT_COMMANDS: readonly string[] = ["opum-context", "lore"];
/** The git commands that can run one of the user's hooks, `core.fsmonitor` included. */
const HOOK_COMMANDS = new Set(
  "add check-ignore checkout commit diff fetch ls-files merge push read-tree status update-index update-ref write-tree".split(
    " ",
  ),
);
/** OTSK-769: settings for every Git start, whatever the repository's are: no file-system monitor (empty
 * reads as "off" in every Git version), no signature program in `log`, and no bare repository that is
 * found inside a project (Git 2.38 and later; older ones ignore the key). */
export const GIT_FIXED: readonly string[] = [
  "-c",
  "core.fsmonitor=",
  "-c",
  "log.showSignature=false",
  "-c",
  "safe.bareRepository=explicit",
];
/** Links on one way, and files behind one command file, are followed this far. */
const MOST_STEPS = 40;

export const FOLDER_GONE =
  "The current folder no longer exists. Change to another folder and try again.";

const WINDOWS = process.platform === "win32";
const STARTED_IN = currentFolder();

function currentFolder(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

function ownHome(): string {
  try {
    return homedir();
  } catch {
    return parse(process.execPath).root;
  }
}

function realPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function spelled(path: string): string {
  return WINDOWS ? path.toLowerCase() : path;
}

function isInside(path: string, folder: string): boolean {
  const outer = spelled(folder.endsWith(sep) ? folder : folder + sep);
  return spelled(path + sep).startsWith(outer);
}

interface Rule {
  readonly start: string;
  /** Null when only what lies directly in the start folder stays out. */
  readonly project: string | null;
  /** The project and the `.bin` folders: everything in them stays out. */
  readonly closed: readonly string[];
}

/** The rule for this start folder, or null when the folder is gone. */
function startRule(place: LookupPlace): Rule | null {
  const given = place.startFolder ?? STARTED_IN;
  const start = given === undefined ? null : realPath(given);
  if (start === null) return null;
  const home = realPath(place.home ?? ownHome());
  const reachesHome = (folder: string): boolean =>
    home !== null && isInside(home, folder);

  const closed: string[] = [];
  let repository: string | null = null;
  for (let folder = start; ; folder = dirname(folder)) {
    const bin = realPath(join(folder, "node_modules", ".bin"));
    if (bin !== null) closed.push(bin);
    if (repository === null && existsSync(join(folder, ".git")))
      repository = folder;
    if (dirname(folder) === folder) break;
  }

  if (reachesHome(start) || dirname(start) === start)
    return { start, project: null, closed };
  const project =
    repository !== null && !reachesHome(repository) ? repository : start;
  return { start, project, closed: [project, ...closed] };
}

/** True when the start folder can't be read or no longer exists. */
export function startFolderGone(place: LookupPlace = {}): boolean {
  return startRule(place) === null;
}

/** Judges each link on the way to a program or a PATH folder, and its end. */
function allowed(path: string, rule: Rule, program: boolean): boolean {
  const mayHold = (folder: string, last: boolean): boolean => {
    const real = realPath(folder);
    if (real === null || rule.closed.some((out) => isInside(real, out)))
      return false;
    return (
      !last || rule.project !== null || spelled(real) !== spelled(rule.start)
    );
  };
  const separators = WINDOWS ? /[\\/]/ : "/";
  let at = parse(path).root;
  const rest = path.slice(at.length).split(separators);
  for (let links = 0; rest.length > 0; ) {
    const next = resolve(at, rest.shift() ?? "");
    let target: string;
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        at = next;
        continue;
      }
    } catch {
      return false;
    }
    try {
      target = readlinkSync(next);
    } catch {
      // A program from the Windows store is a link that cannot be read.
      if (!WINDOWS || rest.length > 0) return false;
      // Where the target still resolves, it is judged too.
      const real = realPath(next);
      if (real !== null && !mayHold(program ? dirname(real) : real, true))
        return false;
      at = next;
      continue;
    }
    if (++links > MOST_STEPS || !mayHold(at, program && rest.length === 0))
      return false;
    const { root } = parse(target);
    at = resolve(at, root);
    rest.unshift(...target.slice(root.length).split(separators));
  }
  return mayHold(program ? dirname(at) : at, true);
}

/**
 * The files a command file names: absolute, relative, or with `%~dp0`, `%dp0%` or `%cd%`. A plain
 * word and a name with another variable are not read.
 */
function namedFiles(file: string, startFolder: string): readonly string[] {
  if (!/\.(?:cmd|bat)$/i.test(file)) return [];
  const node = resolveNodeEntry(file);
  const found = node === null ? [] : [node.entry];
  let body = "";
  try {
    body = readFileSync(file, "utf8");
  } catch {
    // The file itself decides.
  }
  for (const [word] of body.matchAll(/(?:"[^"\r\n]*"|[^\s"&|()<>,;=])+/g)) {
    const plain = word.replace(/"/g, "").replace(/^@?(?:\w+=)?/, "");
    const name = plain.replace(/^%cd%/i, ".");
    const below = name.replace(/^%(?:~dp0|dp0%)[\\/]*/i, "");
    if (below.includes("%") || !/[.\\/]/.test(name)) continue;
    const from = below === name ? startFolder : dirname(file);
    const path = resolve(from, below.split("\\").join(sep));
    for (const extension of ["", ".exe", ".cmd", ".bat", ".js"])
      if (isFile(path + extension)) found.push(path + extension);
  }
  return found;
}

/** Judges a file and all files that command files on the way name. */
function mayStart(file: string, rule: Rule): boolean {
  const steps = new Set([file]);
  for (const step of steps) {
    if (steps.size > MOST_STEPS || !allowed(step, rule, true)) return false;
    for (const named of namedFiles(step, rule.start)) steps.add(named);
  }
  return true;
}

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

/** The program to start or, when no hit may start, the folder of the first hit. */
interface Lookup {
  readonly path: string | null;
  readonly refusedIn: string | null;
}

function lookup(
  name: string,
  env: StartEnvironment,
  windows: boolean,
  rule: Rule,
): Lookup {
  const suffixes = windows ? suffixesFor(name, env) : [""];
  let refusedIn: string | null = null;
  for (const directory of pathDirectories(env, windows)) {
    for (const suffix of suffixes) {
      const candidate = join(directory, name + suffix);
      if (!isExecutableFile(candidate, windows)) continue;
      if (mayStart(candidate, rule))
        return { path: candidate, refusedIn: null };
      refusedIn ??= dirname(candidate);
    }
  }
  return { path: null, refusedIn };
}

/**
 * Find a command on PATH and return its full path, or null. Only absolute PATH folders are read,
 * and only hits outside the project count. On Windows the PATHEXT extensions are tried in order
 * and a name without an extension is never a hit.
 */
export function findProgram(
  name: string,
  env: StartEnvironment = process.env,
  platform: NodeJS.Platform = process.platform,
  place: LookupPlace = {},
): string | null {
  const rule = startRule(place);
  return rule === null
    ? null
    : lookup(name, env, platform === "win32", rule).path;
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

/** The error for a program without a hit that may start. */
function noProgram(
  name: string,
  refusedIn: string | null,
): NodeJS.ErrnoException {
  if (refusedIn === null) return executableNotFound(name);
  const next = CONTEXT_COMMANDS.includes(name)
    ? "install it globally with npm install -g @opum-ai/context, or run it with npx @opum-ai/context."
    : `install ${name} globally.`;
  return startRefused(
    `${name} was found only in ${refusedIn}, and Opum doesn't start programs from there; ${next}`,
  );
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

/** The script of `opum-context` from a `node_modules` between this program and its project. */
function partnerScript(rule: Rule, self: string): string | null {
  const { project } = rule;
  const own = realPath(self);
  if (project === null || own === null) return null;
  for (
    let folder = dirname(own);
    folder !== project && isInside(folder, project);
    folder = dirname(folder)
  ) {
    if (basename(folder) !== "node_modules") continue;
    const script = packageScript(folder, "@opum-ai/context", "opum-context");
    if (script !== null) return script;
  }
  return null;
}

function packageScript(
  modules: string,
  name: string,
  command: string,
): string | null {
  try {
    const root = realpathSync.native(join(modules, name));
    const manifest = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as { name?: unknown; bin?: Record<string, string> };
    const bin = manifest.bin?.[command];
    if (manifest.name !== name || bin === undefined) return null;
    const script = realpathSync.native(join(root, bin));
    return isInside(script, root) ? script : null;
  } catch {
    return null;
  }
}

/** Node: the one `beside` when it is there and may start, else the one on PATH. */
function findNode(
  env: StartEnvironment,
  windows: boolean,
  rule: Rule,
  beside?: string,
): string {
  if (beside !== undefined && isFile(beside) && mayStart(beside, rule))
    return beside;
  const found = lookup(windows ? "node.exe" : "node", env, windows, rule);
  if (found.path !== null) return found.path;
  if (found.refusedIn !== null) throw noProgram("node", found.refusedIn);
  throw executableNotFound("node");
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

/**
 * The PATH for hooks, from PATH and then the kept PATH: their folders outside the project, then
 * their other folders, then their relative and empty entries, each folder once.
 */
function hookPath(
  lists: readonly (string | undefined)[],
  windows: boolean,
  rule: Rule,
): string {
  const separator = windows ? ";" : delimiter;
  const seen = new Set<string>();
  const first: string[] = [];
  const later: string[] = [];
  const last: string[] = [];
  for (const list of lists)
    for (const part of list?.split(separator) ?? []) {
      const folder = windows ? stripQuotes(part) : part;
      const key = windows ? folder.toLowerCase() : folder;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!isAbsoluteFolder(folder, windows)) last.push(part);
      else (allowed(folder, rule, false) ? first : later).push(part);
    }
  return [...first, ...later, ...last].join(separator);
}

/**
 * The environment of a started program: PATH holds only allowed folders, or, for a git command
 * that can run a hook, the user's folders as {@link hookPath} orders them. Only our own programs
 * also get the PATH as received in OPUM_ORIGINAL_PATH.
 */
function childEnvironment(
  base: StartEnvironment,
  windows: boolean,
  rule: Rule,
  use: { readonly ownProgram: boolean; readonly userPath: boolean },
): StartEnvironment {
  const result: StartEnvironment = {};
  for (const [key, value] of Object.entries(base)) {
    const lower = key.toLowerCase();
    if (lower === "nodefaultcurrentdirectoryinexepath") continue;
    if (key !== ORIGINAL_PATH) result[key] = value;
  }
  const received = pathValue(base);
  // Set to nothing, it counts as not set.
  const original = base[ORIGINAL_PATH] || received;
  const cleaned = pathDirectories(base, windows)
    .filter((folder) => allowed(folder, rule, false))
    .join(windows ? ";" : delimiter);
  const keys = Object.keys(result).filter(
    (key) => (windows ? key.toUpperCase() : key) === "PATH",
  );
  const kept = ["PATH", "Path", "path"].find((key) => keys.includes(key));
  const value = use.userPath
    ? hookPath([received, original], windows, rule)
    : cleaned;
  for (const key of keys) delete result[key];
  const [first] = keys;
  if (first !== undefined) result[kept ?? first] = value;
  if (use.ownProgram && original !== undefined)
    result[ORIGINAL_PATH] = original;
  // cmd.exe then finds a bare name on PATH only.
  result.NoDefaultCurrentDirectoryInExePath = "1";
  return result;
}

/** The subcommand of a git argument list, after `-C <folder>` and other options. */
function gitCommandOf(args: readonly string[]): string {
  let index = 0;
  while (args[index]?.startsWith("-"))
    index += args[index] === "-C" || args[index] === "-c" ? 2 : 1;
  return args[index] ?? "";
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
 * A command without a slash or backslash is looked up with {@link findProgram}; one that is missing
 * everywhere throws an Error with code `ENOENT` and Bun's own message, and one found only in the
 * project throws a refusal that says so. A command that is already a path is used as it is, made
 * absolute against the given cwd. The returned env is the given environment (or the process's own)
 * with the PATH of {@link childEnvironment}.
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
  const rule = startRule(options);
  if (rule === null) throw startRefused(FOLDER_GONE);
  const name = basename(command).replace(/\.(?:exe|cmd|bat)$/i, "");
  const startEnv = childEnvironment(baseEnv, windows, rule, {
    ownProgram: OUR_PROGRAM.test(name),
    userPath: name === "git" && HOOK_COMMANDS.has(gitCommandOf(args)),
  });
  let commandPath: string;
  if (command.includes("/") || command.includes("\\")) {
    commandPath = absoluteCommandPath(command, options.cwd ?? process.cwd());
  } else {
    const script = CONTEXT_COMMANDS.includes(command)
      ? partnerScript(rule, options.self ?? process.execPath)
      : null;
    if (script !== null) {
      const node = findNode(baseEnv, windows, rule);
      return { argv: [node, script, ...args], env: startEnv };
    }
    const found = lookup(command, baseEnv, windows, rule);
    if (found.path === null) throw noProgram(command, found.refusedIn);
    commandPath = found.path;
  }
  if (!windows || !/\.(?:cmd|bat)$/i.test(commandPath)) {
    return { argv: [commandPath, ...args], env: startEnv };
  }
  const named = resolveNodeEntry(commandPath);
  if (named !== null) {
    let node: string;
    try {
      const beside = join(dirname(named.commandFile), "node.exe");
      node = findNode(baseEnv, windows, rule, beside);
    } catch (error) {
      if (startRefusal(error) !== null) throw error;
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

// OTSK-709 / DEC-317 (a70): prove from a clean install that every command the
// shipped skills, the managed blocks for every target, and the README name is
// found by the command a user actually has.
//
// Two arms, each installed into an empty prefix from local tarballs with PATH
// limited to that prefix, node and git:
//
// - Arm A installs only @opum-ai/tasks (plus its required dependencies and the
//   host platform package). `quest` must be absent, and every command in the
//   texts must answer through `opum-tasks`.
// - Arm B exposes only @opum-ai/quest (the alias package, with the module it
//   depends on installed but its `opum-tasks` shim hidden). `opum-tasks` must
//   be absent, the fallback line in each text is read and applied, and every
//   command must answer through `quest`.
//
// The host platform package must carry this commit's inputs: when the committed
// binary does not (it belongs to another commit or the working tree is dirty),
// it is built from this source tree for the proof; the output says so. The
// guides each arm prints are read as sources too, with every named command
// checked against that arm's program.

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  cp,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { commandContract, readCommands } from "./command-words.mjs";
import { buildInputMarker, workingTreeDrift } from "./build-input-digest.mjs";
import { REGISTRY_PINS } from "./qualification/registry-visibility.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const rootPackage = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
);
const hostTarget = `${process.platform}-${process.arch}`;
const FALLBACK =
  "If `opum-tasks` is not found, use `quest` in its place: that is the command name of the older package, `@opum-ai/quest`.";
const README_FALLBACK =
  "If you have the older package `@opum-ai/quest`, its command name is `quest`.";
// DEC-317 Ruling 8: the sentence naming all three spellings of migrate or init
// is allowed exactly as ruled, by exact text -- never by a pattern. The wrapped
// form is the workspace guide's own line break.
const RULED_THREE_COMMAND_PHRASES = [
  "`opum-tasks init` (or `opum tasks init`, or `quest init`)",
  "`opum-tasks init` (or `opum tasks init`,\nor `quest init`)",
  "`opum-tasks migrate` (or `opum tasks migrate`, or `quest migrate`)",
  "`opum-tasks migrate` (or `opum tasks migrate`,\nor `quest migrate`)",
];
// Fixed control: the extractor must read at least this many command
// occurrences from the shipped texts, or it is a proof that proved nothing.
const MINIMUM_COMMANDS = 60;
const TARGETS = ["claude", "codex", "antigravity"];
// Every started process carries a time limit, so a hung child fails the proof
// instead of stalling it.
const COMMAND_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 300_000;

function findOnPath(name, pathValue = process.env.PATH ?? "") {
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
      : [""];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Keep looking.
      }
    }
  }
  return null;
}

const BUN = process.versions.bun
  ? process.execPath
  : (findOnPath("bun", process.env.PATH) ?? "bun");

function spawn(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    ...options,
  });
  if (result.error) {
    throw new Error(`${command} could not run: ${result.error.message}`);
  }
  return result;
}

function must(command, args, options = {}) {
  const result = spawn(command, args, options);
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout || "").trim()}`,
    );
  }
  return result.stdout;
}

const nodePath = findOnPath("node", process.env.PATH);
if (!nodePath) throw new Error("node is required on PATH for the proof.");
const gitPath = findOnPath("git", process.env.PATH);
if (!gitPath) throw new Error("git is required on PATH for the proof.");

const work = await mkdtemp(join(tmpdir(), "opum-tasks-command-names-"));
const packDir = join(work, "pack");
const npmCache = join(work, "npm-cache");
const home = join(work, "home");
const tarballs = [];
// PATH is limited to the arm's prefix, node and git -- not the directories
// those two live in, which can carry other commands of their own (a host's
// globally installed `quest`, for one).
const toolsDir = join(work, "tools");

async function pack(directory) {
  const stdout = must(
    "npm",
    [
      "pack",
      "--json",
      "--ignore-scripts",
      "--pack-destination",
      packDir,
      "--cache",
      npmCache,
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        HOME: home,
        NPM_CONFIG_UPDATE_NOTIFIER: "false",
      },
    },
  );
  const parsed = JSON.parse(stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  const file = join(packDir, basename(entry.filename));
  tarballs.push(file);
  return file;
}

/** Node-style package resolution from `fromDir`, following symlinks. */
function findPackageDirectory(name, fromDir) {
  let dir = fromDir;
  while (true) {
    const nodeModules = join(dir, "node_modules");
    const candidate =
      basename(dir) === "node_modules"
        ? join(dir, name)
        : join(nodeModules, name);
    if (existsSync(join(candidate, "package.json"))) {
      return realpathSync(candidate);
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Every runtime dependency of the packed root package, resolved from the
 * repository's installed tree. They are packed as local tarballs so npm can
 * install the root package into an empty prefix without the network.
 */
function dependencyDirectories() {
  const found = new Map();
  const visit = (pkgDir) => {
    const manifest = JSON.parse(
      readFileSync(join(pkgDir, "package.json"), "utf8"),
    );
    const key = `${manifest.name}@${manifest.version}`;
    if (found.has(key)) return;
    found.set(key, pkgDir);
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      const dir = findPackageDirectory(dep, pkgDir);
      if (!dir) {
        throw new Error(
          `could not find installed dependency ${dep} required by ${manifest.name}; run bun install first`,
        );
      }
      visit(dir);
    }
  };
  for (const dep of Object.keys(rootPackage.dependencies ?? {})) {
    const dir = findPackageDirectory(dep, root);
    if (!dir) {
      throw new Error(
        `could not find installed dependency ${dep}; run bun install first`,
      );
    }
    visit(dir);
  }
  return [...found.values()];
}

async function installArm(name, expected, hidden, packages) {
  const prefix = join(work, `prefix-${name}`);
  await mkdir(prefix, { recursive: true });
  const install = spawn(
    "npm",
    [
      "install",
      "-g",
      "--prefix",
      prefix,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      "--offline",
      "--cache",
      npmCache,
      ...packages,
      ...REGISTRY_PINS,
    ],
    {
      cwd: work,
      env: {
        ...process.env,
        HOME: home,
        NPM_CONFIG_UPDATE_NOTIFIER: "false",
      },
    },
  );
  if (install.status !== 0) {
    throw new Error(
      `npm install (${name}) exited ${install.status}: ${(install.stderr || "").trim()}`,
    );
  }
  const binDir = process.platform === "win32" ? prefix : join(prefix, "bin");
  const binEntries = await readdir(binDir, { withFileTypes: true });
  const bareName = (entryName) => entryName.replace(/\.(?:cmd|ps1|bat)$/iu, "");
  // The alias package is the only package that may provide `quest`. Check what
  // the installed packages brought BEFORE hiding anything, so "quest absent"
  // cannot pass only because this loop deleted a command another package
  // shipped.
  if (expected !== "quest" && hidden === "quest") {
    const brought = binEntries.filter(
      (entry) => bareName(entry.name) === "quest",
    );
    if (brought.length > 0) {
      throw new Error(
        `${name}: the installed packages brought ${hidden} (${brought
          .map((entry) => entry.name)
          .join(
            ", ",
          )}), but only the @opum-ai/quest alias package may provide it`,
      );
    }
  }
  for (const entry of binEntries) {
    const bare = bareName(entry.name);
    const path = join(binDir, entry.name);
    if (process.platform === "win32" && entry.isDirectory()) continue;
    if (bare !== expected) await rm(path, { recursive: true, force: true });
  }
  const pathValue = [binDir, toolsDir].join(delimiter);
  const env = {
    PATH: pathValue,
    HOME: home,
    TMPDIR: work,
    LANG: "C",
    OPUM_TASKS_AGENT_PLUGINS: "off",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  if (process.platform === "win32") {
    env.PATHEXT = process.env.PATHEXT ?? "";
    env.SystemRoot = process.env.SystemRoot ?? "";
  }
  const executable = findOnPath(expected, pathValue);
  if (!executable) {
    throw new Error(`${name}: ${expected} is not on the restricted PATH`);
  }
  const hiddenPath = findOnPath(hidden, pathValue);
  if (hiddenPath) {
    throw new Error(
      `${name}: ${hidden} must be absent from PATH but was found at ${hiddenPath}`,
    );
  }
  const hiddenSpawn = spawnSync(hidden, ["--version"], {
    cwd: work,
    env,
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
  });
  if (!hiddenSpawn.error) {
    throw new Error(
      `${name}: ${hidden} could be started although it should be absent`,
    );
  }
  const version = spawn(executable, ["--version"], {
    cwd: work,
    env,
  });
  if (version.status !== 0) {
    throw new Error(
      `${name}: ${expected} --version exited ${version.status}: ${(version.stderr || "").trim()}`,
    );
  }
  const workspace = join(work, `workspace-${name}`);
  await mkdir(workspace, { recursive: true });
  must("git", ["init", "-q"], { cwd: workspace, env });
  must(
    executable,
    [
      "init",
      "--name",
      "Command Names Proof",
      "--task-id-prefix",
      "CNP",
      "--skill-source",
      "none",
      "--json",
    ],
    { cwd: workspace, env },
  );
  return {
    name,
    prefix,
    binDir,
    executable,
    env,
    workspace,
    command: expected,
  };
}

/** The command contract the installed program itself reports. */
function installedContract(arm) {
  const json = (args) =>
    JSON.parse(
      must(arm.executable, [...args, "--json"], {
        cwd: arm.workspace,
        env: arm.env,
      }),
    ).data;
  const entries = json(["manifest"])?.commands;
  if (!Array.isArray(entries)) {
    throw new Error("manifest has no commands array");
  }
  const guides = json(["instructions", "--list"]).guides.map(
    (guide) => guide.name,
  );
  const usages = [];
  for (const path of commandContract(entries, [], guides).paths) {
    for (const entry of json(["help", ...path.split(" ")]).commands) {
      usages.push(entry.usage);
    }
  }
  return commandContract(entries, usages, guides);
}

async function managedBlocks(arm) {
  const blocks = [];
  for (const target of TARGETS) {
    const dir = join(work, `block-${arm.name}-${target}`);
    await mkdir(dir, { recursive: true });
    must("git", ["init", "-q"], { cwd: dir, env: arm.env });
    const init = spawn(
      arm.executable,
      [
        "init",
        "--name",
        "Command Names Proof",
        "--task-id-prefix",
        "CNP",
        "--agent-instructions",
        "--target",
        target,
        "--skill-source",
        "none",
        "--json",
      ],
      { cwd: dir, env: arm.env },
    );
    if (init.status !== 0) {
      throw new Error(
        `${arm.command} init --target ${target} exited ${init.status}: ${(init.stderr || "").trim()}`,
      );
    }
    const file =
      target === "claude"
        ? "CLAUDE.md"
        : target === "antigravity"
          ? "GEMINI.md"
          : "AGENTS.md";
    const content = await readFile(join(dir, file), "utf8");
    const match = content.match(
      /<!-- quest:agent-instructions:begin -->[\s\S]*?<!-- quest:agent-instructions:end -->/u,
    );
    if (!match) {
      throw new Error(
        `${arm.command} init --target ${target} wrote no managed block`,
      );
    }
    blocks.push({
      source: `managed block (${target})`,
      text: match[0],
    });
  }
  return blocks;
}

function installedTasksDirectory(arm) {
  const candidates = [
    join(arm.prefix, "lib", "node_modules", "@opum-ai", "tasks"),
    join(arm.prefix, "node_modules", "@opum-ai", "tasks"),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "package.json"))) return candidate;
  }
  throw new Error(`${arm.name}: installed @opum-ai/tasks not found`);
}

async function fixedSources(arm) {
  return [
    {
      source: "plugin/skills/tasks/SKILL.md",
      text: await readFile(
        join(root, "plugin", "skills", "tasks", "SKILL.md"),
        "utf8",
      ),
    },
    {
      source: "plugin/skills/migrate-from-backlog/SKILL.md",
      text: await readFile(
        join(root, "plugin", "skills", "migrate-from-backlog", "SKILL.md"),
        "utf8",
      ),
    },
    ...(await managedBlocks(arm)),
    {
      source: "README.md",
      text: await readFile(
        join(installedTasksDirectory(arm), "README.md"),
        "utf8",
      ),
    },
  ];
}

/**
 * Every guide the installed program lists, printed by that same program. The
 * text follows the name the program was started under, so its commands are
 * expected under this arm's command.
 */
function installedGuides(arm) {
  const listed = JSON.parse(
    must(arm.executable, ["instructions", "--list", "--json"], {
      cwd: arm.workspace,
      env: arm.env,
    }),
  ).data?.guides;
  if (!Array.isArray(listed) || listed.length === 0) {
    throw new Error(`${arm.command} instructions --list listed no guides`);
  }
  const guides = [];
  for (const entry of listed) {
    const name = entry?.name;
    if (typeof name !== "string" || name.length === 0) {
      throw new Error(
        `${arm.command} instructions --list listed a guide with no name`,
      );
    }
    const result = spawn(arm.executable, ["instructions", name, "--json"], {
      cwd: arm.workspace,
      env: arm.env,
    });
    if (result.status !== 0) {
      throw new Error(
        `${arm.command} instructions ${name} exited ${result.status}: ${(result.stderr || result.stdout || "").trim()}`,
      );
    }
    let content;
    try {
      content = JSON.parse(result.stdout).data?.content;
    } catch {
      content = undefined;
    }
    if (typeof content !== "string" || content.length === 0) {
      throw new Error(
        `${arm.command} instructions ${name} printed no guide content`,
      );
    }
    guides.push({
      source: `guide (${name})`,
      text: content,
      programName: arm.command,
    });
  }
  if (guides.length !== listed.length) {
    throw new Error(
      `${arm.command}: read ${guides.length} guides, but instructions --list listed ${listed.length}`,
    );
  }
  return guides;
}

function extractCommands(source, text, contract, programName = "opum-tasks") {
  const commands = [];
  const violations = [];
  let withoutFallback = text
    .replaceAll(FALLBACK, "")
    .replaceAll(README_FALLBACK, "");
  for (const phrase of RULED_THREE_COMMAND_PHRASES) {
    withoutFallback = withoutFallback.replaceAll(phrase, "");
  }
  const spans = [];
  const compact = (value) => value.replace(/\s+/gu, " ").trim();
  // Inline code may wrap across lines; a triple-backtick fence is not an
  // inline span, so spans adjacent to another backtick are left to the
  // line-based pass below.
  for (const match of withoutFallback.matchAll(/(?<!`)`([^`]+)`(?!`)/gu)) {
    spans.push(compact(match[1]));
  }
  const lines = withoutFallback.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    let raw = lines[index];
    while (raw.trimEnd().endsWith("\\") && index + 1 < lines.length) {
      index += 1;
      raw = `${raw.trimEnd().slice(0, -1)} ${lines[index]}`;
    }
    const trimmed = raw.trim();
    const line = trimmed.startsWith("$ ") ? trimmed.slice(2).trim() : trimmed;
    if (line.startsWith("opum-tasks ") || line.startsWith("quest ")) {
      spans.push(compact(line));
    }
  }
  for (const span of spans) {
    const match = /^(opum-tasks|quest)\s+(.+)$/u.exec(span);
    if (!match) continue;
    for (const parsed of readCommands(match[2], contract)) {
      const name = parsed.name ?? match[1];
      if (name !== programName) {
        violations.push(
          `${source}: command named ${name}, expected ${programName}: ${span}`,
        );
      }
      // A command that is not in the manifest at all is reported by `validate`.
      if (parsed.refusal && contract.paths.has(parsed.path)) {
        violations.push(`${source}: ${parsed.refusal}: ${span}`);
      }
      commands.push({ source, ...parsed, name });
    }
  }
  return { commands, violations };
}

function validate(arm, label, sources, contract) {
  const known = contract.paths;
  const commands = [];
  const violations = [];
  const perSource = [];
  for (const { source, text, programName } of sources) {
    const extracted = extractCommands(source, text, contract, programName);
    commands.push(...extracted.commands);
    violations.push(...extracted.violations);
    perSource.push({ source, count: extracted.commands.length });
    if (extracted.commands.length === 0) {
      throw new Error(`${label}: no commands read from ${source}`);
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `${label}: commands fail the naming rule:\n${violations.join("\n")}`,
    );
  }
  if (commands.length < MINIMUM_COMMANDS) {
    throw new Error(
      `${label}: read ${commands.length} commands, below the minimum of ${MINIMUM_COMMANDS}`,
    );
  }
  const unique = new Map();
  for (const command of commands) {
    if (!unique.has(command.path)) unique.set(command.path, command.words);
  }
  const failures = [];
  for (const [path, words] of unique) {
    if (!known.has(path)) {
      failures.push(
        `${label}: ${arm.command} ${words.join(" ")} is not a command in the manifest`,
      );
      continue;
    }
    const result = spawn(arm.executable, ["help", ...words], {
      cwd: arm.workspace,
      env: arm.env,
    });
    if (result.status !== 0) {
      failures.push(
        `${label}: ${arm.command} help ${words.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout || "").trim().split("\n")[0]}`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `${label}: commands that were not found:\n${failures.join("\n")}`,
    );
  }
  return {
    commands: commands.length,
    unique: unique.size,
    perSource,
    paths: [...unique.keys()],
  };
}

function applyFallback(sources, arm) {
  const aliases = new Set();
  for (const { source, text } of sources) {
    const readme = source === "README.md";
    const expected = readme ? README_FALLBACK : FALLBACK;
    if (!text.includes(expected)) {
      throw new Error(`${source} is missing the fallback line`);
    }
    const match = readme
      ? /If you have the older package `@opum-ai\/quest`, its command name is `([a-z0-9-]+)`\./u.exec(
          text,
        )
      : /If `opum-tasks` is not found, use `([a-z0-9-]+)` in its place: that is the command name of the older package, `@opum-ai\/quest`\./u.exec(
          text,
        );
    if (!match || match[0] !== expected) {
      throw new Error(`${source} carries an unexpected fallback line`);
    }
    const alias = match[1];
    if (alias !== arm.command) {
      throw new Error(
        `${source} fallback names ${alias}, but this arm installed ${arm.command}`,
      );
    }
    aliases.add(alias);
  }
  return [...aliases];
}

let failed = false;
try {
  await mkdir(packDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(toolsDir, { recursive: true });
  for (const [name, target] of [
    [process.platform === "win32" ? "node.exe" : "node", nodePath],
    [process.platform === "win32" ? "git.exe" : "git", gitPath],
  ]) {
    await symlink(target, join(toolsDir, name));
  }

  const platformDirectory = join(root, "npm", `tasks-${hostTarget}`);
  const executableName =
    process.platform === "win32" ? "opum-tasks.exe" : "opum-tasks";
  const committedBinary = join(platformDirectory, "bin", executableName);
  const committedHelp = existsSync(committedBinary)
    ? spawnSync(committedBinary, ["help", "init", "--plain"], {
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
      })
    : null;
  const committedManifest = existsSync(committedBinary)
    ? spawnSync(committedBinary, ["manifest", "--json"], {
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
      })
    : null;
  let committedBuildInputs = null;
  if (committedManifest?.status === 0) {
    try {
      committedBuildInputs =
        JSON.parse(committedManifest.stdout)?.data?.buildInputs ?? null;
    } catch {
      committedBuildInputs = null;
    }
  }
  let expectedBuildInputs = null;
  try {
    if (workingTreeDrift({ directory: root }).length === 0) {
      expectedBuildInputs = buildInputMarker({
        directory: root,
        commit: "HEAD",
      });
    }
  } catch {
    expectedBuildInputs = null;
  }
  const committedIsCurrent =
    committedHelp?.status === 0 &&
    (committedHelp.stdout || "").includes("opum-tasks init") &&
    committedBuildInputs !== null &&
    committedBuildInputs === expectedBuildInputs;
  const onTag =
    process.env.GITHUB_REF_TYPE === "tag" ||
    (process.env.GITHUB_REF ?? "").startsWith("refs/tags/") ||
    spawnSync(gitPath, ["describe", "--tags", "--exact-match", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      timeout: COMMAND_TIMEOUT_MS,
    }).status === 0;
  let packedPlatformDirectory = platformDirectory;
  if (!committedIsCurrent) {
    if (onTag) {
      throw new Error(
        `on a release tag the committed npm/tasks-${hostTarget} program must be current; refusing to replace it with a source build`,
      );
    }
    packedPlatformDirectory = join(work, "platform-package");
    await mkdir(join(packedPlatformDirectory, "bin"), { recursive: true });
    await cp(
      join(platformDirectory, "package.json"),
      join(packedPlatformDirectory, "package.json"),
    );
    if (existsSync(join(platformDirectory, "LICENSE"))) {
      await cp(
        join(platformDirectory, "LICENSE"),
        join(packedPlatformDirectory, "LICENSE"),
      );
    }
    const binary = join(packedPlatformDirectory, "bin", executableName);
    // The program does not load configuration from the current folder.
    const built = spawnSync(
      BUN,
      [
        "build",
        "--compile",
        "--no-compile-autoload-bunfig",
        "--no-compile-autoload-dotenv",
        `--target=bun-${hostTarget}`,
        `--define=__OPUM_TASKS_BUILD_VERSION__=${JSON.stringify(rootPackage.version)}`,
        "src/cli/main.ts",
        `--outfile=${binary}`,
      ],
      { cwd: root, stdio: "inherit", timeout: BUILD_TIMEOUT_MS },
    );
    if (built.status !== 0) {
      throw new Error("could not build the host platform binary from source");
    }
    console.log(
      `platform program: built from source (npm/tasks-${hostTarget} committed binary was not built from this commit's inputs)`,
    );
  } else {
    console.log(`platform program: committed npm/tasks-${hostTarget} binary`);
  }

  const rootTarball = await pack(root);
  const platformTarball = await pack(packedPlatformDirectory);
  const aliasTarball = await pack(join(root, "npm", "quest-alias"));
  const dependencyTarballs = [];
  for (const dir of dependencyDirectories()) {
    dependencyTarballs.push(await pack(dir));
  }

  const armA = await installArm("tasks", "opum-tasks", "quest", [
    rootTarball,
    platformTarball,
    ...dependencyTarballs,
  ]);
  const sourcesA = [...(await fixedSources(armA)), ...installedGuides(armA)];
  const resultA = validate(
    armA,
    "arm A (@opum-ai/tasks)",
    sourcesA,
    installedContract(armA),
  );
  console.log(
    `arm A (@opum-ai/tasks): ${resultA.commands} commands (${resultA.unique} distinct) across ${resultA.perSource.length} sources, all found; quest absent`,
  );

  const armB = await installArm("alias", "quest", "opum-tasks", [
    aliasTarball,
    rootTarball,
    platformTarball,
    ...dependencyTarballs,
  ]);
  const fixedB = await fixedSources(armB);
  const aliases = applyFallback(fixedB, armB);
  const sourcesB = [...fixedB, ...installedGuides(armB)];
  const resultB = validate(
    armB,
    `arm B (${aliases.map((one) => `@opum-ai/${one}`).join(", ")})`,
    sourcesB,
    installedContract(armB),
  );
  console.log(
    `arm B (@opum-ai/quest): fallback applied (${aliases.join(", ")}); ${resultB.commands} commands (${resultB.unique} distinct) across ${resultB.perSource.length} sources, all found; opum-tasks absent`,
  );
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : String(error));
} finally {
  await Promise.all(tarballs.map((file) => rm(file, { force: true })));
  await rm(work, { recursive: true, force: true });
}
if (failed) process.exit(1);

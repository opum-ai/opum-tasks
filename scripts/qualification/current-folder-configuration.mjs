import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { markerForBuild } from "../build-input-digest.mjs";
import { deriveBuildVersion } from "../derive-build-version.ts";
import { spawnTarget } from "./spawn-target.mjs";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const COMMAND_TIMEOUT_MS = 300_000;
const TAR_TIMEOUT_MS = 300_000;
const NODE = Bun.which("node") ?? "node";
const TASK_STORE_VARIABLE = "OPUM_TASKS_TASK_STORE";

export class CurrentFolderUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CurrentFolderUsageError";
  }
}

export function nativeTarget() {
  return `${process.platform}-${process.arch}`;
}

export function parseArguments(argv, options = {}) {
  const env = options.env ?? process.env;
  const host = options.host ?? nativeTarget();
  let target;
  let program;
  let carryBuildDigest = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--program") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new CurrentFolderUsageError("--program requires a path");
      }
      program = value;
      index += 1;
      continue;
    }
    if (argument === "--carry-build-digest") {
      carryBuildDigest = true;
      continue;
    }
    if (argument.startsWith("--")) {
      throw new CurrentFolderUsageError(`unknown option ${argument}`);
    }
    if (target !== undefined) {
      throw new CurrentFolderUsageError(
        `unexpected argument ${argument}: give one target`,
      );
    }
    target = argument;
  }
  if (target === undefined) target = env.QUEST_QUALIFICATION_TARGET;
  if (target === undefined || target.length === 0) {
    throw new CurrentFolderUsageError(
      "a target is required, for example linux-x64",
    );
  }
  if (target !== host) {
    throw new CurrentFolderUsageError(
      `target ${target} is not this host (${host})`,
    );
  }
  return { target, program, carryBuildDigest };
}

function packedEntry(result) {
  return Array.isArray(result) ? result[0] : Object.values(result)[0];
}

function runTool(file, args, options = {}) {
  const { executable, argv, verbatim } = spawnTarget(file, args);
  const result = spawnSync(executable, argv, {
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    timeout: COMMAND_TIMEOUT_MS,
    ...options,
    ...(verbatim ? { windowsVerbatimArguments: true } : {}),
  });
  if (result.error) throw result.error;
  return result;
}

function mustRun(file, args, options = {}) {
  const result = runTool(file, args, options);
  if (result.status !== 0) {
    throw new Error(
      `${file} ${args.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout || "").trim()}`,
    );
  }
  return result;
}

async function packPackage(directory, { packDirectory, cacheDirectory }) {
  const result = mustRun(
    "npm",
    [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      packDirectory,
      "--cache",
      cacheDirectory,
    ],
    {
      cwd: directory,
      env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: "false" },
    },
  );
  const entry = packedEntry(JSON.parse(result.stdout));
  if (!entry?.filename) {
    throw new Error(`npm pack in ${directory} reported no archive`);
  }
  return join(packDirectory, entry.filename);
}

async function unpackTarball(tarball, destination) {
  await mkdir(destination, { recursive: true });
  const { executable, argv, verbatim } = spawnTarget("tar", [
    "-xzf",
    tarball,
    "-C",
    destination,
  ]);
  const result = spawnSync(executable, argv, {
    encoding: "utf8",
    timeout: TAR_TIMEOUT_MS,
    ...(verbatim ? { windowsVerbatimArguments: true } : {}),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `tar could not unpack ${tarball}: ${(result.stderr || result.stdout || "").trim()}`,
    );
  }
}

export async function installPackedProgram({
  target,
  work,
  program,
  rootDirectory = root,
}) {
  const packDirectory = join(work, "pack");
  const cacheDirectory = join(work, "cache");
  const installDirectory = join(work, "install");
  await mkdir(packDirectory, { recursive: true });
  await mkdir(cacheDirectory, { recursive: true });
  await mkdir(installDirectory, { recursive: true });

  const rootTarball = await packPackage(rootDirectory, {
    packDirectory,
    cacheDirectory,
  });
  const platformDirectory = join(rootDirectory, "npm", `tasks-${target}`);
  const platformTarball = await packPackage(platformDirectory, {
    packDirectory,
    cacheDirectory,
  });

  await unpackTarball(rootTarball, installDirectory);
  const platformWork = join(work, "platform");
  await unpackTarball(platformTarball, platformWork);
  const moduleDirectory = join(
    installDirectory,
    "package",
    "node_modules",
    "@opum-ai",
    `tasks-${target}`,
  );
  await mkdir(join(installDirectory, "package", "node_modules", "@opum-ai"), {
    recursive: true,
  });
  await cp(join(platformWork, "package"), moduleDirectory, {
    recursive: true,
  });

  const executableName =
    process.platform === "win32" ? "opum-tasks.exe" : "opum-tasks";
  const packedProgram = join(moduleDirectory, "bin", executableName);
  if (program !== undefined) {
    await copyFile(resolve(program), packedProgram);
    if (process.platform !== "win32") await chmod(packedProgram, 0o755);
  }
  const launcher = join(installDirectory, "package", "bin", "opum-tasks.cjs");
  return { packedProgram, launcher };
}

export function controlDefines(rootDirectory, rootPackage, carryBuildDigest) {
  const describeLong = spawnSync("git", ["describe", "--tags", "--long"], {
    cwd: rootDirectory,
    encoding: "utf8",
  });
  const releaseBuild = process.env.QUEST_RELEASE_BUILD === "1";
  const buildVersion = deriveBuildVersion({
    baseVersion: rootPackage.version,
    describeLong: describeLong.status === 0 ? describeLong.stdout.trim() : null,
    releaseBuild,
  });
  const defines = [
    `--define=__OPUM_TASKS_BUILD_VERSION__=${JSON.stringify(buildVersion)}`,
  ];
  if (carryBuildDigest) {
    const marker = markerForBuild({
      directory: rootDirectory,
      bunVersion: Bun.version,
      carryBuildDigest,
      releaseBuild,
      foreignRuntime: Boolean(process.env.QUEST_BUN_TARGETS_DIR),
      foreignCompiler: false,
      warn: () => {},
    });
    if (marker !== null) {
      defines.push(
        `--define=__OPUM_TASKS_BUILD_INPUTS__=${JSON.stringify(marker)}`,
      );
    }
  }
  return defines;
}

export async function buildControlProgram({
  target,
  work,
  rootDirectory = root,
  carryBuildDigest = false,
}) {
  const rootPackage = JSON.parse(
    await readFile(join(rootDirectory, "package.json"), "utf8"),
  );
  const executableName =
    process.platform === "win32" ? "opum-tasks.exe" : "opum-tasks";
  const output = join(work, "control", executableName);
  await mkdir(dirname(output), { recursive: true });
  const args = [
    "build",
    "--compile",
    "--compile-autoload-bunfig",
    "--compile-autoload-dotenv",
    `--target=bun-${target}`,
    ...controlDefines(rootDirectory, rootPackage, carryBuildDigest),
    "src/cli/main.ts",
    `--outfile=${output}`,
  ];
  const result = runTool(process.execPath, args, { cwd: rootDirectory });
  if (result.status !== 0) {
    throw new Error(
      `control compile exited ${result.status}: ${(result.stderr || result.stdout || "").trim()}`,
    );
  }
  if (process.platform !== "win32") await chmod(output, 0o755);
  return output;
}

function cleanEnvironment() {
  const env = { ...process.env };
  delete env[TASK_STORE_VARIABLE];
  delete env.QUEST_TASK_STORE;
  return env;
}

function runProgram(executable, args, options) {
  return runTool(executable, args, options);
}

function sameResult(left, right) {
  return (
    left.status === right.status &&
    (left.stdout ?? "") === (right.stdout ?? "") &&
    (left.stderr ?? "") === (right.stderr ?? "")
  );
}

function described(result) {
  return `exit ${result.status}, stdout ${JSON.stringify((result.stdout ?? "").slice(0, 200))}, stderr ${JSON.stringify((result.stderr ?? "").slice(0, 200))}`;
}

/** Equal answers prove nothing about a program that did not run: name what is missing. */
export function ranProblem(command, result, version) {
  const stdout = (result.stdout ?? "").trim();
  if (command.variableCommand) {
    let kind;
    try {
      kind = JSON.parse(stdout || (result.stderr ?? "")).error_type;
    } catch {
      kind = undefined;
    }
    return typeof kind === "string" && Number.isInteger(result.status)
      ? null
      : `did not give the program's own answer (${described(result)})`;
  }
  if (result.status !== 0 || stdout === "")
    return `did not run (${described(result)})`;
  if (command.label === "--version" && !stdout.startsWith(version))
    return `is not version ${version} (${described(result)})`;
  return null;
}

export async function runCurrentFolderConfiguration({
  target,
  program,
  carryBuildDigest = false,
  rootDirectory = root,
  log = console.log,
}) {
  const work = await mkdtemp(join(tmpdir(), "opum-tasks-current-folder-"));
  try {
    const { packedProgram, launcher } = await installPackedProgram({
      target,
      work,
      program,
      rootDirectory,
    });
    const control = await buildControlProgram({
      target,
      work,
      rootDirectory,
      carryBuildDigest,
    });

    const storeDirectory = join(work, "store");
    await mkdir(storeDirectory, { recursive: true });
    mustRun("git", ["init", "-q"], { cwd: storeDirectory });

    const configDirectory = join(work, "config");
    const emptyDirectory = join(work, "empty");
    await mkdir(configDirectory, { recursive: true });
    await mkdir(emptyDirectory, { recursive: true });
    await writeFile(
      join(configDirectory, "bunfig.toml"),
      'preload = ["./loaded.js"]\n',
    );
    await writeFile(
      join(configDirectory, "loaded.js"),
      'import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nwriteFileSync(join(process.cwd(), "loaded.marker"), "loaded\\n");\n',
    );
    const storeValue = storeDirectory.replaceAll("\\", "/");
    await writeFile(
      join(configDirectory, ".env"),
      `${TASK_STORE_VARIABLE}=${JSON.stringify(storeValue)}\n`,
    );
    const markerPath = join(configDirectory, "loaded.marker");

    const env = cleanEnvironment();
    const commands = [
      { label: "--version", args: ["--version"], variableCommand: false },
      {
        label: "instructions overview",
        args: ["instructions", "overview"],
        variableCommand: false,
      },
      {
        label: "task list --json",
        args: ["task", "list", "--json"],
        variableCommand: true,
      },
    ];
    const programs = [
      {
        label: "control",
        executable: control,
        args: [],
        expectsMarker: true,
        compareEmpty: false,
      },
      {
        label: "packed program",
        executable: packedProgram,
        args: [],
        expectsMarker: false,
        compareEmpty: true,
      },
      {
        label: "packed launcher",
        executable: NODE,
        args: [launcher],
        expectsMarker: false,
        compareEmpty: true,
      },
    ];
    const { version } = JSON.parse(
      await readFile(join(rootDirectory, "package.json"), "utf8"),
    );
    const failures = [];
    let cases = 0;
    for (const entry of programs) {
      for (const command of commands) {
        cases += 1;
        await rm(markerPath, { force: true });
        const configResult = runProgram(
          entry.executable,
          [...entry.args, ...command.args],
          { cwd: configDirectory, env },
        );
        const markerWritten = existsSync(markerPath);
        if (entry.expectsMarker && !markerWritten) {
          log(`${entry.label} ${command.label}: FAIL (no marker)`);
          throw new Error(
            "the control did not load the configuration, so this check proves nothing",
          );
        }
        if (entry.expectsMarker && command.variableCommand) {
          const emptyControl = runProgram(
            entry.executable,
            [...entry.args, ...command.args],
            { cwd: emptyDirectory, env },
          );
          let kind;
          try {
            kind = JSON.parse(configResult.stdout ?? "").kind;
          } catch {
            kind = undefined;
          }
          if (
            sameResult(configResult, emptyControl) ||
            configResult.status !== 0 ||
            kind !== "task.list"
          ) {
            log(`${entry.label} ${command.label}: FAIL (variable not shown)`);
            throw new Error(
              "the control did not load the configuration, so this check proves nothing",
            );
          }
        }
        if (!entry.expectsMarker && markerWritten) {
          const reason =
            "wrote a marker file from the configuration in the current folder";
          failures.push(`${entry.label} ${command.label}: ${reason}`);
          log(`${entry.label} ${command.label}: FAIL (${reason})`);
          continue;
        }
        if (entry.compareEmpty) {
          const problem = ranProblem(command, configResult, version);
          if (problem !== null) {
            failures.push(`${entry.label} ${command.label}: ${problem}`);
            log(`${entry.label} ${command.label}: FAIL (${problem})`);
            continue;
          }
          const emptyResult = runProgram(
            entry.executable,
            [...entry.args, ...command.args],
            { cwd: emptyDirectory, env },
          );
          if (!sameResult(configResult, emptyResult)) {
            const reason = `output differs from an empty folder (config folder: ${described(configResult)}; empty folder: ${described(emptyResult)})`;
            failures.push(`${entry.label} ${command.label}: ${reason}`);
            log(`${entry.label} ${command.label}: FAIL (${reason})`);
            continue;
          }
        }
        log(`${entry.label} ${command.label}: OK`);
      }
    }
    if (failures.length > 0) {
      throw new Error(
        `current-folder configuration failed on ${target}:\n${failures.join("\n")}`,
      );
    }
    log(`current-folder configuration OK on ${target}: ${cases} cases`);
    return { target, cases };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { target, program, carryBuildDigest } = parseArguments(argv);
  return runCurrentFolderConfiguration({
    target,
    program,
    carryBuildDigest,
  });
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof CurrentFolderUsageError ? 2 : 1;
  }
}

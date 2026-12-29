import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { qualifyMigrationLifecycle } from "./qualification/migration-lifecycle.mjs";

// QCLI-371: this script runs `quest init --agent-instructions` and
// `agents --update-instructions` on a release workstation; they must never
// reach, or update, that machine's real agent plugins.
process.env.OPUM_TASKS_AGENT_PLUGINS = "off";

const root = fileURLToPath(new URL("..", import.meta.url));
const rootPackage = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
);
const work = await mkdtemp(join(tmpdir(), "quest-packed-"));
const npmCache = join(work, "npm-cache");
const tarballs = [];

function packedEntry(result) {
  return Array.isArray(result) ? result[0] : Object.values(result)[0];
}

try {
  const packed = await Bun.$`npm pack --json --cache ${npmCache}`
    .cwd(root)
    .json();
  const rootTarball = join(root, packedEntry(packed).filename);
  tarballs.push(rootTarball);
  await Bun.$`tar -xzf ${rootTarball} -C ${work}`;
  const quest = join(work, "package", "bin", "opum-tasks.cjs");
  const missingPlatform = Bun.spawnSync(["node", quest, "--version"], {
    stderr: "pipe",
  });
  if (
    missingPlatform.exitCode !== 1 ||
    !new TextDecoder()
      .decode(missingPlatform.stderr)
      .includes("optional package @opum-ai/tasks-")
  )
    throw new Error("Packed launcher missing-platform diagnostic failed.");
  const platformDirectory = join(
    root,
    "npm",
    `tasks-${process.platform}-${process.arch}`,
  );
  const platformPacked = await Bun.$`npm pack --json --cache ${npmCache}`
    .cwd(platformDirectory)
    .json();
  const platformTarball = join(
    platformDirectory,
    packedEntry(platformPacked).filename,
  );
  tarballs.push(platformTarball);
  const platformWork = join(work, "platform");
  await mkdir(platformWork, { recursive: true });
  await Bun.$`tar -xzf ${platformTarball} -C ${platformWork}`;
  await mkdir(join(work, "package", "node_modules", "@opum-ai"), {
    recursive: true,
  });
  await cp(
    join(platformWork, "package"),
    join(
      work,
      "package",
      "node_modules",
      "@opum-ai",
      `tasks-${process.platform}-${process.arch}`,
    ),
    { recursive: true },
  );
  const version = await Bun.$`node ${quest} --version`.text();
  if (version.trim() !== rootPackage.version)
    throw new Error("Packed launcher did not report its version.");
  const manifest = JSON.parse(
    await Bun.$`node ${quest} manifest --json`.text(),
  );
  if (manifest.kind !== "manifest.registry")
    throw new Error("Packed launcher manifest failed.");
  const sqlite = JSON.parse(
    await Bun.$`node ${quest} sqlite-smoke --json`.text(),
  );
  if (sqlite.kind !== "sqlite.smoke" || sqlite.data.value !== 1)
    throw new Error("Packed launcher SQLite smoke failed.");
  const workspace = join(work, "workspace");
  await mkdir(workspace);
  await Bun.$`git init -q`.cwd(workspace);
  const initialized = JSON.parse(
    await Bun.$`node ${quest} init --agent-instructions --json`
      .cwd(workspace)
      .text(),
  );
  if (initialized.kind !== "workspace.initialized")
    throw new Error("Packed launcher workspace initialization failed.");
  const agentCheck = JSON.parse(
    await Bun.$`node ${quest} agents --check --json`.cwd(workspace).text(),
  );
  if (agentCheck.data?.state !== "current")
    throw new Error("Packed launcher agent onboarding check failed.");
  await Bun.$`node ${quest} agents --update-instructions --json`
    .cwd(workspace)
    .text();
  const packedAgents = await readFile(join(workspace, "AGENTS.md"), "utf8");
  if (
    !packedAgents.includes(
      `This project uses Quest CLI ${rootPackage.version} `,
    )
  )
    throw new Error(
      "Packed launcher wrote managed instructions with a stale release version.",
    );
  const requireInstalled = Bun.spawnSync(
    ["node", quest, "agents", "--check", "--require-installed", "--json"],
    { cwd: workspace, stderr: "pipe" },
  );
  if (requireInstalled.exitCode !== 0)
    throw new Error(
      "Packed launcher required-installed agent check failed: " +
        new TextDecoder().decode(requireInstalled.stderr),
    );
  const help = JSON.parse(
    await Bun.$`node ${quest} help task --json`.cwd(workspace).text(),
  );
  if (!help.data?.commands?.some((command) => command.name === "task create"))
    throw new Error("Packed launcher targeted help failed.");

  // OTSK-594: prove the alias from PACKED tarballs, not the source tree.
  // node_modules/@opum-ai/{quest,tasks} is laid out as an install would, the
  // alias tarball is the real one, and the module's platform package carries a
  // binary compiled from this source tree (the committed one predates the
  // marker until a release rebuilds it). Checks: the alias resolves the module
  // wrapper (no "exports" field blocks the subpath), `quest` reports the module
  // version, `quest browser` starts, and the module bin without the alias
  // refuses `browser` exactly as an unknown verb.
  {
    const aliasDirectory = join(root, "npm", "quest-alias");
    const aliasPacked = await Bun.$`npm pack --json --cache ${npmCache}`
      .cwd(aliasDirectory)
      .json();
    const aliasTarball = join(
      aliasDirectory,
      packedEntry(aliasPacked).filename,
    );
    tarballs.push(aliasTarball);
    const aliasWork = join(work, "alias-install");
    const scope = join(aliasWork, "node_modules", "@opum-ai");
    await mkdir(scope, { recursive: true });
    await Bun.$`tar -xzf ${aliasTarball} -C ${aliasWork}`;
    await cp(join(aliasWork, "package"), join(scope, "quest"), {
      recursive: true,
    });
    await cp(join(work, "package"), join(scope, "tasks"), { recursive: true });
    const executable =
      process.platform === "win32" ? "opum-tasks.exe" : "opum-tasks";
    // The program does not load configuration from the current folder.
    const compiled = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--no-compile-autoload-bunfig",
        "--no-compile-autoload-dotenv",
        `--define=__OPUM_TASKS_BUILD_VERSION__=${JSON.stringify(rootPackage.version)}`,
        "src/cli/main.ts",
        `--outfile=${join(scope, "tasks", "node_modules", "@opum-ai", `tasks-${process.platform}-${process.arch}`, "bin", executable)}`,
      ],
      { cwd: root, stdout: "inherit", stderr: "inherit" },
    );
    if (compiled.exitCode !== 0)
      throw new Error("Packed alias check could not compile the host binary.");
    const aliasBin = join(scope, "quest", "bin", "quest.cjs");
    const moduleBin = join(scope, "tasks", "bin", "opum-tasks.cjs");
    const aliasVersion = (
      await Bun.$`node ${aliasBin} --version`.text()
    ).trim();
    if (aliasVersion !== rootPackage.version)
      throw new Error("Packed alias did not report the module version.");
    const aliasManifest = JSON.parse(
      await Bun.$`node ${aliasBin} manifest --json`.text(),
    );
    if (!aliasManifest.data.commands.some((entry) => entry.name === "browser"))
      throw new Error("Packed alias manifest does not list browser.");
    const moduleManifest = JSON.parse(
      await Bun.$`node ${moduleBin} manifest --json`.text(),
    );
    if (moduleManifest.data.commands.some((entry) => entry.name === "browser"))
      throw new Error(
        "Packed module manifest lists browser without the alias.",
      );
    const refusal = (verb) =>
      Bun.spawnSync(["node", moduleBin, verb, "--json"], { stderr: "pipe" });
    const browserRefusal = refusal("browser");
    const unknownRefusal = refusal("no-such-verb-otsk594");
    const decode = (bytes) => new TextDecoder().decode(bytes);
    if (
      browserRefusal.exitCode === 0 ||
      browserRefusal.exitCode !== unknownRefusal.exitCode ||
      decode(browserRefusal.stderr) !== decode(unknownRefusal.stderr)
    )
      throw new Error(
        "Packed module did not refuse browser as an unknown verb.",
      );
    const browserWorkspace = join(work, "browser-workspace");
    await mkdir(browserWorkspace);
    await Bun.$`git init -q`.cwd(browserWorkspace);
    await Bun.$`node ${aliasBin} init`.cwd(browserWorkspace).quiet();
    const server = Bun.spawn(["node", aliasBin, "browser", "--json"], {
      cwd: browserWorkspace,
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const reader = server.stdout.getReader();
      let text = "";
      while (!text.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      if (JSON.parse(text).kind !== "browser.started")
        throw new Error("Packed alias browser did not start.");
    } finally {
      server.kill();
      await server.exited;
    }
  }

  const migration = await qualifyMigrationLifecycle({
    command: ["node", quest],
    executablePath: quest,
    provenance: { candidate: "packed-local" },
  });
  if (migration.version !== rootPackage.version)
    throw new Error("Packed launcher migration qualification version failed.");
} finally {
  await Promise.all(tarballs.map((tarball) => rm(tarball, { force: true })));
  await rm(work, { recursive: true, force: true });
}

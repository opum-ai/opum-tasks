import { expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalWorkspacePort } from "../src/adapters/workspaces/local-workspaces.ts";
import {
  initializeWorkspace,
  reconfigureWorkspace,
  resolveInitializedWorkspace,
} from "../src/application/workspaces/workspaces.ts";
import { LEGACY_UNCONFIGURED_MESSAGE } from "../src/domain/data-directory.ts";
import { runCommand } from "./helpers/spawn.ts";

/**
 * OTSK-661 / DEC-317 (a14): a `.quest/` directory with no workspace.toml is
 * still the LEGACY layout, because `.quest/` exists. Every refusal in that
 * state names `opum tasks migrate` and never `quest init`: init would write
 * `.opum/tasks/workspace.toml` beside `.quest/` and manufacture the `both`
 * state every write refuses. The same one text is printed by the CLI and the
 * `@opum-ai/quest` alias package.
 */

const ROOT = resolve(import.meta.dir, "..");
const MAIN = join(ROOT, "src/cli/main.ts");
const ALIAS_BIN = join(ROOT, "npm/quest-alias/bin/quest.cjs");
const ACTOR = ["--actor", "t", "--actor-kind", "human"];
const FRESH_MESSAGE =
  "Workspace is not initialized. Run `opum-tasks init` (or `opum tasks init`, or `quest init`) from a Git worktree.";
const LEGACY_TASK =
  '{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"legacy"}\n';

const roots: string[] = [];

function cleanEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.OPUM_TASKS_TASK_STORE;
  delete env.QUEST_TASK_STORE;
  return env;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function worktree(layout: {
  readonly legacy?: "records" | "empty";
  readonly next?: "records";
}): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk661-")));
  roots.push(root);
  runCommand(["git", "init", "-q"], { cwd: root });
  runCommand(["git", "config", "user.email", "otsk661@example.test"], {
    cwd: root,
  });
  runCommand(["git", "config", "user.name", "OTSK 661"], { cwd: root });
  if (layout.legacy) {
    await mkdir(join(root, ".quest", "tasks"), { recursive: true });
    if (layout.legacy === "records")
      await writeFile(join(root, ".quest", "tasks", "T-1.json"), LEGACY_TASK);
  }
  if (layout.next) {
    await mkdir(join(root, ".opum", "tasks", "tasks"), { recursive: true });
    await writeFile(
      join(root, ".opum", "tasks", "tasks", "T-1.json"),
      '{"id":"T-1","title":"new layout"}\n',
    );
  }
  runCommand(["git", "add", "-A"], { cwd: root });
  runCommand(["git", "commit", "-q", "-m", "fixture"], { cwd: root });
  return root;
}

function cli(root: string, argv: readonly string[]) {
  return runCommand([process.execPath, MAIN, ...argv], {
    cwd: root,
    env: cleanEnv(),
  });
}

/**
 * The layout an install produces around the REAL alias launcher and the REAL
 * module wrapper; the only stand-in is the platform binary, a script that
 * runs this source tree's CLI (the committed binaries predate this change).
 */
function installAlias() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "otsk661-alias-")));
  roots.push(base);
  const scope = join(base, "node_modules", "@opum-ai");
  const alias = join(scope, "quest");
  const tasks = join(scope, "tasks");
  const host = join(scope, `tasks-${process.platform}-${process.arch}`);
  mkdirSync(join(alias, "bin"), { recursive: true });
  mkdirSync(join(tasks, "bin"), { recursive: true });
  mkdirSync(join(host, "bin"), { recursive: true });
  copyFileSync(ALIAS_BIN, join(alias, "bin/quest.cjs"));
  copyFileSync(
    join(ROOT, "bin/opum-tasks.cjs"),
    join(tasks, "bin/opum-tasks.cjs"),
  );
  writeFileSync(
    join(tasks, "package.json"),
    JSON.stringify({ name: "@opum-ai/tasks", version: "0.0.0" }),
  );
  writeFileSync(
    join(host, "package.json"),
    JSON.stringify({
      name: `@opum-ai/tasks-${process.platform}-${process.arch}`,
      version: "0.0.0",
    }),
  );
  const executable = join(host, "bin/opum-tasks");
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(MAIN)} "$@"\n`,
  );
  chmodSync(executable, 0o755);
  return join(alias, "bin/quest.cjs");
}

function aliasRun(aliasBin: string, root: string, argv: readonly string[]) {
  return runCommand(["node", aliasBin, ...argv], {
    cwd: root,
    env: cleanEnv(),
  });
}

test("a legacy .quest without workspace.toml is refused as legacy with the one migrate-naming text, through the CLI and the alias", async () => {
  const aliasBin = installAlias();
  for (const legacy of ["records", "empty"] as const) {
    const root = await worktree({ legacy });
    for (const argv of [
      ["task", "list", "--json"],
      ["task", "create", "t", ...ACTOR, "--json"],
      ["init", "--json"],
      ["init", "--reconfigure", "--json"],
    ]) {
      const result = cli(root, argv);
      expect(result.exitCode, `${legacy} ${argv.join(" ")}`).toBe(6);
      const error = JSON.parse(result.stderr);
      expect(error.error_type, `${legacy} ${argv.join(" ")}`).toBe(
        "validation",
      );
      expect(error.message, `${legacy} ${argv.join(" ")}`).toBe(
        LEGACY_UNCONFIGURED_MESSAGE,
      );
      expect(result.stdout).not.toContain("quest init");
      expect(result.stderr).not.toContain("quest init");
    }
    // Neither init nor reconfigure wrote a new-layout config beside .quest/.
    expect(await exists(join(root, ".opum"))).toBe(false);

    // The alias package prints the same text: the same state, the same CLI.
    const alias = aliasRun(aliasBin, root, ["task", "list", "--json"]);
    expect(alias.exitCode).toBe(6);
    expect(JSON.parse(alias.stderr).message).toBe(LEGACY_UNCONFIGURED_MESSAGE);
    expect(alias.stdout).not.toContain("quest init");
    expect(alias.stderr).not.toContain("quest init");
    const aliasInit = aliasRun(aliasBin, root, ["init", "--json"]);
    expect(aliasInit.exitCode).toBe(6);
    expect(JSON.parse(aliasInit.stderr).message).toBe(
      LEGACY_UNCONFIGURED_MESSAGE,
    );
    expect(aliasInit.stderr).not.toContain("quest init");
    expect(await exists(join(root, ".opum"))).toBe(false);
  }
});

test("the same text reaches every output mode, and the constant names migrate", async () => {
  expect(LEGACY_UNCONFIGURED_MESSAGE).toContain("opum tasks migrate");
  expect(LEGACY_UNCONFIGURED_MESSAGE).not.toContain("quest init");
  const root = await worktree({ legacy: "records" });
  for (const mode of [[], ["--plain"]]) {
    const result = cli(root, ["task", "list", ...mode]);
    expect(result.exitCode).toBe(6);
    expect(`${result.stdout}${result.stderr}`).toContain(
      LEGACY_UNCONFIGURED_MESSAGE,
    );
  }
});

test("a fresh worktree and a new-layout worktree keep the quest-init hint (positive control for the classification)", async () => {
  const aliasBin = installAlias();
  const fresh = await worktree({});
  const freshResult = cli(fresh, ["task", "list", "--json"]);
  expect(freshResult.exitCode).toBe(6);
  expect(JSON.parse(freshResult.stderr).message).toBe(FRESH_MESSAGE);
  expect(JSON.parse(freshResult.stderr).message).toContain(
    "`opum-tasks init` (or `opum tasks init`, or `quest init`)",
  );
  // The alias package follows the same classification.
  const freshAlias = aliasRun(aliasBin, fresh, ["task", "list", "--json"]);
  expect(JSON.parse(freshAlias.stderr).message).toBe(FRESH_MESSAGE);

  const next = await worktree({ next: "records" });
  const nextResult = cli(next, ["task", "list", "--json"]);
  expect(nextResult.exitCode).toBe(6);
  expect(JSON.parse(nextResult.stderr).message).toBe(FRESH_MESSAGE);
  expect(JSON.parse(nextResult.stderr).message).not.toContain("migrate");
});

test("migrate, the command the refusal names, succeeds on a legacy .quest with no workspace.toml", async () => {
  const root = await worktree({ legacy: "records" });
  const result = cli(root, ["migrate", "--json"]);
  expect(result.exitCode).toBe(0);
  expect(await exists(join(root, ".quest"))).toBe(false);
  expect(await exists(join(root, ".opum/tasks/tasks/T-1.json"))).toBe(true);
});

test("the application layer refuses the legacy-unconfigured state with the same text and writes nothing", async () => {
  const root = await worktree({ legacy: "records" });
  const port = new LocalWorkspacePort();
  for (const attempt of [
    () => resolveInitializedWorkspace(port, root),
    () => initializeWorkspace(port, root),
    () => reconfigureWorkspace(port, root, { taskIdPrefix: "NEW" }),
  ]) {
    let caught: unknown;
    try {
      await attempt();
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: "not_initialized",
      message: LEGACY_UNCONFIGURED_MESSAGE,
    });
  }
  expect(await readdir(join(root, ".quest", "tasks"))).toEqual(["T-1.json"]);
  expect(await exists(join(root, ".opum"))).toBe(false);
});

test("a .quest file is not a data directory and does not get the legacy hint", async () => {
  const root = await worktree({});
  await writeFile(join(root, ".quest"), "not a directory\n");
  runCommand(["git", "add", "-A"], { cwd: root });
  runCommand(["git", "commit", "-q", "-m", "file named .quest"], {
    cwd: root,
  });
  const result = cli(root, ["task", "list", "--json"]);
  expect(result.exitCode).toBe(6);
  expect(JSON.parse(result.stderr).message).toBe(FRESH_MESSAGE);
});

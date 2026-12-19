import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { questGuides } from "../src/application/agents/guides.ts";
import { legacyOnlyWriteRefusal } from "../src/application/legacy-write-guard.ts";
import {
  LEGACY_ONLY_WRITE_MESSAGE,
  LEGACY_UNCONFIGURED_MESSAGE,
} from "../src/domain/data-directory.ts";
import { runCommand } from "./helpers/spawn.ts";

/**
 * OTSK-681 / DEC-317 Ruling 8 (correcting (a40)'s example), from the #92 Opus
 * verdict notes N8 and N4
 * (~/.local/state/opum-fleet/verdicts/verdict-tasks92-4b0ceb1.md): every hint
 * names a command that works on every install path.
 *
 * Ruling 8 wording: "Run `opum-tasks migrate` (or `opum tasks migrate`, or
 * `quest migrate`)", the same pattern for init. A plain `@opum-ai/tasks`
 * install puts only `opum-tasks` on PATH; `opum tasks` needs the Opum Core
 * dispatcher and `quest` the alias package.
 *
 *   - N8: LEGACY_UNCONFIGURED_MESSAGE and LEGACY_ONLY_WRITE_MESSAGE name all
 *     three migrate spellings and never `quest init`.
 *   - N4: the not_git_worktree message, the workspace guide, and the two stale
 *     strings at src/application/workspaces/workspaces.ts:214 and :269 name all
 *     three init spellings.
 */

const ROOT = resolve(import.meta.dir, "..");
const MAIN = join(ROOT, "src/cli/main.ts");
const MIGRATE_PHRASE =
  "`opum-tasks migrate` (or `opum tasks migrate`, or `quest migrate`)";
const INIT_PHRASE = "`opum-tasks init` (or `opum tasks init`, or `quest init`)";
const FRESH_MESSAGE = `Workspace is not initialized. Run ${INIT_PHRASE} from a Git worktree.`;
const RECONFIGURE_MESSAGE = `Workspace is not initialized. Run ${INIT_PHRASE}, without --reconfigure, from a Git worktree.`;
const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

function cleanEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.OPUM_TASKS_TASK_STORE;
  delete env.QUEST_TASK_STORE;
  return env;
}

async function gitWorktree(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  runCommand(["git", "init", "-q"], { cwd: root });
  return root;
}

// --- Ruling 8 / N8: all three migrate command names -------------------------

test("Ruling 8 / N8: both legacy refusal messages name all three migrate commands", () => {
  for (const message of [
    LEGACY_UNCONFIGURED_MESSAGE,
    LEGACY_ONLY_WRITE_MESSAGE,
  ]) {
    expect(message).toContain(MIGRATE_PHRASE);
    expect(message).not.toContain("quest init");
  }
  // Positive control: the legacy-only write guard hands back that exact
  // message for a write on `legacy`, so the assertion is about a string the
  // CLI really prints rather than a constant nothing reads.
  expect(legacyOnlyWriteRefusal(["task", "create", "x"], "legacy")).toBe(
    LEGACY_ONLY_WRITE_MESSAGE,
  );
  expect(legacyOnlyWriteRefusal(["task", "create", "x"], "new")).toBeNull();
});

test("Ruling 8 / N8: the CLI's legacy-unconfigured refusal prints all three migrate command names", async () => {
  const root = await gitWorktree("otsk681-legacy-");
  await mkdir(join(root, ".quest", "tasks"), { recursive: true });
  const result = runCommand(
    [process.execPath, MAIN, "task", "list", "--json"],
    { cwd: root, env: cleanEnv() },
  );
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.message).toBe(LEGACY_UNCONFIGURED_MESSAGE);
  expect(error.message).toContain(MIGRATE_PHRASE);
  expect(error.message).not.toContain("quest init");
});

// --- Ruling 8 / N4: all three init command names ----------------------------

test("Ruling 8 / N4: the not_git_worktree refusal names all three init commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk681-nogit-"));
  roots.push(root);
  const result = runCommand(
    [process.execPath, MAIN, "task", "list", "--json"],
    { cwd: root, env: cleanEnv() },
  );
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  // Positive controls: the git advice is still there alongside the names.
  expect(error.message).toContain("No Git repository was found here");
  expect(error.message).toContain("`git init`");
  expect(error.message).toContain(INIT_PHRASE);
});

test("Ruling 8 / N4: the workspace guide names all three init commands for a missing workspace", () => {
  const guide = questGuides.find((entry) => entry.name === "workspace");
  expect(guide).toBeDefined();
  // The guide wraps the sentence across lines; compare on one normalized line.
  const content = (guide?.content ?? "").replace(/\s+/g, " ");
  // The guarded sentence is there and carries the ruled phrase.
  expect(content).toContain("reports that the workspace is missing");
  expect(content).toContain(INIT_PHRASE);
  // Positive control: the guide still mentions the init command by the
  // alias name, so the `quest init` span the guide-command test checks stays.
  expect(content).toContain("`quest init`");
});

test("Ruling 8 / N4: the two workspaces.ts uninitialized-workspace refusals name all three init commands", async () => {
  const root = await gitWorktree("otsk681-fresh-");
  // workspaces.ts:269 -- any command on a Git worktree with no workspace.
  const fresh = runCommand([process.execPath, MAIN, "task", "list", "--json"], {
    cwd: root,
    env: cleanEnv(),
  });
  expect(fresh.exitCode).toBe(6);
  const freshError = JSON.parse(fresh.stderr);
  expect(freshError.message).toBe(FRESH_MESSAGE);
  expect(freshError.message).toContain(INIT_PHRASE);

  // workspaces.ts:214 -- init --reconfigure on the same uninitialized state.
  const reconfigure = runCommand(
    [process.execPath, MAIN, "init", "--reconfigure", "--json"],
    { cwd: root, env: cleanEnv() },
  );
  expect(reconfigure.exitCode).toBe(6);
  const reconfigureError = JSON.parse(reconfigure.stderr);
  expect(reconfigureError.message).toBe(RECONFIGURE_MESSAGE);
  expect(reconfigureError.message).toContain(INIT_PHRASE);
  expect(reconfigureError.message).toContain("without --reconfigure");
});

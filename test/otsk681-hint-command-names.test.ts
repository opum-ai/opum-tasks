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
 * OTSK-681 / DEC-317 (a40), from the #92 Opus verdict notes N8 and N4
 * (~/.local/state/opum-fleet/verdicts/verdict-tasks92-4b0ceb1.md): every hint
 * names a command that works on every install path.
 *
 *   - N8: the legacy refusals named only `opum tasks migrate`, which needs the
 *     Opum Core dispatcher; the package's commands are `opum-tasks` and
 *     `quest`. They now name `opum tasks migrate` (or `quest migrate`).
 *   - N4: the not_git_worktree message and the workspace guide said only
 *     `quest init`; they now name `opum tasks init` (or `quest init`).
 */

const ROOT = resolve(import.meta.dir, "..");
const MAIN = join(ROOT, "src/cli/main.ts");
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

// --- N8: both migrate command names -----------------------------------------

test("N8: both legacy refusal messages name `opum tasks migrate` and `quest migrate`", () => {
  for (const message of [
    LEGACY_UNCONFIGURED_MESSAGE,
    LEGACY_ONLY_WRITE_MESSAGE,
  ]) {
    expect(message).toContain("opum tasks migrate");
    expect(message).toContain("quest migrate");
    // The legacy refusal still never steers to init.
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

test("N8: the CLI's legacy-unconfigured refusal prints both migrate command names", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk681-legacy-"));
  roots.push(root);
  runCommand(["git", "init", "-q"], { cwd: root });
  await mkdir(join(root, ".quest", "tasks"), { recursive: true });
  const result = runCommand(
    [process.execPath, MAIN, "task", "list", "--json"],
    { cwd: root, env: cleanEnv() },
  );
  expect(result.exitCode).toBe(6);
  const error = JSON.parse(result.stderr);
  expect(error.message).toBe(LEGACY_UNCONFIGURED_MESSAGE);
  expect(error.message).toContain("opum tasks migrate");
  expect(error.message).toContain("quest migrate");
  expect(error.message).not.toContain("quest init");
});

// --- N4: both init command names --------------------------------------------

test("N4: the not_git_worktree refusal names `opum tasks init` and `quest init`", async () => {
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
  expect(error.message).toContain("opum tasks init");
  expect(error.message).toContain("quest init");
});

test("N4: the workspace guide names `opum tasks init` and `quest init` for a missing workspace", () => {
  const guide = questGuides.find((entry) => entry.name === "workspace");
  expect(guide).toBeDefined();
  const content = guide?.content ?? "";
  // The guarded sentence is there and carries both command names.
  expect(content).toContain("reports that the workspace is missing");
  expect(content).toContain("`opum tasks init` (or `quest init`)");
  // Positive control: the guide still mentions the init command by the
  // alias name, so the `quest init` span the guide-command test checks stays.
  expect(content).toContain("`quest init`");
});

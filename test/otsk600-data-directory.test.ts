import { afterAll, afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDataDirectory } from "../src/adapters/workspaces/data-directory.ts";
import {
  bothPresentReadNotice,
  isWriteCommand,
  LEGACY_WRITE_GUARD_ACTIVE,
  legacyOnlyWriteRefusal,
} from "../src/application/legacy-write-guard.ts";
import { commandManifest } from "../src/application/command-contract.ts";
import {
  activeDataDirectory,
  BOTH_PRESENT_READ_NOTICE,
  BOTH_PRESENT_WRITE_MESSAGE,
  classifyDataDirectory,
  LEGACY_ONLY_WRITE_MESSAGE,
} from "../src/domain/data-directory.ts";
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-600 / DEC-305 (11) / DEC-317 Q3 and (a6) Q4. One resolver answers which
 * data directory a workspace has; a write on a legacy-only one refuses with
 * exit 6 / drift naming `opum tasks migrate`; reads keep working. The guard
 * ships dormant (LEGACY_WRITE_GUARD_ACTIVE) until OTSK-601 converts the
 * writers, so the through-the-CLI tests switch it on explicitly.
 */

const roots: string[] = [];
const savedStore = process.env.OPUM_TASKS_TASK_STORE;

afterEach(() => {
  if (savedStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = savedStore;
});
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function workspace(layout: {
  readonly legacy?: boolean;
  readonly next?: boolean;
}): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk600-")));
  roots.push(root);
  if (layout.legacy)
    await mkdir(join(root, ".quest", "tasks"), { recursive: true });
  if (layout.next)
    await mkdir(join(root, ".opum", "tasks"), { recursive: true });
  return root;
}

const ACTOR = [
  "--actor",
  "t",
  "--actor-kind",
  "delegated-agent",
  "--accountable-human",
  "h",
];

async function cli(
  root: string,
  argv: readonly string[],
  guard: boolean | undefined,
) {
  process.env.OPUM_TASKS_TASK_STORE = root;
  return runQuest(
    argv,
    false,
    false,
    guard === undefined ? {} : { legacyWriteGuard: guard },
  );
}

test("classification covers new, legacy, both and none", () => {
  expect(classifyDataDirectory({ hasNew: true, hasLegacy: false })).toBe("new");
  expect(classifyDataDirectory({ hasNew: false, hasLegacy: true })).toBe(
    "legacy",
  );
  expect(classifyDataDirectory({ hasNew: true, hasLegacy: true })).toBe("both");
  expect(classifyDataDirectory({ hasNew: false, hasLegacy: false })).toBe(
    "none",
  );
});

test("the active directory is the new one only when it exists", () => {
  expect(activeDataDirectory("new")).toBe(".opum/tasks");
  expect(activeDataDirectory("both")).toBe(".opum/tasks");
  expect(activeDataDirectory("legacy")).toBe(".quest");
  expect(activeDataDirectory("none")).toBe(".quest");
});

test("the resolver reads the filesystem for each of the four layouts", async () => {
  expect(await resolveDataDirectory(await workspace({}))).toBe("none");
  expect(await resolveDataDirectory(await workspace({ legacy: true }))).toBe(
    "legacy",
  );
  expect(await resolveDataDirectory(await workspace({ next: true }))).toBe(
    "new",
  );
  expect(
    await resolveDataDirectory(await workspace({ legacy: true, next: true })),
  ).toBe("both");
});

test("a file named .quest is not a data directory", async () => {
  const root = await workspace({});
  await writeFile(join(root, ".quest"), "not a directory");
  expect(await resolveDataDirectory(root)).toBe("none");
});

test("every manifest command classifies as write exactly when it mutates, bar the three exemptions", () => {
  const exempt = new Set(["init", "init --reconfigure", "agents"]);
  const disagreements = commandManifest.commands.filter((entry) => {
    const argv = entry.name.split(" ").filter((word) => !word.startsWith("<"));
    // cleanup is guarded only when confirmed.
    const withConfirm =
      entry.name === "cleanup" ? [...argv, "--confirm"] : argv;
    return (
      isWriteCommand(withConfirm) !== (entry.mutates && !exempt.has(entry.name))
    );
  });
  expect(disagreements.map((entry) => entry.name)).toEqual([]);
  expect(isWriteCommand(["cleanup", "--dry-run"])).toBe(false);
  expect(isWriteCommand(["task", "create", "x"])).toBe(true);
  expect(isWriteCommand(["task", "list", "--json"])).toBe(false);
  expect(isWriteCommand(["agents", "--check"])).toBe(false);
  expect(isWriteCommand(["nonsense"])).toBe(false);
});

test("a write refuses on legacy-only and on both, never on new or none; a read never refuses", () => {
  const write = ["task", "create", "x"];
  const read = ["task", "list"];
  expect(legacyOnlyWriteRefusal(write, "legacy")).toBe(
    LEGACY_ONLY_WRITE_MESSAGE,
  );
  expect(legacyOnlyWriteRefusal(write, "both")).toBe(
    BOTH_PRESENT_WRITE_MESSAGE,
  );
  for (const kind of ["new", "none"] as const)
    expect(legacyOnlyWriteRefusal(write, kind)).toBeNull();
  for (const kind of ["new", "legacy", "both", "none"] as const)
    expect(legacyOnlyWriteRefusal(read, kind)).toBeNull();
  expect(LEGACY_ONLY_WRITE_MESSAGE).toContain("opum tasks migrate");
});

test("the both-present refusal names both paths and says to reconcile by hand", () => {
  expect(BOTH_PRESENT_WRITE_MESSAGE).toContain(".quest/");
  expect(BOTH_PRESENT_WRITE_MESSAGE).toContain(".opum/tasks/");
  expect(BOTH_PRESENT_WRITE_MESSAGE).toContain("by hand");
});

test("the both-present notice is for reads that read a workspace, only", () => {
  expect(bothPresentReadNotice(["task", "list"], "both")).toBe(
    BOTH_PRESENT_READ_NOTICE,
  );
  expect(bothPresentReadNotice(["task", "list"], "new")).toBeNull();
  expect(bothPresentReadNotice(["task", "list"], "legacy")).toBeNull();
  expect(bothPresentReadNotice(["task", "create", "x"], "both")).toBeNull();
  expect(bothPresentReadNotice(["manifest"], "both")).toBeNull();
  expect(
    bothPresentReadNotice(["instructions", "overview"], "both"),
  ).toBeNull();
});

test("a write on a legacy-only workspace exits 6 drift naming migrate, in every output mode", async () => {
  const root = await workspace({ legacy: true });
  for (const mode of [[], ["--json"], ["--plain"]]) {
    const result = await cli(
      root,
      ["task", "create", "t", ...mode, ...ACTOR],
      true,
    );
    expect(result.exitCode).toBe(6);
    expect(result.stdout).toBe("");
    const error = JSON.parse(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toBe(LEGACY_ONLY_WRITE_MESSAGE);
  }
});

test("a read on a legacy-only workspace still works", async () => {
  const root = await workspace({ legacy: true });
  const result = await cli(root, ["task", "list", "--json"], true);
  expect(result.exitCode).toBe(0);
});

test("a write on a both-present workspace exits 6 drift naming both paths, writes nothing, in every output mode", async () => {
  const root = await workspace({ legacy: true, next: true });
  for (const mode of [[], ["--json"], ["--plain"]]) {
    const result = await cli(
      root,
      ["task", "create", "t", ...mode, ...ACTOR],
      true,
    );
    expect(result.exitCode).toBe(6);
    expect(result.stdout).toBe("");
    const error = JSON.parse(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toBe(BOTH_PRESENT_WRITE_MESSAGE);
  }
  expect(await readdir(join(root, ".quest", "tasks"))).toEqual([]);
  expect(await readdir(join(root, ".opum", "tasks"))).toEqual([]);
});

test("a read on a both-present workspace prints one stderr line and leaves stdout untouched", async () => {
  const both = await workspace({ legacy: true, next: true });
  const only = await workspace({ next: true });
  const withBoth = await cli(both, ["task", "list", "--json"], true);
  const withNew = await cli(only, ["task", "list", "--json"], true);
  expect(withBoth.exitCode).toBe(0);
  expect(withBoth.stdout).toBe(withNew.stdout);
  expect(withBoth.stderr).toBe(`${BOTH_PRESENT_READ_NOTICE}\n`);
  expect(withNew.stderr).toBe("");
});

test("a new-only workspace is not refused", async () => {
  const root = await workspace({ next: true });
  const result = await cli(
    root,
    ["task", "create", "t", "--json", ...ACTOR],
    true,
  );
  expect(result.stderr).not.toContain("migrate");
});

test("the guard is dormant by default until the writers convert", async () => {
  expect(LEGACY_WRITE_GUARD_ACTIVE).toBe(false);
  const root = await workspace({ legacy: true });
  const result = await cli(
    root,
    ["task", "create", "t", "--json", ...ACTOR],
    undefined,
  );
  expect(result.stderr).not.toContain("opum tasks migrate");
});

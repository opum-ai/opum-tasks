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
 * shipped dormant (LEGACY_WRITE_GUARD_ACTIVE) until OTSK-601 converted the
 * writers; OTSK-601 activated it, and the last test below fails if it is off.
 * Most through-the-CLI tests still pass the override explicitly so the guard
 * is exercised independently of the constant.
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

test("the active directory is the legacy one only while a workspace is unmigrated", () => {
  // OTSK-601: `none` resolves to the new directory so the first write to an
  // uninitialised workspace creates the new layout instead of `.quest`.
  expect(activeDataDirectory("new")).toBe(".opum/tasks");
  expect(activeDataDirectory("both")).toBe(".opum/tasks");
  expect(activeDataDirectory("legacy")).toBe(".quest");
  expect(activeDataDirectory("none")).toBe(".opum/tasks");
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

test("every manifest command classifies as write exactly when it mutates, bar the four exemptions", () => {
  const exempt = new Set(["init", "init --reconfigure", "agents", "migrate"]);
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

test("a usage error in a legacy-only or both-present workspace exits 2, not 6: argument validation precedes the guard", async () => {
  // Each of these writes would be refused with 6 if its arguments were valid;
  // a usage error is decided from argv alone, so none of them reaches the guard.
  const invalid = [
    ["task", "create", "t", "--description=a", "--description", "b"],
    ["milestone", "edit", "M-1", "--title=a", "--title", "b"],
    ["decision", "edit", "DEC-1", "--context=a", "--context", "b"],
    ["task", "create", "t", "--actor-kind", "agent", "--actor", "t"],
  ];
  for (const layout of [{ legacy: true }, { legacy: true, next: true }]) {
    const root = await workspace(layout);
    for (const argv of invalid) {
      const result = await cli(root, argv, undefined);
      expect(result.exitCode, argv.join(" ")).toBe(2);
      expect(JSON.parse(result.stderr).error_type).toBe("usage");
    }
  }
  // Control: the same workspace still refuses a VALID write.
  const root = await workspace({ legacy: true });
  const valid = await cli(root, ["task", "create", "t", ...ACTOR], undefined);
  expect(valid.exitCode).toBe(6);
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
    // OTSK-736: two real folders are compared.
    expect(error.message).toBe(
      "both .quest/ and .opum/tasks/ exist, so this command writes nothing; no record was found only in .quest/; nothing is written until .quest/ is gone from its place.",
    );
    expect(error.input).toEqual({
      reason: "both_folders",
      onlyInOld: [],
      different: [],
    });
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
  // OTSK-737: a JSON read carries `bothFolders`; nothing else differs.
  const { bothFolders, ...rest } = JSON.parse(withBoth.stdout);
  expect(bothFolders).toEqual({ count: 0, onlyInOld: [] });
  expect(rest).toEqual(JSON.parse(withNew.stdout));
  expect(withBoth.stderr).toBe(
    "warning: both .quest/ and .opum/tasks/ exist; reading .opum/tasks/ only; no record is only in .quest/; contents and links were not compared, so remove nothing because of this.\n",
  );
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

test("the guard is ACTIVE in this build, and a legacy-only write refuses without any override", async () => {
  // OTSK-601 acceptance criterion 5: this test FAILS when the source constant
  // is false, which is what stops the 1.0.0 candidate being cut with the guard
  // off (DEC-317 (a9) condition 2). It is a source constant only -- condition
  // 1 -- so there is no environment or config to switch it back on here.
  expect(LEGACY_WRITE_GUARD_ACTIVE).toBe(true);
  const root = await workspace({ legacy: true });
  const result = await cli(
    root,
    ["task", "create", "t", "--json", ...ACTOR],
    // No explicit override: the constant itself must be what refuses.
    undefined,
  );
  expect(result.exitCode).toBe(6);
  expect(JSON.parse(result.stderr).message).toBe(LEGACY_ONLY_WRITE_MESSAGE);
});

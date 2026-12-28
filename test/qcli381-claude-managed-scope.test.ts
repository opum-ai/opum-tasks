import { afterEach, beforeEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  managedScopeDisabledRemedy,
  managedScopeRemedy,
} from "../src/application/agents/agent-plugins.ts";

/**
 * QCLI-381, ruling 28 (opum-doc ADR Amendment 6, 44326c5): Claude scopes rank
 * managed > local > project > user > synced. Managed is administrator policy
 * the user cannot override, so an applicable managed row decides over every
 * other scope, applies to every project, and is NEVER updated: no
 * `--scope managed` reaches a remedy or an argv, and the remedy is the prose
 * agreed with lore-cli (LCLI-604) under ruling (d). Measured at origin/dev
 * 2521102: a disabled local row for this project masked an enabled managed
 * row, and an installed managed row got `claude plugin update ... --scope
 * managed`.
 *
 * Hermetic: a fake `claude` on PATH serves the listing and logs every call.
 */
const source = resolve(import.meta.dir, "../src/cli/main.ts");

let root: string;
let bin: string;
let log: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "qcli381-")));
  // Outside the project: programs are not looked up inside it.
  bin = await mkdtemp(join(realpathSync.native(tmpdir()), "qcli381-bin-"));
  log = join(root, ".fake-calls.log");
  const git = Bun.spawn(["git", "init", "-q"], { cwd: root });
  expect(await git.exited).toBe(0);
});
afterEach(async () => {
  await rm(bin, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

type Row = { scope: string; enabled: boolean; projectPath?: string };

async function listing(rows: readonly Row[]) {
  const file = join(bin, "claude.listing");
  await writeFile(
    file,
    JSON.stringify(
      rows.map((row) => ({ id: "opum-tasks@opum", version: "1", ...row })),
    ),
  );
  const script = `#!/bin/sh
echo "claude $*" >> "${log}"
if [ "$1 $2 $3" = "plugin list --json" ]; then cat "${file}"; exit 0; fi
exit 0
`;
  await writeFile(join(bin, "claude"), script);
  await chmod(join(bin, "claude"), 0o755);
}

async function plugin(...arguments_: readonly string[]) {
  const env: Record<string, string | undefined> = {
    ...Bun.env,
    PATH: `${bin}:/usr/bin:/bin`,
  };
  delete env.OPUM_TASKS_AGENT_PLUGINS;
  delete env.OPUM_TASKS_TASK_STORE;
  const child = Bun.spawn(
    [process.execPath, source, "agents", ...arguments_, "--json"],
    { cwd: root, stdout: "pipe", stderr: "pipe", env },
  );
  const stdout = await new Response(child.stdout).text();
  await child.exited;
  return JSON.parse(stdout).data.plugin;
}

async function calls(): Promise<string[]> {
  try {
    return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

const check = () => plugin("--check", "--target", "claude");

test("a disabling managed row reads the (a9) 7 text, with no command", () => {
  expect(managedScopeDisabledRemedy).toBe(
    "an administrator's managed setting disables it",
  );
});

test("the managed remedy is the string agreed with lore-cli, plugin id swapped", () => {
  // LCLI-604 implementation note at lore-cli 6f6a527c (#301), opum-lore@opum
  // there. One string for both states, and no OS path.
  expect(managedScopeRemedy).toBe(
    "managed by your Claude Code administrator: opum-tasks@opum is set in the managed settings, which only an administrator can change",
  );
});

for (const order of ["managed first", "managed last"] as const) {
  const arrange = (managed: Row, other: Row) =>
    order === "managed first" ? [managed, other] : [other, managed];

  test(`an enabled managed row decides over a disabled local row for this project (${order})`, async () => {
    await listing(
      arrange(
        { scope: "managed", enabled: true },
        { scope: "local", enabled: false, projectPath: root },
      ),
    );
    expect(await check()).toMatchObject({
      state: "installed",
      scope: "managed",
      remedy: managedScopeRemedy,
    });
  });

  test(`a disabled managed row decides over an enabled local row for this project (${order})`, async () => {
    await listing(
      arrange(
        { scope: "managed", enabled: false },
        { scope: "local", enabled: true, projectPath: root },
      ),
    );
    expect(await check()).toMatchObject({
      state: "disabled",
      scope: "managed",
      remedy: managedScopeDisabledRemedy,
    });
  });

  for (const scope of ["project", "user", "synced"]) {
    test(`a disabled managed row decides over an enabled ${scope} row (${order})`, async () => {
      await listing(
        arrange(
          { scope: "managed", enabled: false },
          {
            scope,
            enabled: true,
            ...(scope === "project" ? { projectPath: root } : {}),
          },
        ),
      );
      expect(await check()).toMatchObject({
        state: "disabled",
        scope: "managed",
      });
    });
  }
}

test("a managed row applies to every project, even one carrying a foreign projectPath", async () => {
  await listing([
    { scope: "user", enabled: true },
    {
      scope: "managed",
      enabled: false,
      projectPath: join(root, "some-other-project"),
    },
  ]);
  expect(await check()).toMatchObject({ state: "disabled", scope: "managed" });
});

test("an installed managed row is never updated: only the list runs", async () => {
  await listing([
    { scope: "managed", enabled: true },
    { scope: "user", enabled: true },
  ]);
  const report = await plugin("--update-instructions", "--target", "claude");
  expect(report).toMatchObject({
    state: "installed",
    scope: "managed",
    update: "not-run",
    updateDetail:
      "the deciding row is managed by your Claude Code administrator, so it is never updated",
    remedy: managedScopeRemedy,
  });
  expect(report.updateOk).toBeUndefined();
  expect(await calls()).toEqual(["claude plugin list --json"]);
});

const managedDetail =
  "the deciding row is managed by your Claude Code administrator, so it is never updated";

test("a disabled managed row is not enabled or updated, and carries the managed detail", async () => {
  // LCLI-608 / opum-agent 21:25Z: never the ordinary disabled detail, which
  // tells the user to enable it themselves.
  await listing([{ scope: "managed", enabled: false }]);
  const report = await plugin("--update-instructions", "--target", "claude");
  expect(report).toMatchObject({
    state: "disabled",
    scope: "managed",
    update: "not-run",
    updateDetail: managedDetail,
    remedy: managedScopeDisabledRemedy,
  });
  expect(await calls()).toEqual(["claude plugin list --json"]);
});

for (const order of ["enabled first", "disabled first"] as const) {
  test(`two managed rows, one disabled: disabled decides (${order})`, async () => {
    const rows: Row[] = [
      { scope: "managed", enabled: true },
      { scope: "managed", enabled: false },
    ];
    await listing(order === "enabled first" ? rows : [...rows].reverse());
    expect(await check()).toMatchObject({
      state: "disabled",
      scope: "managed",
      remedy: managedScopeDisabledRemedy,
    });
  });
}

test("two enabled managed rows stay installed", async () => {
  await listing([
    { scope: "managed", enabled: true },
    { scope: "managed", enabled: true },
  ]);
  expect(await check()).toMatchObject({ state: "installed", scope: "managed" });
});

test("--scope managed reaches no remedy or argv in any state", async () => {
  for (const enabled of [true, false]) {
    await rm(log, { force: true });
    await listing([{ scope: "managed", enabled }]);
    for (const report of [
      await check(),
      await plugin("--update-instructions", "--target", "claude"),
    ])
      expect(JSON.stringify(report)).not.toContain("--scope managed");
    for (const call of await calls()) expect(call).not.toContain("managed");
  }
});

test("below managed, the order is unchanged: local decides over user", async () => {
  await listing([
    { scope: "user", enabled: true },
    { scope: "local", enabled: false, projectPath: root },
  ]);
  expect(await check()).toMatchObject({ state: "disabled", scope: "local" });
});

// AC4 parity read against lore-cli e6d504f6 (LCLI-604 + LCLI-608): lore ranks
// a scope in printable() form, the form the report compares to "managed", so
// a padded "managed " decides first and nothing runs. quest ranked the raw
// string, which put it below synced while still reporting it as managed.
for (const raw of ["managed ", " managed\u0007"]) {
  for (const order of ["padded first", "padded last"] as const) {
    test(`a managed scope written as ${JSON.stringify(raw)} still decides first (${order})`, async () => {
      const rows: Row[] = [
        { scope: raw, enabled: true },
        { scope: "local", enabled: false, projectPath: root },
      ];
      await listing(order === "padded first" ? rows : [...rows].reverse());
      expect(await check()).toMatchObject({
        state: "installed",
        scope: "managed",
        remedy: managedScopeRemedy,
      });
      await rm(log, { force: true });
      const report = await plugin(
        "--update-instructions",
        "--target",
        "claude",
      );
      expect(report).toMatchObject({ update: "not-run", scope: "managed" });
      expect(await calls()).toEqual(["claude plugin list --json"]);
    });
  }
}

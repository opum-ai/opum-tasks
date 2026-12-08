import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  LEGACY_ENV_PREFIX,
  MODULE_ENV_PREFIX,
  readModuleEnv,
  resetModuleEnvNoticesForTest,
} from "../src/adapters/env.ts";
import { SqliteProjectionStore } from "../src/adapters/projection/sqlite-projection.ts";
import type { AuthoritativeProjectionSnapshot } from "../src/application/projection/projection.ts";

/**
 * DEC-317 Q5: every environment variable the CLI reads has an OPUM_TASKS_*
 * primary; its pre-rebrand QUEST_* twin is honoured until at least
 * 2027-04-01, with the primary winning when both are set and one stderr
 * deprecation line naming the legacy variable and its replacement when only
 * the legacy name is set. This is the compatibility test AC3 keeps.
 */

const suffixes = [
  "TASK_STORE",
  "AGENT_PLUGINS",
  "AGENT_PLUGINS_TIMEOUT_MS",
  "AGENT_PLUGINS_UPDATE_TIMEOUT_MS",
  "PROJECTION_RELEASE_DIAGNOSTICS",
] as const;

const source = resolve(import.meta.dir, "../src/cli/main.ts");

const envNames = suffixes.flatMap((suffix) => [
  `${MODULE_ENV_PREFIX}${suffix}`,
  `${LEGACY_ENV_PREFIX}${suffix}`,
]);

function deprecationLine(legacyName: string, primaryName: string): string {
  return `Warning: ${legacyName} is deprecated; use ${primaryName} instead (${legacyName} is honoured until at least 2027-04-01).\n`;
}

function withEnv<T>(name: string, value: string | undefined, body: () => T): T {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return body();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

async function withEnvAsync<T>(
  name: string,
  value: string | undefined,
  body: () => Promise<T>,
): Promise<T> {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

function captureStderr<T>(body: () => T): { value: T; stderr: string } {
  const chunks: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
    );
    return true;
  }) as typeof process.stderr.write;
  try {
    return { value: body(), stderr: chunks.join("") };
  } finally {
    process.stderr.write = original;
  }
}

async function captureStderrAsync<T>(
  body: () => Promise<T>,
): Promise<{ value: T; stderr: string }> {
  const chunks: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
    );
    return true;
  }) as typeof process.stderr.write;
  try {
    return { value: await body(), stderr: chunks.join("") };
  } finally {
    process.stderr.write = original;
  }
}

// --- The resolver itself, for all five variables ---------------------------

for (const suffix of suffixes) {
  const primaryName = `${MODULE_ENV_PREFIX}${suffix}`;
  const legacyName = `${LEGACY_ENV_PREFIX}${suffix}`;

  test(`${primaryName} wins when ${legacyName} is also set`, () => {
    resetModuleEnvNoticesForTest();
    withEnv(primaryName, `primary-${suffix}`, () =>
      withEnv(legacyName, `legacy-${suffix}`, () => {
        const { value, stderr } = captureStderr(() => readModuleEnv(suffix));
        expect(value).toBe(`primary-${suffix}`);
        expect(stderr).toBe("");
      }),
    );
  });

  test(`a legacy-only ${legacyName} is used and announced exactly once`, () => {
    resetModuleEnvNoticesForTest();
    withEnv(primaryName, undefined, () =>
      withEnv(legacyName, `legacy-${suffix}`, () => {
        const first = captureStderr(() => readModuleEnv(suffix));
        expect(first.value).toBe(`legacy-${suffix}`);
        expect(first.stderr).toBe(deprecationLine(legacyName, primaryName));

        const second = captureStderr(() => readModuleEnv(suffix));
        expect(second.value).toBe(`legacy-${suffix}`);
        expect(second.stderr).toBe("");
      }),
    );
  });
}

// --- End to end: the CLI wires each variable through the resolver ----------

function cleanEnv(
  overrides: Record<string, string>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...Bun.env };
  for (const name of envNames) delete env[name];
  return { ...env, ...overrides };
}

async function quest(
  cwd: string,
  arguments_: readonly string[],
  overrides: Record<string, string>,
) {
  const child = Bun.spawn([process.execPath, source, ...arguments_], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: cleanEnv(overrides),
  });
  return {
    exitCode: await child.exited,
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
  };
}

test("OPUM_TASKS_TASK_STORE wins, and a legacy-only run has the same stdout plus one notice", async () => {
  const primaryStore = await realpath(
    await mkdtemp(join(tmpdir(), "otsk590-primary-")),
  );
  const legacyStore = await realpath(
    await mkdtemp(join(tmpdir(), "otsk590-legacy-")),
  );
  try {
    for (const [store, title] of [
      [primaryStore, "primary store task"],
      [legacyStore, "legacy store task"],
    ] as const) {
      const created = await quest(
        store,
        [
          "task",
          "create",
          title,
          "--actor",
          "person-1",
          "--actor-kind",
          "human",
          "--json",
        ],
        { OPUM_TASKS_TASK_STORE: store },
      );
      expect(created.exitCode).toBe(0);
    }

    // Both set to different stores: the primary's value is the one used.
    const both = await quest(primaryStore, ["task", "list", "--json"], {
      OPUM_TASKS_TASK_STORE: primaryStore,
      QUEST_TASK_STORE: legacyStore,
    });
    expect(both.exitCode).toBe(0);
    expect(both.stderr).toBe("");
    expect(
      JSON.parse(both.stdout).data.map((task: { title: string }) => task.title),
    ).toEqual(["primary store task"]);

    const primaryOnly = await quest(primaryStore, ["task", "list", "--json"], {
      OPUM_TASKS_TASK_STORE: primaryStore,
    });
    expect(primaryOnly.exitCode).toBe(0);
    expect(primaryOnly.stderr).toBe("");

    // Legacy-only: same effect, byte-identical stdout, one notice on stderr.
    const legacyOnly = await quest(primaryStore, ["task", "list", "--json"], {
      QUEST_TASK_STORE: primaryStore,
    });
    expect(legacyOnly.exitCode).toBe(0);
    expect(legacyOnly.stdout).toBe(primaryOnly.stdout);
    expect(legacyOnly.stderr).toBe(
      deprecationLine("QUEST_TASK_STORE", "OPUM_TASKS_TASK_STORE"),
    );
  } finally {
    await rm(primaryStore, { recursive: true, force: true });
    await rm(legacyStore, { recursive: true, force: true });
  }
});

test("OPUM_TASKS_AGENT_PLUGINS=off wins, and a legacy-only run has the same stdout plus one notice", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk590-agents-")));
  const bin = join(root, ".fake-bin");
  await mkdir(bin);
  const git = Bun.spawn(["git", "init", "-q", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await git.exited).toBe(0);
  const script = `#!/bin/sh
if [ "$1 $2 $3" = "plugin list --json" ]; then
  echo '{"installed":[{"pluginId":"opum-quest@opum","enabled":true,"version":"1"}],"available":[]}'
  exit 0
fi
exit 0
`;
  await writeFile(join(bin, "codex"), script);
  await chmod(join(bin, "codex"), 0o755);
  const path = { PATH: `${bin}:/usr/bin:/bin` };
  try {
    // Primary "off" against a legacy value that is NOT off: if the legacy
    // name were read, the fake codex would report the plugin installed.
    const both = await quest(
      root,
      ["agents", "--check", "--target", "codex", "--json"],
      { ...path, OPUM_TASKS_AGENT_PLUGINS: "off", QUEST_AGENT_PLUGINS: "on" },
    );
    expect(both.exitCode).toBe(0);
    expect(both.stderr).toBe("");
    expect(JSON.parse(both.stdout).data.plugin).toMatchObject({
      state: "not-detectable",
      reason: "plugin detection is off (OPUM_TASKS_AGENT_PLUGINS=off).",
    });

    const legacyOnly = await quest(
      root,
      ["agents", "--check", "--target", "codex", "--json"],
      { ...path, QUEST_AGENT_PLUGINS: "off" },
    );
    expect(legacyOnly.exitCode).toBe(0);
    expect(legacyOnly.stdout).toBe(both.stdout);
    expect(legacyOnly.stderr).toBe(
      deprecationLine("QUEST_AGENT_PLUGINS", "OPUM_TASKS_AGENT_PLUGINS"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- The projection adapter, which no CLI command constructs today ---------

const emptySnapshot: AuthoritativeProjectionSnapshot = {
  workspaceId: "workspace-otsk590",
  checkpoint: { revision: "git-a", observedAt: "2026-08-15T00:00:00Z" },
  tasks: [],
  actors: [],
  claimEvents: [],
};

async function rebuild(
  databasePath: string,
): Promise<{ diagnostics: string[]; stderr: string }> {
  const diagnostics: string[] = [];
  const originalError = console.error;
  console.error = (...arguments_: unknown[]) => {
    diagnostics.push(arguments_.map(String).join(" "));
  };
  try {
    const { stderr } = await captureStderrAsync(async () => {
      await new SqliteProjectionStore(databasePath).rebuild({
        enumerate: async () => emptySnapshot,
      });
    });
    return { diagnostics, stderr };
  } finally {
    console.error = originalError;
  }
}

test("OPUM_TASKS_PROJECTION_RELEASE_DIAGNOSTICS wins, and a legacy-only run has the same effect plus one notice", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk590-projection-"));
  try {
    // Primary on, legacy off: diagnostics are emitted, and no notice prints.
    resetModuleEnvNoticesForTest();
    const primaryOn = await withEnvAsync(
      "OPUM_TASKS_PROJECTION_RELEASE_DIAGNOSTICS",
      "1",
      () =>
        withEnvAsync("QUEST_PROJECTION_RELEASE_DIAGNOSTICS", "0", () =>
          rebuild(join(root, "primary-on.sqlite")),
        ),
    );
    expect(primaryOn.diagnostics.length).toBeGreaterThan(0);
    expect(primaryOn.stderr).toBe("");

    // Primary off, legacy on: the primary wins, so nothing is emitted.
    resetModuleEnvNoticesForTest();
    const primaryOff = await withEnvAsync(
      "OPUM_TASKS_PROJECTION_RELEASE_DIAGNOSTICS",
      "0",
      () =>
        withEnvAsync("QUEST_PROJECTION_RELEASE_DIAGNOSTICS", "1", () =>
          rebuild(join(root, "primary-off.sqlite")),
        ),
    );
    expect(primaryOff.diagnostics).toEqual([]);
    expect(primaryOff.stderr).toBe("");

    // Legacy-only on: same effect as the primary, one notice naming both.
    resetModuleEnvNoticesForTest();
    const legacyOn = await withEnvAsync(
      "OPUM_TASKS_PROJECTION_RELEASE_DIAGNOSTICS",
      undefined,
      () =>
        withEnvAsync("QUEST_PROJECTION_RELEASE_DIAGNOSTICS", "1", () =>
          rebuild(join(root, "legacy-on.sqlite")),
        ),
    );
    expect(legacyOn.diagnostics.length).toBeGreaterThan(0);
    expect(legacyOn.stderr).toBe(
      deprecationLine(
        "QUEST_PROJECTION_RELEASE_DIAGNOSTICS",
        "OPUM_TASKS_PROJECTION_RELEASE_DIAGNOSTICS",
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
